//! The `serve` transport: the hub dials in over WebSocket, authenticated by
//! a bearer token this process holds.
//!
//! One hub connection at a time. A new upgrade supersedes the previous one —
//! unless the previous one is live and bound to a different environment
//! record (see `ServeState::try_admit`), in which case the new one is
//! refused and the previous one is left alone. The replacement waits for the
//! previous generation to release before building its own session, and a
//! superseded generation that has not published one yet releases only after
//! its own predecessor has. See `ServeState`, the one `Mutex` that makes
//! "which generation may become active" and "are we shutting down" the
//! same synchronisation point (see [`crate::supervisor`]'s module docs for
//! why that matters).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use mango_protocol::close::close_codes;
use mango_protocol::port::{Inbound, Port, PortRx, PortTx};
use mango_protocol::session::{
    DEFAULT_HANDSHAKE_TIMEOUT, DEFAULT_LIVENESS_INTERVAL, Session, SessionClosure, SessionOptions,
    SessionState,
};
use mango_protocol::transports::websocket::WebSocketOptions;
use mango_protocol::transports::websocket::server::{
    REFUSAL_DRAIN_GRACE, accept_websocket_with_optional_subprotocol,
};
use mangostudio_runtime_contract::strings::binding;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, oneshot};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::ports::audit::lock;
use crate::registry::Registry;
use crate::runtime_home::RuntimeSlot;
use crate::supervisor::join_owned;
use crate::transport::upgrade_head::{BindingHeader, RecordingStream};
use crate::transport::{UpdateRestart, build_host_with_restart, runtime_peer, tokens_equal};

/// How long `stop()` waits for a straggling connection task (one still in
/// its own upgrade or supersession handoff, never a healthy session, which
/// has no timeout at all) before giving up and aborting it. Named
/// separately from every other grace in this crate — see
/// [`crate::supervisor`]'s cancellation section for why an abort here would
/// still not be the normal path.
const SHUTDOWN_DRAIN_GRACE: Duration = Duration::from_secs(5);

/// Bounds one TCP peer's entire WebSocket upgrade — the handshake itself,
/// the origin check, and this transport's own
/// bearer check — from the moment its connection is accepted. Named
/// separately from every other deadline in this crate: `mango_protocol`'s
/// upgrade has no read timeout of its own (a peer that opens the TCP
/// connection and never sends a byte otherwise never reaches the `authorize`
/// callback at all), so without this a single silent peer holds its
/// [`MAX_PENDING_HANDSHAKES`] permit — and its connection task — forever.
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(10);

/// How long an accepted peer may stay completely silent before its
/// [`MAX_PENDING_HANDSHAKES`] permit is taken back. Only the wait for the
/// first byte is bounded by this; once a byte has arrived the rest of the
/// upgrade runs under [`UPGRADE_TIMEOUT`] (still counted from accept).
///
/// Without a separate deadline, four peers that connect and send nothing hold
/// every permit for the whole [`UPGRADE_TIMEOUT`] and a real hub is refused
/// for ten seconds (#1086). A silent peer costs one task and one descriptor;
/// it should not also cost a quarter of the admission budget for that long.
///
/// 2 s is sized against what the hub actually does. Its Direct URL dial
/// (`connect-http-runtime.ts`, a WebSocket under a 15 s dial-plus-hello
/// budget) writes the upgrade request the moment the TCP connection opens, so
/// a `ws://` peer's first byte follows `accept` by well under a millisecond.
/// The only legitimate delay is a TCP-level proxy that opens its upstream
/// connection on accept and forwards the first byte after finishing the
/// client's TLS handshake (`https:` Direct URLs dial `wss:`): that is one to
/// two round trips, so 2 s still leaves headroom at a 500 ms RTT, which is
/// already a poor link. A longer value only hands the flood back its time; a
/// shorter one starts refusing hubs on slow links.
const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(2);

/// How long to back off after `listener.accept()` itself fails (an `EMFILE`
/// once every pending-handshake permit is genuinely held by a slow peer, a
/// transient `ECONNABORTED`, …) before trying again — never busy-loop the
/// accept loop on a condition retrying immediately cannot fix.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

/// How many TCP peers may be *mid-upgrade* at once — from the instant
/// `listener.accept()` hands one to this transport to the instant its
/// WebSocket upgrade (bounded by [`UPGRADE_TIMEOUT`]) settles one way
/// or the other. Enforced by acquiring a permit atomically in the accept
/// loop itself, before a connection task is ever spawned — a peer beyond
/// this bound is refused (its raw socket dropped) before a task is
/// spawned at all, which is what keeps an unauthenticated flood from costing this
/// process a task and a file descriptor per connection.
///
/// The permit is released the instant the upgrade settles, successfully or
/// not — it does **not** cover a connection's session lifetime. An
/// authenticated, long-lived hub connection holds no permit at all once its
/// upgrade completes, so this bound is exactly "how many peers may be
/// negotiating at once", never "how many may be connected".
const MAX_PENDING_HANDSHAKES: usize = 4;

/// The cadence a connected hub is told this runtime is still here, over the
/// `RUNTIME_HEARTBEAT_TOPIC` event. Shared with `connect`'s own heartbeat —
/// see that module's constant of the same value for why sharing one name is
/// correct here (it is the same behaviour in both transports) rather than
/// the brief's warning against reusing one timeout across unrelated
/// concerns.
pub(crate) const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);

/// Runs `serve` over an already-bound `listener` until `cancel` fires, then
/// drains every in-flight connection and returns.
///
/// Takes an already-bound [`TcpListener`], not an address: binding is a
/// separate, synchronous decision `cli.rs` makes (and can fail on) before
/// there is anything to run — and a caller that needs to know the listener
/// is actually accepting connections before proceeding (a test dialling
/// it, a health check) has no race to win against this function's own
/// internal bind.
pub async fn run(
    listener: TcpListener,
    token: String,
    slot: RuntimeSlot,
    mango_home: std::path::PathBuf,
    runtime_version: String,
    cancel: CancellationToken,
    log: impl Fn(&str) + Send + Sync + 'static,
) -> std::io::Result<()> {
    let listen = ServeListen {
        listener,
        token,
        slot,
        mango_home,
        runtime_version,
    };
    run_with_restart(listen, cancel, UpdateRestart::unsupervised(), log).await
}

/// What one `serve` invocation listens with; see [`run`] for each field.
pub(crate) struct ServeListen {
    pub listener: TcpListener,
    pub token: String,
    pub slot: RuntimeSlot,
    pub mango_home: std::path::PathBuf,
    pub runtime_version: String,
}

/// [`run`], but a supervised update committed over any connection also stops
/// the accept loop, releases the active session with the commit's answer
/// already sent, and returns with [`UpdateRestart::is_requested`] set, so
/// `cli.rs` exits with `RUNTIME_UPDATE_EXIT_CODE` for its supervisor.
///
/// Usage: `run_with_restart(listen, cancel, UpdateRestart::for_current_exe(&home), log)`.
pub(crate) async fn run_with_restart(
    listen: ServeListen,
    cancel: CancellationToken,
    restart: UpdateRestart,
    log: impl Fn(&str) + Send + Sync + 'static,
) -> std::io::Result<()> {
    let ServeListen {
        listener,
        token,
        slot,
        mango_home,
        runtime_version,
    } = listen;
    let restart_requested = restart.requested();
    let state = Arc::new(ServeState::new());
    let context = Arc::new(ConnectionContext {
        token,
        slot,
        mango_home,
        runtime_version,
        restart,
        log: Box::new(log),
        #[cfg(test)]
        seams: TestSeams::default(),
    });
    let pending_handshakes = Arc::new(Semaphore::new(MAX_PENDING_HANDSHAKES));
    let mut connections: JoinSet<()> = JoinSet::new();

    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => break,
            () = restart_requested.cancelled() => break,
            // Ordered before `accept`, not after: `biased` polls branches
            // in source order and never reaches a later one while an
            // earlier one is ready, and `listener.accept()` stays ready
            // for as long as the kernel backlog holds connections — which
            // is precisely the unauthenticated flood this reap exists to
            // survive. A reap listed after `accept` is starved on exactly
            // that path, so completed tasks would only ever be reaped at
            // shutdown under the load that motivated adding this at all.
            //
            // On an empty set `join_next` answers `None`, which does not match,
            // so `select!` disables this branch and still waits on `accept`.
            Some(_) = connections.join_next() => {}
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer_addr)) => {
                        // Acquired here, atomically, before anything is
                        // spawned: `try_acquire_owned` is the check *and*
                        // the reservation in one step, so there is no
                        // window between "may I admit another mid-upgrade
                        // peer" and actually counting this one against the
                        // bound — a flood past `MAX_PENDING_HANDSHAKES`
                        // never spawns a task at all.
                        match Arc::clone(&pending_handshakes).try_acquire_owned() {
                            Ok(permit) => {
                                send_without_delay(&stream, &*context.log);
                                let state = Arc::clone(&state);
                                let context = Arc::clone(&context);
                                connections.spawn(handle_connection(
                                    stream, permit, state, context,
                                ));
                            }
                            Err(_) => drop(stream),
                        }
                    }
                    Err(error) => {
                        (context.log)(&format!("accept failed: {error}"));
                        tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                    }
                }
            }
        }
    }

    let reason = if context.restart.is_requested() {
        "Runtime update committed"
    } else {
        "Runtime stopped"
    };
    if let Some(previous) = state.begin_shutdown() {
        release_active(previous, close_codes::RELEASED, reason).await;
    }
    let aborted = join_or_abort(&mut connections, SHUTDOWN_DRAIN_GRACE).await;
    if aborted > 0 {
        // Reachable from the network (a peer that never completes its own
        // teardown), not a programmer error — log it rather than assert.
        (context.log)(&format!(
            "{aborted} connection task(s) outlived the shutdown grace and were aborted"
        ));
    }
    Ok(())
}

