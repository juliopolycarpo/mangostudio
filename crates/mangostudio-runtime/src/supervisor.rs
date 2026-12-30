//! Ownership and state transitions for [`crate::transport`]'s three entry
//! points, plus the join and shutdown-signal helpers they share.
//!
//! # Owners
//!
//! | What | Owned by | Ends when |
//! | --- | --- | --- |
//! | The runtime process | `main`/`cli` | every subcommand below returns |
//! | A `stdio` session | `transport::stdio::run` | the driver's `JoinHandle<SessionClosure>` resolves |
//! | A `serve` connection | `ServeState`, behind one `Mutex` | this or a newer generation releases it |
//! | A `serve` accept loop | `transport::serve::run`'s [`tokio::task::JoinSet`] | shutdown awaits every connection task |
//! | A `connect` dial | `transport::connect::run_one_connection`'s local scope | the dial's own `finally`-equivalent releases it before the next one starts |
//! | A `connect` heartbeat | the same dial's scope | stopped before that dial's driver is awaited |
//! | Every `Session` driver | the code that called [`mango_protocol::session::Session::spawn`] | its `JoinHandle<SessionClosure>` is awaited, never aborted |
//!
//! **No fire-and-forget.** Every `tokio::spawn` in this crate hands its
//! `JoinHandle` to something that awaits it before its own scope exits —
//! a [`tokio::task::JoinSet`] for a variable number of same-shaped tasks (accepted
//! connections in `serve`), a named local variable for a single one (a
//! dial's heartbeat, a session's driver, `cli`'s own signal-to-cancellation
//! watcher spawned by [`ShutdownSignals::watch`]).
//!
//! # State transitions
//!
//! A [`mango_protocol::session::Session`] already has its own three states
//! (`Handshaking` → `Ready` → `Closed`); this module does not duplicate
//! them. What it adds is the *transport*-level state around one or more
//! sessions:
//!
//! - **stdio**: `Idle → Serving → Released`. One session, one transition
//!   each way; `Released` is reached by exactly one path — the driver's
//!   `JoinHandle` resolving — whether that was a clean peer close, an EOF, or
//!   a `SIGINT`/`SIGTERM` calling [`mango_protocol::session::Session::close_now`]
//!   first.
//! - **serve**: `Idle → Active(generation) → Idle` (superseded or released),
//!   with `Closed` a terminal fourth state reachable from any of the above.
//!   Exactly one [`mango_protocol::session::Session`] is `Active` at a time;
//!   see `transport::serve`'s `ServeState` for the single mutex that makes
//!   "which generation is active" and "are we shutting down" the same
//!   synchronisation point.
//! - **connect**: `Dialling → Handshaking → Connected → Released`, looping
//!   back to `Dialling` after a backoff unless the closure was fatal (see
//!   `transport::connect::classify_closure`) or the process was asked to
//!   stop.
//!
//! # Admission and shutdown share one synchronisation point
//!
//! `stdio` has nothing to admit (one session, decided once at startup) and
//! `connect` has nothing to *accept* (it dials out), so the property this
//! section is about is `serve`'s alone: **the same `Mutex` that decides
//! whether a new connection may become active is the one shutdown sets its
//! flag under.** There is deliberately no separate "admission gate"
//! alongside it — a second lock guarding the same decision is a second
//! place the two could disagree about whether admission is still open,
//! which is exactly the race this module exists to rule out. See
//! `transport::serve::ServeState` and its `admit`/`begin_shutdown` methods,
//! and the barrier-based test in `transport::serve`'s test module that
//! drives N connections through `admit` concurrently with a `stop()` and
//! asserts `admitted + refused == N` with no double-active generation.
//!
//! # Cancellation is cooperative
//!
//! Every long-running loop in [`crate::transport`] (the `serve` accept
//! loop, the `connect` dial loop) checks a [`tokio_util::sync::CancellationToken`]
//! at its own natural yield points — before accepting, before dialling
//! again, in the `tokio::select!` racing a backoff sleep — and unwinds by
//! returning, the same way a `SIGINT` unwinds a `stdio` session by calling
//! [`mango_protocol::session::Session::close_now`] and then awaiting the
//! driver. Nothing in this crate's own code calls `.abort()` on a
//! [`tokio::task::JoinHandle`] as its normal shutdown path — the sole
//! exception is `transport::serve`'s `join_or_abort`, a bounded last resort
//! for a connection task that ignored its cancellation token, and that path
//! is itself tested to *not* fire on the happy path (see that module's
//! tests).
//!
//! # Limits owned elsewhere
//!
//! Every resource this crate spawns or admits has a named bound — see each
//! transport module's own constants. Two live outside this module:
//!
//! - **Blocking workers.** [`crate::blocking::run_blocking`] bounds every
//!   blocking filesystem, hash, and process call with
//!   [`crate::blocking::MAX_CONCURRENT_BLOCKING_TASKS`].
//! - **Output tails.** Each spawned process's captured output is bounded by
//!   its [`crate::subprocess::ProcessBudget`]. No PTY exists yet;
//!   the terminal plan owns that bound.

use tokio::task::JoinHandle;

/// Awaits `handle`, asserting by construction (the return type) that this is
/// a *join*, never an abort: every driver `JoinHandle` in [`crate::transport`]
/// is awaited through a call shaped like this one, not raced against a
/// timeout that would otherwise tempt a caller into aborting it instead.
///
/// # Panics
/// If `handle`'s task panicked (propagated) or was aborted from outside this
/// crate — both are `JoinError`, and both indicate a bug worth surfacing
/// loudly rather than swallowing into a synthetic closure.
pub async fn join_owned<T>(handle: JoinHandle<T>) -> T {
    handle
        .await
        .expect("an owned task must run to completion, never be aborted or panic")
}

/// `SIGINT`/`SIGTERM` (Unix) or `CTRL_C`/`CTRL_BREAK`/`CTRL_CLOSE`/
/// `CTRL_LOGOFF`/`CTRL_SHUTDOWN` (Windows), unified behind one
/// [`ShutdownSignals::wait`] — every handler **eagerly** registered by
/// [`ShutdownSignals::install`], never inside `wait` itself.
///
/// That distinction is not cosmetic: `tokio::signal::ctrl_c()`'s own
/// documentation says its listener is installed "when [the future is] first
/// polled", not when it is called. A caller that only reaches for it lazily
/// — inside a `select!` arm sitting after a stretch of its own setup work —
/// loses any signal that arrives in that window to the process's default
/// disposition: no cooperative close, no exit code this crate controls.
/// `tokio::signal::unix::signal` and every `tokio::signal::windows`
/// listener register at the call itself, which is why
/// [`ShutdownSignals::install`] is the only place any of them is called.
///
/// # Windows termination budget
///
/// `CTRL_CLOSE`, `CTRL_LOGOFF` and `CTRL_SHUTDOWN` are terminating events:
/// Windows ends the process once the handler returns, or once its own
/// timeout expires (about 5 s for `CTRL_CLOSE`; system-defined at logoff
/// and shutdown). Tokio's handler parks its thread for these events instead
/// of returning, so the main thread keeps running: the session is
/// cancelled, the transport closes, `cli` then bounds the async runtime's
/// teardown by `RUNTIME_SHUTDOWN_GRACE` (2 s), and the process exits with
/// the code this crate chose. On the stdio path the session closes in
/// milliseconds and the teardown then waits out the full 2 s grace on the
/// blocking stdin reader, so the process exits about 2 s after the event,
/// inside the window. The
/// transports' worst-case backstops (`CONNECT_SHUTDOWN_GRACE` and `serve`'s
/// `SHUTDOWN_DRAIN_GRACE`, 5 s each, for a stuck peer) plus the 2 s runtime
/// grace can exceed it; then Windows terminates the process, which is the
/// same outcome as leaving the event unhandled, and owned process trees
/// still end with their Job object.
///
/// `CTRL_LOGOFF` is handled because the runtime never runs in session 0:
/// the installed user service is a Task Scheduler task in the user's
/// interactive session (`docs/operations/remote-runtimes.md`), and a
/// hub-spawned runtime lives in the hub's session. A logoff it receives is
/// therefore its own session ending. The "any user logs off" caveat in the Windows documentation
/// applies to real services, which must ignore the event.
pub struct ShutdownSignals {
    #[cfg(unix)]
    interrupt: tokio::signal::unix::Signal,
    #[cfg(unix)]
    terminate: tokio::signal::unix::Signal,
    #[cfg(windows)]
    ctrl_c: tokio::signal::windows::CtrlC,
    /// `CTRL_BREAK` is the only console event a parent can aim at a child
    /// spawned in its own process group; left unhandled, it kills the
    /// process with `STATUS_CONTROL_C_EXIT` instead of closing cooperatively.
    #[cfg(windows)]
    ctrl_break: tokio::signal::windows::CtrlBreak,
    /// The console window closed.
    #[cfg(windows)]
    ctrl_close: tokio::signal::windows::CtrlClose,
    /// The interactive session is logging off.
    #[cfg(windows)]
    ctrl_logoff: tokio::signal::windows::CtrlLogoff,
    /// The system is shutting down.
    #[cfg(windows)]
    ctrl_shutdown: tokio::signal::windows::CtrlShutdown,
}

impl ShutdownSignals {
    /// Registers every platform handler immediately.
    #[cfg(unix)]
    pub fn install() -> std::io::Result<Self> {
        Ok(Self {
            interrupt: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?,
            terminate: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?,
        })
    }

    /// Registers every platform handler immediately.
    #[cfg(windows)]
    pub fn install() -> std::io::Result<Self> {
        Ok(Self {
            ctrl_c: tokio::signal::windows::ctrl_c()?,
            ctrl_break: tokio::signal::windows::ctrl_break()?,
            ctrl_close: tokio::signal::windows::ctrl_close()?,
            ctrl_logoff: tokio::signal::windows::ctrl_logoff()?,
            ctrl_shutdown: tokio::signal::windows::ctrl_shutdown()?,
        })
    }

    /// Resolves once any registered signal arrives.
    #[cfg(unix)]
    pub async fn wait(&mut self) {
        tokio::select! {
            _ = self.interrupt.recv() => {}
            _ = self.terminate.recv() => {}
        }
    }

    /// Resolves once any registered signal arrives.
    #[cfg(windows)]
    pub async fn wait(&mut self) {
        tokio::select! {
            _ = self.ctrl_c.recv() => {}
            _ = self.ctrl_break.recv() => {}
            _ = self.ctrl_close.recv() => {}
            _ = self.ctrl_logoff.recv() => {}
            _ = self.ctrl_shutdown.recv() => {}
        }
    }

    /// Spawns an owned task that cancels `token` the first time a signal
    /// arrives, and returns its `JoinHandle` — the caller decides how to
    /// hold it (this crate's own rule is that every spawn does), not this
    /// function, which would otherwise be exactly the fire-and-forget spawn
    /// the rest of this module argues against.
    #[must_use]
    pub fn watch(mut self, token: tokio_util::sync::CancellationToken) -> JoinHandle<()> {
        tokio::spawn(async move {
            self.wait().await;
            token.cancel();
        })
    }
}