/// Turns Nagle's algorithm off, as the dialling end does. With it on, the second of two small
/// events in a row waits for the hub to acknowledge the first, which took about 44 ms on loopback.
/// A socket that refuses still works, only slower, so that is logged and not fatal.
///
/// Usage: `send_without_delay(&stream, &*context.log);`
fn send_without_delay(stream: &TcpStream, log: &(impl Fn(&str) + ?Sized)) {
    if let Err(error) = stream.set_nodelay(true) {
        log(&format!(
            "could not turn off Nagle's algorithm for a hub connection: {error}"
        ));
    }
}

/// Waits up to `grace` for every connection task to finish on its own, then
/// aborts what is left and returns how many that was: a bounded last resort
/// for a task that ignored its cancellation, never the normal path.
///
/// Usage: `let aborted = join_or_abort(&mut connections, SHUTDOWN_DRAIN_GRACE).await;`
async fn join_or_abort(tasks: &mut JoinSet<()>, grace: Duration) -> usize {
    let drained =
        tokio::time::timeout(grace, async { while tasks.join_next().await.is_some() {} }).await;
    if drained.is_ok() {
        return 0;
    }
    let aborted = tasks.len();
    tasks.shutdown().await;
    aborted
}

/// What every accepted connection needs, shared read-only across them.
struct ConnectionContext {
    token: String,
    slot: RuntimeSlot,
    mango_home: std::path::PathBuf,
    runtime_version: String,
    restart: UpdateRestart,
    log: Box<dyn Fn(&str) + Send + Sync>,
    #[cfg(test)]
    seams: TestSeams,
}

/// Hooks into [`serve_upgraded`] that only tests compile in.
#[cfg(test)]
#[derive(Default)]
struct TestSeams {
    /// How many times capability probing ran, so a test can prove a refused
    /// dial never did.
    capability_probes: std::sync::atomic::AtomicUsize,
    /// Runs between the already-bound preview and `try_admit`, so a test can
    /// release the incumbent in exactly that window.
    after_bound_preview: Option<Box<dyn Fn() + Send + Sync>>,
}

/// One admitted generation: enough for a later caller to supersede it
/// (`session`, to close it) and to know once it has fully finished
/// (`released`, which resolves — successfully or not, the value carries no
/// meaning — the instant the owning task drops its sender: when it returns,
/// or once a superseded one has nothing left to release). `binding` is the
/// key its hub announced, if any.
struct ActiveGeneration {
    generation: u64,
    binding: Option<String>,
    session: Option<Session>,
    released: oneshot::Receiver<()>,
}

impl ActiveGeneration {
    /// A generation with no session yet, and the sender its task holds until
    /// it has released what it took over.
    fn placeholder(generation: u64, binding: Option<String>) -> (Self, oneshot::Sender<()>) {
        let (released_tx, released) = oneshot::channel();
        let placeholder = Self {
            generation,
            binding,
            session: None,
            released,
        };
        (placeholder, released_tx)
    }

    /// True when this generation holds the runtime for a binding key other
    /// than `newcomer`'s, and still counts as holding it.
    ///
    /// Either side lacking a key (an older hub) never refuses: that is the
    /// pre-binding supersede behaviour, kept exactly. A placeholder (no
    /// session yet) is an authenticated connection whose hub already said
    /// which record it speaks for, so it holds the runtime too. A session
    /// that has already closed does not: its task just has not cleared the
    /// slot yet, and the newcomer should win rather than wait on it.
    fn bound_elsewhere(&self, newcomer: Option<&str>) -> bool {
        let (Some(incumbent), Some(newcomer)) = (self.binding.as_deref(), newcomer) else {
            return false;
        };
        incumbent != newcomer
            && self
                .session
                .as_ref()
                .is_none_or(|session| session.state() != SessionState::Closed)
    }
}

/// One of [`ServeState::try_admit`]'s three outcomes.
enum Admission {
    /// This call is now the active generation. `previous`, if any, must be
    /// released (see [`release_active`]) before this generation may build a
    /// session. Dropping `released` tells whoever supersedes this generation
    /// that it may proceed.
    Admitted {
        generation: u64,
        previous: Option<ActiveGeneration>,
        released: oneshot::Sender<()>,
    },
    /// Shutdown had already started; nothing was claimed.
    Refused,
    /// A live generation holds the runtime for a different binding key;
    /// nothing was claimed and the incumbent was not touched.
    AlreadyBound,
}

/// The one synchronisation point admission and shutdown share. See the
/// module docs and [`crate::supervisor`]'s "Admission and shutdown share one
/// synchronisation point" section.
struct ServeState {
    inner: Mutex<Inner>,
}

struct Inner {
    closed: bool,
    generation: u64,
    active: Option<ActiveGeneration>,
}

impl ServeState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                closed: false,
                generation: 0,
                active: None,
            }),
        }
    }

    /// Claims the next generation for a hub announcing `binding`, unless
    /// shutdown has already started or a live generation is bound to a
    /// different key. The slot is claimed by a placeholder immediately, before any session
    /// exists, so a *third* connection racing in behind this one already
    /// sees this generation as current rather than the one it is about to
    /// supersede.
    ///
    /// The refusal is decided under the same lock every release goes
    /// through, which is what makes it race-free against the incumbent
    /// going away: a supersession or shutdown takes the incumbent *out of*
    /// `active` under this lock before closing it, and the incumbent's own
    /// task clears `active` under it once its session ends. So under the
    /// lock the incumbent is exactly one of: still in `active` with a
    /// session that has not closed (refuse the newcomer), still in `active`
    /// with a closed session its task has not cleared yet (the newcomer
    /// supersedes it, as `bound_elsewhere` says), or gone (the newcomer is
    /// admitted with nothing to supersede). There is no window where a
    /// newcomer is refused by an incumbent that has already been released.
    fn try_admit(&self, binding: Option<&str>) -> Admission {
        let mut inner = self.inner.lock().expect("ServeState mutex poisoned");
        if inner.closed {
            return Admission::Refused;
        }
        if inner
            .active
            .as_ref()
            .is_some_and(|active| active.bound_elsewhere(binding))
        {
            return Admission::AlreadyBound;
        }
        inner.generation += 1;
        let generation = inner.generation;
        let (placeholder, released) =
            ActiveGeneration::placeholder(generation, binding.map(str::to_owned));
        let previous = inner.active.replace(placeholder);
        Admission::Admitted {
            generation,
            previous,
            released,
        }
    }

    /// Read-only preview of [`Self::try_admit`]'s `AlreadyBound` outcome:
    /// true when a live generation holds the runtime for a binding key other
    /// than `binding`. Only lets a likely-refused dial skip early capability
    /// probing; it never refuses anything itself. `try_admit` decides, since
    /// the incumbent can change between the two calls.
    fn bound_elsewhere(&self, binding: Option<&str>) -> bool {
        let inner = self.inner.lock().expect("ServeState mutex poisoned");
        inner
            .active
            .as_ref()
            .is_some_and(|active| active.bound_elsewhere(binding))
    }

    /// True when `generation` is still the active one and shutdown has not
    /// started — the re-check every `.await` point in [`handle_connection`]
    /// runs before doing the next irreversible thing.
    fn still_current(&self, generation: u64) -> bool {
        let inner = self.inner.lock().expect("ServeState mutex poisoned");
        !inner.closed
            && inner
                .active
                .as_ref()
                .is_some_and(|active| active.generation == generation)
    }

    /// The code and reason to close a generation with that is no longer current: a newer hub took
    /// its place, which it must not answer by dialling again, or this runtime is stopping.
    fn displacement(&self) -> (u16, &'static str) {
        if self.inner.lock().expect("ServeState mutex poisoned").closed {
            (close_codes::RELEASED, "Runtime stopped")
        } else {
            (close_codes::SUPERSEDED, "Superseded")
        }
    }

    /// Gives the placeholder for `generation` its session, unless it has
    /// already stopped being current. Returns whether it took.
    fn publish(&self, generation: u64, session: Session) -> bool {
        let mut inner = self.inner.lock().expect("ServeState mutex poisoned");
        if inner.closed {
            return false;
        }
        let Some(active) = inner
            .active
            .as_mut()
            .filter(|active| active.generation == generation)
        else {
            return false;
        };
        active.session = Some(session);
        true
    }

    /// Clears the active slot, but only if it is still `generation` — a
    /// generation that has already been superseded must not clear the
    /// *newer* one out from under it.
    ///
    /// Tolerates a poisoned lock: [`AdmittedGeneration`] calls this from
    /// `Drop`, possibly while unwinding, where a second panic would abort.
    fn clear_if_current(&self, generation: u64) {
        let mut inner = lock(&self.inner);
        if inner.active.as_ref().map(|active| active.generation) == Some(generation) {
            inner.active = None;
        }
    }

    /// Stops admitting anything new and hands back whatever was active, for
    /// the caller to release.
    fn begin_shutdown(&self) -> Option<ActiveGeneration> {
        let mut inner = self.inner.lock().expect("ServeState mutex poisoned");
        inner.closed = true;
        inner.active.take()
    }
}

/// Owns one admitted generation's claim on the active slot for as long as
/// its connection task runs, and clears it on drop — on every return path,
/// but also when the task panics or is aborted. Without it, a keyed
/// placeholder whose task died between admission and its own cleanup would
/// refuse every other environment record for the life of the process.
/// Clearing is generation-checked, so a generation that was already
/// superseded clears nothing.
struct AdmittedGeneration {
    state: Arc<ServeState>,
    generation: u64,
}

impl AdmittedGeneration {
    fn new(state: &Arc<ServeState>, generation: u64) -> Self {
        Self {
            state: Arc::clone(state),
            generation,
        }
    }
}

impl Drop for AdmittedGeneration {
    fn drop(&mut self) {
        self.state.clear_if_current(self.generation);
    }
}

/// Closes `previous`'s session (if it had one yet) and waits for its owning
/// task to fully finish — including that task's own heartbeat teardown and
/// driver join — before returning. Both a supersession and a shutdown reach
/// this same function, so both "a new connection took over" and "the
/// process is stopping" join the identical teardown path rather than each
/// inventing its own.
async fn release_active(previous: ActiveGeneration, code: u16, reason: &str) {
    if let Some(session) = &previous.session {
        session.close_now(code, Some(reason));
    }
    let _ = previous.released.await;
}

/// Runs one accepted TCP connection from upgrade to release.
///
/// `permit` reserves this connection's [`MAX_PENDING_HANDSHAKES`] slot for
/// exactly the upgrade below — bounded by [`UPGRADE_TIMEOUT`], since
/// the WebSocket upgrade has no read timeout of its own and a peer that opens
/// the socket and never speaks would otherwise hold it, and this task's
/// slot in the accept loop's `JoinSet`, forever. A peer that sends no first byte at all loses
/// both after [`FIRST_BYTE_TIMEOUT`] instead.
async fn handle_connection(
    stream: TcpStream,
    permit: tokio::sync::OwnedSemaphorePermit,
    state: Arc<ServeState>,
    context: Arc<ConnectionContext>,
) {
    let token = context.token.clone();
    let runtime_version = context.runtime_version.clone();
    // Two deadlines, nested. The outer one is the whole exchange, counted
    // from accept. The inner one covers only the health-check peek, which
    // is where a peer that has sent nothing waits: `TcpStream::peek` blocks
    // for a first byte exactly the way the WebSocket upgrade would, so
    // without its own short deadline a silent peer holds this permit for the
    // full `UPGRADE_TIMEOUT` and four of them refuse every real hub for that
    // long (#1086). The peek returns on the first byte, so a peer that has
    // spoken at all is on the outer clock alone from then on.
    let classified = tokio::time::timeout(UPGRADE_TIMEOUT, async move {
        let Ok(health_check) =
            tokio::time::timeout(FIRST_BYTE_TIMEOUT, is_health_check(&stream)).await
        else {
            // Silent for `FIRST_BYTE_TIMEOUT`: nothing to answer or upgrade.
            // The stream and the permit drop with this task.
            return None;
        };
        if health_check {
            respond_health(stream, &runtime_version).await;
            return None;
        }
        // Recorded as the upgrade reads it: the binding key rides in the
        // upgrade request beside the bearer. The acceptor hands its callback
        // only the bearer and the origin.
        let (stream, head) = RecordingStream::new(stream);
        let accepted = accept_websocket_with_optional_subprotocol(
            stream,
            // A hub built before `mango.v1` was mandatory still gets
            // its socket: letting it through unlabelled is what lets
            // its session answer `hello` with a real close code
            // instead of a bare HTTP refusal it has no vocabulary for.
            WebSocketOptions::default(),
            |upgrade| match upgrade.bearer() {
                Some(presented) if tokens_equal(presented.as_bytes(), token.as_bytes()) => Ok(()),
                _ => Err(close_codes::UNAUTHORIZED),
            },
        )
        .await;
        Some(accepted.map(|port| (port, head.binding())))
    })
    .await;
    let (port, binding_header) = match classified {
        // A health check was answered, or the peer sent no first byte within
        // `FIRST_BYTE_TIMEOUT`; nothing to upgrade either way. `permit`
        // drops here.
        Ok(None) => return,
        Ok(Some(Ok(accepted))) => accepted,
        // The WebSocket acceptor may refuse an origin or credential, or the
        // peer may disconnect during the upgrade. Either way
        // `permit` drops here, at this `return`, releasing the slot.
        Ok(Some(Err(_))) => return,
        // The peer opened the socket and never finished a upgrade within
        // `UPGRADE_TIMEOUT` — silent or slow-loris-ing. `stream` and `permit`
        // both drop here; nothing was ever spent on it beyond one slot for
        // one bounded wait.
        Err(_elapsed) => return,
    };
    // The upgrade is over, successfully; this connection is no longer
    // "pending" in the sense `MAX_PENDING_HANDSHAKES` bounds; whatever
    // happens next (becoming active, losing the admission race, a healthy
    // multi-hour session) must not keep holding this slot.
    drop(permit);
    serve_upgraded(port, binding_header, state, context).await;
}

/// Runs one upgraded connection from its binding check to release: admits
/// it, waits for the generation it supersedes to finish its own cleanup,
/// and only then builds and serves this generation's session. Generic over
/// the port so the admission and supersession sequence can run over an
/// in-memory pair.
async fn serve_upgraded<P: Port>(
    port: P,
    binding_header: BindingHeader,
    state: Arc<ServeState>,
    context: Arc<ConnectionContext>,
) {
    // Every refusal from here to admission goes out as a close frame over
    // the upgraded socket before this side's `hello` — the same shape
    // the WebSocket acceptor uses for a refused credential. A malformed binding
    // header is refused outright, never read as "no key": a hub that sent
    // one meant this connection to be bound.
    let binding = match binding_header {
        BindingHeader::Absent => None,
        BindingHeader::Key(key) => Some(key),
        BindingHeader::Malformed(why) => {
            // Logged first: `close_port` waits for the peer's close, which
            // the peer has already seen by then.
            (context.log)(&format!("Refused a hub connection: {why}."));
            close_port(
                port,
                close_codes::PROTOCOL_ERROR,
                &format!("invalid hub binding header: {why}"),
            )
            .await;
            return;
        }
    };

    let host = build_host_with_restart(
        context.slot,
        &context.mango_home,
        &context.runtime_version,
        &context.restart,
    );
    // Probed *before* admission when admission looks likely, not after:
    // this used to run only once the previous connection had already been
    // superseded, leaving the runtime connectionless for the whole cost of
    // probing (a `PATH` walk, a `git` probe — measured around 200ms) for no
    // reason. The previous connection can keep answering calls right up
    // until this one is actually ready to take its place.
    //
    // Skipped when the runtime looks bound to another record: that dial is
    // almost always refused, and must not probe for a `hello` it will never
    // send. The preview only decides whether to probe early; `try_admit`
    // alone decides admission, since the incumbent may be released between
    // the two — and then this dial probes once admitted instead.
    let probed_early = if state.bound_elsewhere(binding.as_deref()) {
        None
    } else {
        Some(probe_capabilities(&context, &host.registry).await)
    };
    #[cfg(test)]
    if let Some(hook) = &context.seams.after_bound_preview {
        hook();
    }

    // `released_tx` lives until this function returns, which is what a
    // successor's `release_active` waits on.
    let (generation, previous, released_tx) = match state.try_admit(binding.as_deref()) {
        Admission::Admitted {
            generation,
            previous,
            released,
        } => (generation, previous, released),
        Admission::Refused => {
            close_port(port, close_codes::RELEASED, "Runtime stopped").await;
            return;
        }
        Admission::AlreadyBound => {
            refuse_already_bound(port, &context).await;
            return;
        }
    };
    // Declared before anything that can fail or be cancelled, so the slot
    // this admission claimed is released however this task ends.
    let _admitted = AdmittedGeneration::new(&state, generation);
    // Still before superseding anything, for the reason given above.
    let capabilities = match probed_early {
        Some(capabilities) => capabilities,
        None => probe_capabilities(&context, &host.registry).await,
    };

    if let Some(previous) = previous {
        release_active(previous, close_codes::SUPERSEDED, "Superseded").await;
        (context.log)("A new hub connection superseded the previous one.");
    }
    if !state.still_current(generation) {
        state.clear_if_current(generation);
        // Nothing is held any more, so the successor does not wait for the close.
        drop(released_tx);
        let (code, reason) = state.displacement();
        close_port(port, code, reason).await;
        return;
    }

    // `SessionOptions::new`'s defaults (a 15s handshake, a 20s liveness
    // interval) are the ones `serve` wants, so nothing is overridden here — see
    // `mango_protocol::session::{DEFAULT_HANDSHAKE_TIMEOUT, DEFAULT_LIVENESS_INTERVAL}`.
    let options =
        SessionOptions::new(runtime_peer(&context.runtime_version)).with_capabilities(capabilities);
    debug_assert_eq!(options.handshake_timeout, DEFAULT_HANDSHAKE_TIMEOUT);
    debug_assert_eq!(options.liveness_interval, Some(DEFAULT_LIVENESS_INTERVAL));
    // `crate::transport::start_session`, never `Session::spawn` directly:
    // see that function's own doc comment for the handler-registration
    // race its ordering closes.
    let (session, driver_handle) = crate::transport::start_session(
        port,
        options,
        host.registry,
        host.authorization,
        host.update,
        context.slot.as_str(),
    );

    if !state.publish(generation, session.clone()) {
        let (code, reason) = state.displacement();
        session.close_now(code, Some(reason));
        let _ = join_owned(driver_handle).await;
        return;
    }
    if session.ready().await.is_err() {
        state.clear_if_current(generation);
        session.close_now(close_codes::RELEASED, Some("Handshake failed"));
        let _ = join_owned(driver_handle).await;
        return;
    }
    if !state.still_current(generation) {
        // Superseded or stopped in the instant between publishing and the
        // handshake completing; the superseding/stopping call already owns
        // closing this session, so this task only needs to reap its driver.
        let _ = join_owned(driver_handle).await;
        return;
    }

    let heartbeat_cancel = CancellationToken::new();
    let heartbeat_context = Arc::clone(&context);
    let heartbeat = tokio::spawn(crate::transport::heartbeat_loop(
        session.clone(),
        HEARTBEAT_INTERVAL,
        heartbeat_cancel.clone(),
        move |message: &str| (heartbeat_context.log)(message),
    ));

    let closure: SessionClosure = join_owned(driver_handle).await;
    heartbeat_cancel.cancel();
    let _ = join_owned(heartbeat).await;

    state.clear_if_current(generation);
    if let Some(failure) = teardown_failure(&closure) {
        (context.log)(&failure);
    }
    (context.log)("Hub connection ended.");
}

/// Describes a session teardown that did not finish cleanly, with the close
/// that started it, or `None` for a clean one.
///
/// A handler still running when the close grace expired is the teardown
/// failure a connection can have here: what it holds (a child process, an
/// exclusivity claim) outlives the hub that asked for it, and the operator
/// reading this process's stderr is the only party left to tell.
///
/// # Example
///
/// ```ignore
/// // A closure whose grace expired with one handler still running:
/// assert!(teardown_failure(&closure).unwrap().contains("1 handler(s)"));
/// ```
fn teardown_failure(closure: &SessionClosure) -> Option<String> {
    if closure.unfinished_handlers == 0 {
        return None;
    }
    let reason = closure
        .reason
        .as_deref()
        .map_or_else(String::new, |reason| format!(": {reason}"));
    Some(format!(
        "Hub connection teardown failed: {} handler(s) were still running when the close grace \
         expired (close {}{reason}).",
        closure.unfinished_handlers, closure.code
    ))
}

/// [`crate::transport::hello_capabilities`] for this connection's `hello`.
///
/// No request is in flight yet to cancel this against — a fresh token that
/// never fires, bounded only by `GIT_PROBE_TIMEOUT` internally. See
/// `hello_capabilities`'s own doc comment.
async fn probe_capabilities(
    context: &ConnectionContext,
    registry: &Registry,
) -> serde_json::Map<String, serde_json::Value> {
    #[cfg(test)]
    context
        .seams
        .capability_probes
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    crate::transport::hello_capabilities(
        context.slot,
        &context.mango_home,
        registry,
        &CancellationToken::new(),
    )
    .await
}

/// Refuses a dial from a hub bound to another environment record. Refused
/// before this side's `hello` goes out, so the incumbent is never disturbed
/// and the refused hub learns only the code and reason. Logged first, as
/// for a malformed header.
async fn refuse_already_bound<P: Port>(port: P, context: &ConnectionContext) {
    (context.log)(
        "Refused a hub connection: this runtime is already bound to another environment.",
    );
    close_port(
        port,
        binding::ALREADY_BOUND_CLOSE_CODE,
        binding::ALREADY_BOUND_REASON,
    )
    .await;
}

/// Closes a port nothing ever became a session over — a refused admission,
/// or one that lost the race before a session was ever built.
///
/// Then reads the port until the peer's own close arrives (bounded by
/// [`REFUSAL_DRAIN_GRACE`], the protocol crate's own bound for the refusals
/// the WebSocket acceptor sends) instead of dropping it at once: by now the hub
/// has usually sent its `hello`, and a socket dropped with those bytes still
/// unread is reset rather than closed on Windows (and on BSD-derived
/// stacks — see [`drain_request_headers`]), which throws away the close
/// frame and leaves the hub with no code to act on.
async fn close_port<P: Port>(port: P, code: u16, reason: &str) {
    let (tx, mut rx) = port.split();
    tx.close(code, Some(reason.to_string())).await;
    let _ = tokio::time::timeout(REFUSAL_DRAIN_GRACE, async {
        while let Some(inbound) = rx.recv().await {
            if matches!(inbound, Inbound::Closed(_)) {
                return;
            }
        }
    })
    .await;
}

/// The exact bytes a plain `GET /health` request line starts with, checked
/// via [`TcpStream::peek`] — which does not remove anything from the
/// socket's read queue, so a stream that turns out *not* to be a health
/// check is handed to the WebSocket acceptor untouched.
const HEALTH_CHECK_PREFIX: &[u8] = b"GET /health ";

/// True when `stream`'s first bytes are a `GET /health` request line.
///
/// Health checks share the listener a hub upgrades on, so they must be told
/// apart before the WebSocket acceptor, which has no vocabulary for anything
/// but an upgrade and would reject a plain health check (or a Direct URL
/// user opening the address in a browser) as a failed handshake.
async fn is_health_check(stream: &TcpStream) -> bool {
    let mut buffer = [0u8; HEALTH_CHECK_PREFIX.len()];
    matches!(
        stream.peek(&mut buffer).await,
        Ok(n) if n >= buffer.len() && buffer == *HEALTH_CHECK_PREFIX
    )
}

/// How much of a health check's own request line/headers this will read
/// looking for the end of them before giving up — a GET has no body, so
/// nothing legitimate runs past a few hundred bytes; this only bounds a
/// peer that never finishes sending them.
const MAX_HEALTH_CHECK_REQUEST_BYTES: usize = 8192;

/// Reads and discards `stream`'s pending bytes up to the end of the request
/// headers (`\r\n\r\n`), or until [`MAX_HEALTH_CHECK_REQUEST_BYTES`] is
/// reached, or the peer stops sending.
///
/// [`is_health_check`] only *peeks* the first bytes — nothing has actually
/// been read off the socket yet by the time this runs, so the peer's whole
/// request (everything past what the peek buffer happened to cover) is
/// still sitting unread in the kernel's receive buffer. Draining it here,
/// before [`respond_health`] writes anything, is what keeps this from
/// closing with unread data still queued: BSD-derived stacks (macOS
/// included) answer a close with unread bytes pending by sending an RST
/// instead of a FIN, discarding whatever was just written along with it —
/// measured as this exact failure on macOS CI (`ConnectionReset` on the
/// client's read) while the identical code passed on Linux, which is more
/// forgiving of this precise timing.
async fn drain_request_headers(stream: &mut TcpStream) {
    let mut accumulated = Vec::new();
    let mut chunk = [0u8; 512];
    loop {
        match tokio::io::AsyncReadExt::read(stream, &mut chunk).await {
            Ok(0) => return, // the peer closed its write half; nothing left to drain
            Ok(n) => {
                accumulated.extend_from_slice(&chunk[..n]);
                if accumulated.windows(4).any(|window| window == b"\r\n\r\n") {
                    return;
                }
                if accumulated.len() >= MAX_HEALTH_CHECK_REQUEST_BYTES {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

/// Answers a health check with `{ "status": "ok", "version" }`, then closes
/// the connection — this is a one-shot HTTP response, never a kept-alive
/// socket, since nothing here speaks HTTP beyond this one reply.
async fn respond_health(mut stream: TcpStream, runtime_version: &str) {
    drain_request_headers(&mut stream).await;
    let body = serde_json::json!({ "status": "ok", "version": runtime_version }).to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = tokio::io::AsyncWriteExt::write_all(&mut stream, response.as_bytes()).await;
    let _ = tokio::io::AsyncWriteExt::shutdown(&mut stream).await;
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::sync::{Barrier, oneshot};

    use mango_protocol::frame::PeerInfo;
    use mango_protocol::port::port_pair;
    use mango_protocol::session::{Session, SessionOptions, SessionState};

    use super::{ActiveGeneration, Admission, AdmittedGeneration, ServeState};

    #[tokio::test]
    async fn an_accepted_connection_does_not_hold_back_small_writes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (accepted, _dialled) =
            tokio::join!(listener.accept(), tokio::net::TcpStream::connect(address));
        let (stream, _peer) = accepted.unwrap();
        super::send_without_delay(&stream, &|line: &str| {
            panic!("expected no log line: {line}")
        });
        let nodelay = stream.nodelay().unwrap();
        assert!(nodelay, "expected TCP_NODELAY: true | received: {nodelay}");
    }

    /// The case the bound exists for: a task that never ends on its own is
    /// aborted and counted, and one that finished in time is not.
    #[tokio::test(start_paused = true)]
    async fn shutdown_aborts_only_a_task_that_outlives_the_grace() {
        let mut tasks = tokio::task::JoinSet::new();
        tasks.spawn(async {});
        tasks.spawn(std::future::pending());
        let aborted = super::join_or_abort(&mut tasks, super::SHUTDOWN_DRAIN_GRACE).await;
        assert_eq!(
            aborted, 1,
            "expected only the stuck task aborted: 1 | received: {aborted}"
        );
        assert!(
            tasks.is_empty(),
            "expected no task left after shutdown | received: {}",
            tasks.len()
        );
    }

    /// A task that reacts to cancellation is joined and runs its own cleanup.
    #[tokio::test(start_paused = true)]
    async fn shutdown_joins_a_cooperating_task_without_aborting_it() {
        let mut tasks = tokio::task::JoinSet::new();
        let cancel = tokio_util::sync::CancellationToken::new();
        let cleaned_up = Arc::new(AtomicUsize::new(0));
        tasks.spawn({
            let cancel = cancel.clone();
            let cleaned_up = Arc::clone(&cleaned_up);
            async move {
                cancel.cancelled().await;
                cleaned_up.fetch_add(1, Ordering::SeqCst);
            }
        });
        cancel.cancel();
        let aborted = super::join_or_abort(&mut tasks, super::SHUTDOWN_DRAIN_GRACE).await;
        assert_eq!(
            (aborted, cleaned_up.load(Ordering::SeqCst)),
            (0, 1),
            "expected (aborted, cleaned up): (0, 1) | received the pair above"
        );
    }

    /// A named fake for the connection log: every line, in order.
    #[derive(Clone, Default)]
    struct RecordingLog(Arc<std::sync::Mutex<Vec<String>>>);

    impl RecordingLog {
        fn sink(&self) -> Box<dyn Fn(&str) + Send + Sync> {
            let lines = Arc::clone(&self.0);
            Box::new(move |line: &str| lines.lock().unwrap().push(line.to_owned()))
        }

        fn lines(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }

        fn mentions(&self, needle: &str) -> bool {
            self.lines().iter().any(|line| line.contains(needle))
        }
    }

    fn active_generation(state: &ServeState) -> Option<u64> {
        state
            .inner
            .lock()
            .expect("ServeState mutex poisoned")
            .active
            .as_ref()
            .map(|active| active.generation)
    }

    /// A superseding connection must not say `hello` until the generation it
    /// replaced has finished its own cleanup: the two sessions would
    /// otherwise share the runtime's MCP servers, terminals and update
    /// claims for a moment. The superseded generation here is a published
    /// entry whose cleanup signal the test holds; the newcomer's hello may
    /// reach the hub only once the test lets go of it.
    #[tokio::test]
    async fn a_second_hello_waits_for_the_superseded_connections_cleanup() {
        use std::time::{Duration, Instant};

        use mango_protocol::frame::Frame;
        use mango_protocol::port::{Inbound, Port, PortRx};

        let state = Arc::new(ServeState::new());
        let Admission::Admitted {
            generation: superseded,
            released: cleanup_finished,
            ..
        } = state.try_admit(None)
        else {
            panic!("expected an empty runtime to admit the first generation");
        };

        let home = crate::test_support::scratch_dir("serve-held-cleanup");
        let log = RecordingLog::default();
        let context = Arc::new(super::ConnectionContext {
            token: "unused".into(),
            slot: crate::runtime_home::RuntimeSlot::Host,
            mango_home: home.to_path_buf(),
            runtime_version: "0.0.0".into(),
            restart: crate::transport::UpdateRestart::unsupervised(),
            log: log.sink(),
            seams: super::TestSeams::default(),
        });
        let (hub_port, runtime_port) = port_pair();
        let (hub_tx, mut hub_rx) = hub_port.split();
        let connection = tokio::spawn(super::serve_upgraded(
            runtime_port,
            crate::transport::upgrade_head::BindingHeader::Absent,
            Arc::clone(&state),
            context,
        ));

        // Gate: the newcomer has claimed the next generation. Nothing awaits
        // between that claim and the wait on the superseded cleanup.
        let real_deadline = Instant::now() + Duration::from_secs(30);
        while active_generation(&state) != Some(superseded + 1) {
            assert!(
                Instant::now() < real_deadline,
                "expected the newcomer to claim generation {} | received: {:?}",
                superseded + 1,
                active_generation(&state)
            );
            tokio::task::yield_now().await;
        }
        // A newcomer that did not wait would say hello well inside this
        // real-time window; one that waits cannot say it at all.
        let window = Instant::now() + Duration::from_millis(250);
        while Instant::now() < window {
            if let Ok(inbound) = tokio::time::timeout(Duration::ZERO, hub_rx.recv()).await {
                let received = format!("{inbound:?}");
                panic!(
                    "expected nothing from the newcomer while the superseded cleanup is held | \
                     received: {}",
                    received.get(..80).unwrap_or(&received)
                );
            }
            tokio::task::yield_now().await;
        }
        assert!(
            !log.mentions("superseded"),
            "expected no supersession logged before the cleanup finished | received: {:?}",
            log.lines()
        );

        drop(cleanup_finished);
        let first = tokio::time::timeout(Duration::from_secs(30), hub_rx.recv())
            .await
            .expect("expected the newcomer's hello once the superseded cleanup finished");
        let received = format!("{first:?}");
        assert!(
            matches!(first, Some(Inbound::Frame(Frame::Hello(_)))),
            "expected the newcomer's first frame to be hello | received: {}",
            received.get(..80).unwrap_or(&received)
        );
        assert!(
            log.mentions("superseded the previous one"),
            "expected the supersession logged | received: {:?}",
            log.lines()
        );

        drop((hub_tx, hub_rx));
        tokio::time::timeout(Duration::from_secs(30), connection)
            .await
            .expect("expected the newcomer to end once its hub went away")
            .expect("the connection task must not panic");
    }

    /// A generation superseded while still waiting for its predecessor has no
    /// session, yet the third one must not run beside the first's teardown.
    #[tokio::test]
    async fn a_third_hello_waits_for_the_first_generations_cleanup() {
        use std::time::{Duration, Instant};

        use mango_protocol::frame::Frame;
        use mango_protocol::port::{Inbound, Port, PortClosure, PortRx};

        let state = Arc::new(ServeState::new());
        let Admission::Admitted {
            released: first_cleanup_finished,
            ..
        } = state.try_admit(None)
        else {
            panic!("expected an empty runtime to admit the first generation");
        };

        let home = crate::test_support::scratch_dir("serve-three-generations");
        let log = RecordingLog::default();
        let context = Arc::new(super::ConnectionContext {
            token: "unused".into(),
            slot: crate::runtime_home::RuntimeSlot::Host,
            mango_home: home.to_path_buf(),
            runtime_version: "0.0.0".into(),
            restart: crate::transport::UpdateRestart::unsupervised(),
            log: log.sink(),
            seams: super::TestSeams::default(),
        });
        let dial = |expected_generation: u64| {
            let (hub_port, runtime_port) = port_pair();
            let connection = tokio::spawn(super::serve_upgraded(
                runtime_port,
                crate::transport::upgrade_head::BindingHeader::Absent,
                Arc::clone(&state),
                Arc::clone(&context),
            ));
            let state = Arc::clone(&state);
            async move {
                let deadline = Instant::now() + Duration::from_secs(30);
                while active_generation(&state) != Some(expected_generation) {
                    assert!(
                        Instant::now() < deadline,
                        "expected claimed generation: {expected_generation} | received: {:?}",
                        active_generation(&state)
                    );
                    tokio::task::yield_now().await;
                }
                (hub_port.split(), connection)
            }
        };
        let ((_second_tx, mut second_rx), second) = dial(2).await;
        let ((third_tx, mut third_rx), third) = dial(3).await;

        let early = tokio::time::timeout(Duration::from_millis(250), third_rx.recv()).await;
        assert!(
            early.is_err(),
            "expected nothing from the third dial while the first cleanup is held | received: \
             {early:.120?}"
        );

        drop(first_cleanup_finished);
        let hello = tokio::time::timeout(Duration::from_secs(30), third_rx.recv())
            .await
            .expect("expected the third dial's hello once the first cleanup finished");
        assert!(
            matches!(hello, Some(Inbound::Frame(Frame::Hello(_)))),
            "expected the third dial's first frame: hello | received: {hello:.120?}"
        );

        let displaced = tokio::time::timeout(Duration::from_secs(30), second_rx.recv())
            .await
            .expect("expected the second dial to be closed");
        assert!(
            matches!(
                &displaced,
                Some(Inbound::Closed(PortClosure::Closed {
                    code: Some(4409),
                    ..
                }))
            ),
            "expected the second dial closed as superseded: 4409 | received: {displaced:.200?}"
        );

        drop((third_tx, third_rx));
        for connection in [second, third] {
            tokio::time::timeout(Duration::from_secs(30), connection)
                .await
                .expect("expected the connection task to end")
                .expect("the connection task must not panic");
        }
    }

    /// A dial that admission would refuse as already bound is refused
    /// before capability probing runs: a hub for another environment must
    /// not make this runtime walk `PATH` or run `git` for nothing.
    #[tokio::test]
    async fn an_already_bound_refusal_runs_no_capability_probe() {
        use std::time::Duration;

        use mango_protocol::port::{Inbound, Port, PortClosure, PortRx};

        let state = Arc::new(ServeState::new());
        assert!(
            matches!(state.try_admit(Some("env-a")), Admission::Admitted { .. }),
            "expected an empty runtime to admit the incumbent"
        );

        let home = crate::test_support::scratch_dir("serve-bound-no-probe");
        let log = RecordingLog::default();
        let context = Arc::new(super::ConnectionContext {
            token: "unused".into(),
            slot: crate::runtime_home::RuntimeSlot::Host,
            mango_home: home.to_path_buf(),
            runtime_version: "0.0.0".into(),
            restart: crate::transport::UpdateRestart::unsupervised(),
            log: log.sink(),
            seams: super::TestSeams::default(),
        });
        let (hub_port, runtime_port) = port_pair();
        let (_hub_tx, mut hub_rx) = hub_port.split();
        let connection = tokio::spawn(super::serve_upgraded(
            runtime_port,
            crate::transport::upgrade_head::BindingHeader::Key("env-b".into()),
            Arc::clone(&state),
            Arc::clone(&context),
        ));

        let first = tokio::time::timeout(Duration::from_secs(30), hub_rx.recv())
            .await
            .expect("expected the refused dial to answer within 30s");
        let received = format!("{first:?}");
        assert!(
            matches!(
                &first,
                Some(Inbound::Closed(PortClosure::Closed { code: Some(code), .. }))
                    if *code == super::binding::ALREADY_BOUND_CLOSE_CODE
            ),
            "expected close {} | received: {}",
            super::binding::ALREADY_BOUND_CLOSE_CODE,
            received.get(..120).unwrap_or(&received)
        );
        drop(hub_rx);
        tokio::time::timeout(Duration::from_secs(30), connection)
            .await
            .expect("expected the refused connection to end")
            .expect("the connection task must not panic");

        let probes = context.seams.capability_probes.load(Ordering::SeqCst);
        assert_eq!(
            probes, 0,
            "expected capability probes: 0 | received: {probes}"
        );
        assert!(
            log.mentions("already bound"),
            "expected the refusal logged | received: {:?}",
            log.lines()
        );
    }

    /// The already-bound preview only skips early probing; admission is still
    /// `try_admit`'s call. An incumbent released between the two must not
    /// cost the newcomer a spurious 4423: it is admitted, probes once, and
    /// says `hello`.
    #[tokio::test]
    async fn a_dial_whose_incumbent_leaves_after_the_preview_is_admitted() {
        use std::time::Duration;

        use mango_protocol::frame::Frame;
        use mango_protocol::port::{Inbound, Port, PortRx};

        let state = Arc::new(ServeState::new());
        let Admission::Admitted {
            generation: incumbent,
            ..
        } = state.try_admit(Some("env-a"))
        else {
            panic!("expected an empty runtime to admit the incumbent");
        };

        let home = crate::test_support::scratch_dir("serve-bound-then-released");
        let log = RecordingLog::default();
        let release_state = Arc::clone(&state);
        let context = Arc::new(super::ConnectionContext {
            token: "unused".into(),
            slot: crate::runtime_home::RuntimeSlot::Host,
            mango_home: home.to_path_buf(),
            runtime_version: "0.0.0".into(),
            restart: crate::transport::UpdateRestart::unsupervised(),
            log: log.sink(),
            seams: super::TestSeams {
                after_bound_preview: Some(Box::new(move || {
                    release_state.clear_if_current(incumbent);
                })),
                ..super::TestSeams::default()
            },
        });
        let (hub_port, runtime_port) = port_pair();
        let (hub_tx, mut hub_rx) = hub_port.split();
        let connection = tokio::spawn(super::serve_upgraded(
            runtime_port,
            crate::transport::upgrade_head::BindingHeader::Key("env-b".into()),
            Arc::clone(&state),
            Arc::clone(&context),
        ));

        let first = tokio::time::timeout(Duration::from_secs(30), hub_rx.recv())
            .await
            .expect("expected the admitted dial to say hello within 30s");
        let received = format!("{first:?}");
        assert!(
            matches!(first, Some(Inbound::Frame(Frame::Hello(_)))),
            "expected the newcomer's hello, not a refusal | received: {}",
            received.get(..120).unwrap_or(&received)
        );
        let probes = context.seams.capability_probes.load(Ordering::SeqCst);
        assert_eq!(
            probes, 1,
            "expected capability probes: 1 | received: {probes}"
        );
        assert!(
            !log.mentions("already bound"),
            "expected no already-bound refusal logged | received: {:?}",
            log.lines()
        );

        drop((hub_tx, hub_rx));
        tokio::time::timeout(Duration::from_secs(30), connection)
            .await
            .expect("expected the newcomer to end once its hub went away")
            .expect("the connection task must not panic");
    }

    /// A handler still running when the close grace expires is a teardown
    /// failure, and the line names how many and the close that started it.
    /// A clean close reports nothing.
    #[tokio::test(start_paused = true)]
    async fn a_teardown_that_outlives_the_close_grace_is_described_with_its_close() {
        let (hub_port, runtime_port) = port_pair();
        let (entered_tx, entered) = oneshot::channel::<()>();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let (hub, _hub_driver) = Session::spawn(hub_port, SessionOptions::new(peer("hub")));
        let (runtime, _runtime_driver) = Session::spawn(
            runtime_port,
            SessionOptions::new(peer("runtime"))
                .with_handler_grace(std::time::Duration::from_secs(5))
                .handle("test.parked", move |_params, _context| {
                    if let Some(entered) = entered_tx.lock().unwrap().take() {
                        let _ = entered.send(());
                    }
                    async { std::future::pending().await }
                }),
        );
        runtime.ready().await.expect("the pair handshakes");
        let request = tokio::spawn({
            let hub = hub.clone();
            async move { hub.request("test.parked", serde_json::json!({})).await }
        });
        entered.await.expect("the parked handler starts");

        let closure = runtime
            .close(
                mango_protocol::close::close_codes::RELEASED,
                Some("Runtime stopped"),
            )
            .await;
        request.abort();

        let failure = super::teardown_failure(&closure)
            .expect("expected a teardown failure for a handler past the grace | received: None");
        assert!(
            failure.contains("1 handler(s)")
                && failure.contains(&format!(
                    "close {}: Runtime stopped",
                    mango_protocol::close::close_codes::RELEASED
                )),
            "expected the handler count and the close in the line | received: {failure}"
        );

        let (clean, _peer) = live_session().await;
        let clean_closure = clean
            .close(mango_protocol::close::close_codes::RELEASED, None)
            .await;
        assert_eq!(
            super::teardown_failure(&clean_closure),
            None,
            "expected a clean close to report no teardown failure"
        );
    }

    /// The property `serve`'s single `Mutex` exists for: however many
    /// connections race to admit at the exact instant shutdown begins, none
    /// of them may still be sitting in the active slot once everything
    /// settles — shutdown having taken (and not given back) the slot is
    /// exactly what must stop any of them from landing there afterwards.
    ///
    /// This replaces an earlier version of this test whose only assertion
    /// was `admitted + refused == CONCURRENT`, which is true by
    /// construction (`try_admit` returns exactly one variant, and each arm
    /// increments exactly one counter) and does not exercise the mutex at
    /// all — confirmed by deleting the `if inner.closed` check from
    /// `try_admit` entirely and observing that assertion still pass. The
    /// assertion below was measured, against the real defect of splitting
    /// `closed` out of the `Mutex` into its own flag checked outside the
    /// lock, to catch it on some fraction of single rounds — which is why
    /// this repeats the whole barrier round, with a fresh [`ServeState`]
    /// each time, rather than relying on one round to be enough.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn no_admission_survives_in_the_active_slot_after_shutdown_takes_it() {
        const CONCURRENT: usize = 64;
        const ROUNDS: usize = 200;

        for _ in 0..ROUNDS {
            let state = Arc::new(ServeState::new());
            let barrier = Arc::new(Barrier::new(CONCURRENT + 1));
            let admitted = Arc::new(AtomicUsize::new(0));
            let refused = Arc::new(AtomicUsize::new(0));

            let mut admitters = Vec::new();
            for _ in 0..CONCURRENT {
                let state = Arc::clone(&state);
                let barrier = Arc::clone(&barrier);
                let admitted = Arc::clone(&admitted);
                let refused = Arc::clone(&refused);
                admitters.push(tokio::spawn(async move {
                    barrier.wait().await;
                    match state.try_admit(None) {
                        Admission::Admitted { .. } => {
                            admitted.fetch_add(1, Ordering::SeqCst);
                            // Deliberately does *not* call
                            // `clear_if_current`: doing so would launder
                            // the exact leak this test exists to catch — an
                            // admission that landed after shutdown already
                            // took the active slot, then promptly tidied
                            // itself away before anything could observe it.
                        }
                        Admission::Refused => {
                            refused.fetch_add(1, Ordering::SeqCst);
                        }
                        Admission::AlreadyBound => {
                            unreachable!("no generation here announces a binding key")
                        }
                    }
                }));
            }
            let shutdown_state = Arc::clone(&state);
            let shutdown_barrier = Arc::clone(&barrier);
            let shutdown = tokio::spawn(async move {
                shutdown_barrier.wait().await;
                shutdown_state.begin_shutdown()
            });

            for admitter in admitters {
                admitter.await.unwrap();
            }
            let _ = shutdown.await.unwrap();

            // Documentation only, kept for readers, not load-bearing: every
            // call lands in exactly one bucket by construction, which is
            // exactly why this alone proved nothing (see the doc comment
            // above).
            assert_eq!(
                admitted.load(Ordering::SeqCst) + refused.load(Ordering::SeqCst),
                CONCURRENT
            );

            // The assertion that actually discriminates the defect.
            let leaked = state
                .inner
                .lock()
                .expect("ServeState mutex poisoned")
                .active
                .as_ref()
                .map(|active| active.generation);
            assert_eq!(
                leaked, None,
                "a generation was admitted after shutdown took the active slot"
            );
        }
    }

    /// The other half of the same invariant: once shutdown has run, no
    /// later `try_admit` may succeed — admission and shutdown reading the
    /// same flag under the same lock is what this asserts.
    #[test]
    fn nothing_is_admitted_once_shutdown_has_started() {
        let state = ServeState::new();
        state.begin_shutdown();
        assert!(matches!(state.try_admit(None), Admission::Refused));
    }

    /// `release_active`'s completion signal actually fires: a caller that
    /// awaits it after the owning generation's local sender drops observes
    /// that drop as a resolved receiver, not a hang.
    #[tokio::test]
    async fn a_released_generations_signal_resolves_once_its_owner_drops_the_sender() {
        let (previous, tx) = ActiveGeneration::placeholder(1, None);
        drop(tx); // the owning task's implicit drop on return
        super::release_active(
            previous,
            mango_protocol::close::close_codes::RELEASED,
            "test",
        )
        .await;
    }

    /// `still_current`/`publish`/`clear_if_current` must never let a
    /// superseded generation clear the *newer* one that replaced it — the
    /// exact bug a naive `active = None` (rather than a generation-checked
    /// clear) would reintroduce.
    #[test]
    fn a_superseded_generation_cannot_clear_the_generation_that_replaced_it() {
        let state = ServeState::new();
        let first = match state.try_admit(None) {
            Admission::Admitted { generation, .. } => generation,
            Admission::Refused | Admission::AlreadyBound => unreachable!(),
        };

        let second = match state.try_admit(None) {
            Admission::Admitted {
                generation,
                previous,
                ..
            } => {
                assert!(
                    previous.is_some(),
                    "the first generation must be handed back to release"
                );
                generation
            }
            Admission::Refused | Admission::AlreadyBound => unreachable!(),
        };

        // The (already-superseded) first generation's own task finally
        // finishes and tries to clear itself — it must be a no-op now.
        state.clear_if_current(first);
        assert!(
            state.still_current(second),
            "clearing a stale generation must never clear the current one"
        );
    }

    /// Admits an incumbent announcing `key` and publishes `session` for it.
    fn incumbent(state: &ServeState, key: Option<&str>, session: Option<Session>) -> u64 {
        let Admission::Admitted { generation, .. } = state.try_admit(key) else {
            panic!("expected an empty runtime to admit the incumbent");
        };
        if let Some(session) = session {
            assert!(state.publish(generation, session));
        }
        generation
    }

    fn outcome(admission: &Admission) -> &'static str {
        match admission {
            Admission::Admitted { .. } => "admitted",
            Admission::Refused => "refused (shutdown)",
            Admission::AlreadyBound => "already bound",
        }
    }

    /// A handshaken session pair; the runtime half is returned.
    async fn live_session() -> (Session, Session) {
        let (hub_port, runtime_port) = port_pair();
        let (hub, _hub_driver) = Session::spawn(hub_port, SessionOptions::new(peer("hub")));
        let (runtime, _runtime_driver) =
            Session::spawn(runtime_port, SessionOptions::new(peer("runtime")));
        runtime.ready().await.expect("the pair handshakes");
        (runtime, hub)
    }

    fn peer(role: &str) -> PeerInfo {
        PeerInfo {
            name: "test".into(),
            version: "0.0.0".into(),
            role: role.into(),
        }
    }

    /// A live incumbent bound to one record refuses a newcomer for another,
    /// and stays exactly where it was — same generation, still current.
    #[tokio::test]
    async fn a_live_incumbent_refuses_a_newcomer_bound_to_another_record() {
        let state = ServeState::new();
        let (runtime, _hub) = live_session().await;
        let first = incumbent(&state, Some("record-a"), Some(runtime));

        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(admission, Admission::AlreadyBound),
            "expected admission: already bound | received: {}",
            outcome(&admission)
        );
        assert!(
            state.still_current(first),
            "expected the incumbent to stay current after a refusal"
        );
    }

    /// A placeholder (admitted, no session yet) holds the runtime for its
    /// record too: its hub already said which record it speaks for.
    #[test]
    fn a_placeholder_incumbent_refuses_a_newcomer_bound_to_another_record() {
        let state = ServeState::new();
        let Admission::Admitted { generation, .. } = state.try_admit(Some("record-a")) else {
            panic!("expected an empty runtime to admit the incumbent");
        };
        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(admission, Admission::AlreadyBound),
            "expected admission: already bound | received: {}",
            outcome(&admission)
        );
        assert!(state.still_current(generation));
    }

    /// The same record reconnecting, and every combination with an older hub
    /// that sends no key, keeps the pre-binding supersede behaviour.
    #[tokio::test]
    async fn the_same_record_or_a_keyless_side_still_supersedes() {
        for (incumbent_key, newcomer_key) in [
            (Some("record-a"), Some("record-a")),
            (Some("record-a"), None),
            (None, Some("record-b")),
            (None, None),
        ] {
            let state = ServeState::new();
            let (runtime, _hub) = live_session().await;
            incumbent(&state, incumbent_key, Some(runtime));

            let admission = state.try_admit(newcomer_key);
            let Admission::Admitted { previous, .. } = &admission else {
                panic!(
                    "expected admission: admitted (supersede) for incumbent {incumbent_key:?} \
                     and newcomer {newcomer_key:?} | received: {}",
                    outcome(&admission)
                );
            };
            assert!(
                previous.is_some(),
                "expected the incumbent handed back to be superseded for incumbent \
                 {incumbent_key:?} and newcomer {newcomer_key:?}"
            );
        }
    }

    /// An incumbent whose session has already closed — its hub went away,
    /// and its task has not cleared the slot yet — no longer holds the
    /// runtime: a newcomer for another record wins.
    #[tokio::test]
    async fn a_newcomer_for_another_record_wins_once_the_incumbent_has_closed() {
        let state = ServeState::new();
        let (runtime, hub) = live_session().await;
        incumbent(&state, Some("record-a"), Some(runtime.clone()));
        hub.close(4000, None).await;
        runtime.closed().await;
        assert_eq!(runtime.state(), SessionState::Closed);

        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(
                admission,
                Admission::Admitted {
                    previous: Some(_),
                    ..
                }
            ),
            "expected admission: admitted over the closed incumbent | received: {}",
            outcome(&admission)
        );
    }

    /// An incumbent already released — superseded or cleared — is simply
    /// gone, and a newcomer for another record is admitted with nothing to
    /// supersede.
    #[tokio::test]
    async fn a_newcomer_for_another_record_is_admitted_once_the_incumbent_is_released() {
        let state = ServeState::new();
        let (runtime, _hub) = live_session().await;
        let first = incumbent(&state, Some("record-a"), Some(runtime));
        state.clear_if_current(first);

        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(admission, Admission::Admitted { previous: None, .. }),
            "expected admission: admitted with nothing to supersede | received: {}",
            outcome(&admission)
        );
    }

    /// A keyed placeholder whose connection task panics after admission is
    /// released by its guard: another record is admitted afterwards, with
    /// nothing left to supersede.
    #[tokio::test]
    async fn a_keyed_admission_is_released_when_its_task_panics() {
        let state = Arc::new(ServeState::new());
        let task_state = Arc::clone(&state);
        let task = tokio::spawn(async move {
            let Admission::Admitted { generation, .. } = task_state.try_admit(Some("record-a"))
            else {
                panic!("expected an empty runtime to admit the incumbent");
            };
            let _admitted = AdmittedGeneration::new(&task_state, generation);
            panic!("the connection task failed after admission");
        });
        assert!(task.await.expect_err("the task panics").is_panic());

        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(admission, Admission::Admitted { previous: None, .. }),
            "expected admission: admitted with nothing to supersede | received: {}",
            outcome(&admission)
        );
    }

    /// The same for a task that is aborted while it holds the admission.
    #[tokio::test]
    async fn a_keyed_admission_is_released_when_its_task_is_aborted() {
        let state = Arc::new(ServeState::new());
        let task_state = Arc::clone(&state);
        let (admitted_tx, admitted_rx) = oneshot::channel();
        let task = tokio::spawn(async move {
            let Admission::Admitted { generation, .. } = task_state.try_admit(Some("record-a"))
            else {
                panic!("expected an empty runtime to admit the incumbent");
            };
            let _admitted = AdmittedGeneration::new(&task_state, generation);
            let _ = admitted_tx.send(());
            std::future::pending::<()>().await;
        });
        admitted_rx.await.expect("the task admits before it parks");
        let refused = state.try_admit(Some("record-b"));
        assert!(
            matches!(refused, Admission::AlreadyBound),
            "expected the live admission to refuse another record | received: {}",
            outcome(&refused)
        );
        task.abort();
        assert!(task.await.expect_err("the task is aborted").is_cancelled());

        let admission = state.try_admit(Some("record-b"));
        assert!(
            matches!(admission, Admission::Admitted { previous: None, .. }),
            "expected admission: admitted with nothing to supersede | received: {}",
            outcome(&admission)
        );
    }

    /// What the pending-handshake tests below hand `handle_connection`: the
    /// accepting side of `MAX_PENDING_HANDSHAKES` loopback connections, plus
    /// the connecting ends, which the test holds open and silent.
    struct LoopbackPeers {
        /// The runtime's half of each connection, as `accept` returned it.
        accepted: Vec<tokio::net::TcpStream>,
        /// The peer's half; dropping one is what a hangup looks like.
        peers: Vec<tokio::net::TcpStream>,
    }

    /// Opens `count` loopback connections and accepts every one before the
    /// caller spawns anything, so no timer exists while the sockets are set up
    /// and paused time has nothing to jump over.
    async fn open_loopback_peers(count: usize) -> LoopbackPeers {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind a loopback listener");
        let address = listener.local_addr().expect("the listener's address");
        let mut peers = Vec::new();
        let mut accepted = Vec::new();
        for _ in 0..count {
            peers.push(
                tokio::net::TcpStream::connect(address)
                    .await
                    .expect("connect to the loopback listener"),
            );
            accepted.push(listener.accept().await.expect("accept the connection").0);
        }
        LoopbackPeers { accepted, peers }
    }

    fn pending_handshake_context() -> (Arc<ServeState>, Arc<super::ConnectionContext>) {
        let context = Arc::new(super::ConnectionContext {
            token: "unused".into(),
            slot: crate::runtime_home::RuntimeSlot::Host,
            // Never read: no peer here gets past the upgrade, so nothing
            // probes capabilities or builds a host.
            mango_home: std::path::PathBuf::from("unused-mango-home"),
            runtime_version: "0.0.0".into(),
            restart: crate::transport::UpdateRestart::unsupervised(),
            log: Box::new(|_line: &str| {}),
            seams: super::TestSeams::default(),
        });
        (Arc::new(ServeState::new()), context)
    }

    /// Hands every accepted stream to `handle_connection` under a permit from
    /// a fresh semaphore, the way the accept loop does, and returns that
    /// semaphore for the test to watch.
    fn spawn_pending_handshakes(
        accepted: Vec<tokio::net::TcpStream>,
        state: &Arc<ServeState>,
        context: &Arc<super::ConnectionContext>,
    ) -> Arc<tokio::sync::Semaphore> {
        let pending = Arc::new(tokio::sync::Semaphore::new(super::MAX_PENDING_HANDSHAKES));
        for stream in accepted {
            let permit = Arc::clone(&pending)
                .try_acquire_owned()
                .expect("a permit for each accepted peer");
            tokio::spawn(super::handle_connection(
                stream,
                permit,
                Arc::clone(state),
                Arc::clone(context),
            ));
        }
        pending
    }

    /// #1086: `MAX_PENDING_HANDSHAKES` peers that connect and never send a
    /// byte must give their permits back at the first-byte deadline, so a real
    /// hub arriving behind them is admitted in seconds, not after the whole
    /// upgrade timeout. Paused time makes the bound exact.
    #[tokio::test(start_paused = true)]
    async fn silent_peers_release_every_permit_at_the_first_byte_deadline() {
        let LoopbackPeers {
            accepted,
            peers: silent_peers,
        } = open_loopback_peers(super::MAX_PENDING_HANDSHAKES).await;
        let (state, context) = pending_handshake_context();
        let pending = spawn_pending_handshakes(accepted, &state, &context);

        let started = tokio::time::Instant::now();
        // A real hub needs one permit; waiting for all of them is the
        // stricter claim: nothing is left holding the admission budget. The
        // 1 ms slack keeps the deadline's own tick from racing this timer.
        let all_released = tokio::time::timeout(
            super::FIRST_BYTE_TIMEOUT + std::time::Duration::from_millis(1),
            Arc::clone(&pending).acquire_many_owned(super::MAX_PENDING_HANDSHAKES as u32),
        )
        .await;
        let elapsed = started.elapsed();
        assert!(
            all_released.is_ok(),
            "expected every silent peer's permit released by {:?} | received: {} of {} permits \
             free after {elapsed:?}",
            super::FIRST_BYTE_TIMEOUT,
            pending.available_permits(),
            super::MAX_PENDING_HANDSHAKES,
        );
        drop(silent_peers);
    }

    /// Splits an accepted stream into the half `handle_connection` owns and a
    /// duplicate handle on the same socket that the test can peek at. Both
    /// share one file description, so the duplicate must stay non-blocking.
    fn observe_accepted(
        accepted: tokio::net::TcpStream,
    ) -> (tokio::net::TcpStream, std::net::TcpStream) {
        let std_stream = accepted.into_std().expect("detach the accepted stream");
        let observer = std_stream
            .try_clone()
            .expect("duplicate the accepted socket");
        let accepted =
            tokio::net::TcpStream::from_std(std_stream).expect("re-register the accepted stream");
        (accepted, observer)
    }

    /// Blocks the test thread, in real time, until one byte sits in the
    /// accepted socket's receive queue.
    ///
    /// Paused tokio time jumps to the next timer whenever the runtime has
    /// nothing to poll, without waiting for the kernel. A byte the kernel
    /// has not queued yet is therefore invisible to the server task, and the
    /// first-byte deadline can fire first. Blocking here keeps the runtime
    /// from parking until the byte is queued, so the test orders the byte
    /// before the deadline instead of hoping loopback delivery is instant.
    fn wait_until_a_byte_is_queued(observer: &std::net::TcpStream) {
        const REAL_TIME_BUDGET: std::time::Duration = std::time::Duration::from_secs(5);
        let give_up_at = std::time::Instant::now() + REAL_TIME_BUDGET;
        let mut first_byte = [0u8; 1];
        loop {
            match observer.peek(&mut first_byte) {
                Ok(0) => panic!(
                    "expected one byte queued on the accepted socket | received: end of stream"
                ),
                Ok(_) => return,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(error) => panic!(
                    "expected one byte queued on the accepted socket | received: peek failed: \
                     {error}"
                ),
            }
            assert!(
                std::time::Instant::now() < give_up_at,
                "expected one byte queued on the accepted socket within {REAL_TIME_BUDGET:?} of \
                 real time | received: an empty receive queue"
            );
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }

    /// The first-byte deadline is only about silence. A peer that has sent a
    /// byte and then stalls is still bounded by the full upgrade timeout,
    /// counted from accept: it keeps its permit past the first-byte deadline
    /// and loses it at `UPGRADE_TIMEOUT`.
    #[tokio::test(start_paused = true)]
    async fn a_peer_that_sent_a_byte_keeps_its_permit_until_the_upgrade_timeout() {
        stalled_peer_after_one_byte(None).await;
    }

    /// #2438: the same claim when the kernel queues the byte late, as macOS
    /// loopback did on CI: a peer thread writes after 100 ms of real time.
    /// Paused time must not reach the first-byte deadline in that gap.
    #[tokio::test(start_paused = true)]
    async fn a_byte_the_kernel_queues_late_still_counts_before_the_first_byte_deadline() {
        stalled_peer_after_one_byte(Some(std::time::Duration::from_millis(100))).await;
    }

    /// Sends one byte of a request line half a first-byte deadline after
    /// accept, then asserts the permit survives past that deadline and goes
    /// at `UPGRADE_TIMEOUT`. `delivery_lag` is how long, in real time, a
    /// separate thread waits before writing; `None` writes directly.
    async fn stalled_peer_after_one_byte(delivery_lag: Option<std::time::Duration>) {
        use std::io::Write as _;
        use tokio::io::AsyncWriteExt as _;

        let LoopbackPeers { accepted, peers } = open_loopback_peers(1).await;
        let (accepted, observer) = observe_accepted(accepted.into_iter().next().expect("one"));
        let (state, context) = pending_handshake_context();
        let pending = spawn_pending_handshakes(vec![accepted], &state, &context);

        let started = tokio::time::Instant::now();
        tokio::time::sleep(super::FIRST_BYTE_TIMEOUT / 2).await;
        // Whatever keeps the peer's socket open until the end of the test: a
        // hangup would release the permit on its own.
        let _peer_stays_open: Box<dyn std::any::Any> = match delivery_lag {
            None => {
                let mut peer = peers.into_iter().next().expect("one peer");
                peer.write_all(b"G")
                    .await
                    .expect("send one byte of a request line");
                Box::new(peer)
            }
            Some(lag) => {
                let mut peer = peers
                    .into_iter()
                    .next()
                    .expect("one peer")
                    .into_std()
                    .expect("detach the peer");
                // The writer holds the socket until this sender drops.
                let (release_peer, hold_peer) = std::sync::mpsc::channel::<()>();
                std::thread::spawn(move || {
                    std::thread::sleep(lag);
                    peer.write_all(b"G").expect("send one byte after the lag");
                    let _ = hold_peer.recv();
                });
                Box::new(release_peer)
            }
        };
        wait_until_a_byte_is_queued(&observer);
        // Past the first-byte deadline, with the upgrade still half-sent.
        tokio::time::sleep(super::FIRST_BYTE_TIMEOUT * 2).await;
        assert_eq!(
            pending.available_permits(),
            super::MAX_PENDING_HANDSHAKES - 1,
            "expected the peer's one permit still held {:?} after accept | received: released",
            started.elapsed()
        );

        let released = tokio::time::timeout(
            super::UPGRADE_TIMEOUT,
            Arc::clone(&pending).acquire_many_owned(super::MAX_PENDING_HANDSHAKES as u32),
        )
        .await;
        assert!(
            released.is_ok(),
            "expected the permit released by the upgrade timeout of {:?} | received: still held \
             at {:?}",
            super::UPGRADE_TIMEOUT,
            started.elapsed()
        );
        assert_eq!(
            started.elapsed(),
            super::UPGRADE_TIMEOUT,
            "expected the stalled upgrade dropped at {:?} after accept | received: {:?}",
            super::UPGRADE_TIMEOUT,
            started.elapsed()
        );
    }
}
