//! Owns every external-agent session this runtime hosts: admission, the
//! aggregate cap, private scratch, consent revocation and awaited cleanup.
//!
//! A port of the session half of `apps/runtime/src/services/external-agents/
//! supervisor.ts`. Vendor protocols are the SDK's; this module decides who may
//! open what, holds what was opened, and proves it gone.
//!
//! # Owners
//!
//! | What | Owned by | Ends when |
//! | --- | --- | --- |
//! | An opening | its [`Slot::Opening`] entry and the task in [`Supervisor::tasks`] | the open settles; a result nobody will register is closed by that same task |
//! | A live session | its [`Slot::Live`] entry | [`Supervisor::close_session`] awaits the vendor close and removes the scratch |
//! | The consent watcher | [`Supervisor::tasks`] | the hub session closes, after every session is closed |
//!
//! Every spawned task is tracked. When the hub session ends, the watcher
//! cancels every opening and closes every live session before it returns.
//! Vendor process trees are also owned by the launcher, which reaps them at
//! runtime shutdown whether or not a close ran.
//!
//! # Authority
//!
//! A workspace is authorised only at open, through [`WorkspaceAuthority`],
//! after canonicalisation and an exact canonical-form check. The production
//! authority asks the hub on the calling session (`hub.workspace.authorize`,
//! see [`super::hub_authority`]) and fails closed on anything but an explicit
//! yes. Turn configuration may later narrow the roots an open authorised,
//! never widen them.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::failure::{AgentFailure, FailureCause, FailureContext};
pub(crate) use super::port::CloseCause;
use super::port::{AccountKey, AgentBackend, AgentSession, Host, SessionQuery};
use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::Session as HubSession;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use super::wire::{
    AckResult, CloseParams, Descriptor, DiscoverParams, DiscoverResult, ListSessionsParams,
    ListSessionsResult, OpenParams, OpenResult, RefreshAccountUsageParams,
    RefreshAccountUsageResult, TargetId,
};
use crate::probing::detection::path_env::PathEnv;
use mangostudio_runtime_contract::errors::{
    EXTERNAL_AGENT_LISTING_DETAIL, EXTERNAL_AGENT_LISTING_WORKSPACE_REQUIRED,
    EXTERNAL_AGENT_SESSION_DETAIL,
};
use mangostudio_runtime_core::blocking::run_blocking;
use mangostudio_runtime_core::consent::read::{ConsentRead, ConsentReader};
use mangostudio_runtime_core::hex::hex;
use mangostudio_runtime_core::tool_argument::tool_argument;

/// How many sessions may be live or opening at once, as in the TS host.
pub(crate) const DEFAULT_SESSION_CAP: usize = 4;
/// How often a live or opening session re-reads `externalAgents` consent.
pub(crate) const CONSENT_POLL: Duration = Duration::from_millis(250);
/// How long one vendor close, or one late open's cleanup, may take before it
/// is reported as failed. Bounds awaited cleanup; never skips it silently.
pub(crate) const CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

/// The `details.kind` of an open refused at the session cap. The hub retries it for a while and
/// then names it to the client, which has copy for this spelling; `hub_retry_window_tests` ties it
/// to `EXTERNAL_AGENT_CAPACITY_CODE` in the shared package.
pub(crate) const CAPACITY_KIND: &str = "external_agent_capacity";
/// The longest one turn may run, approvals included, before the runtime ends
/// it with its own error and asks the vendor to stop — the TypeScript host's
/// `DEFAULT_HARD_TURN_TIMEOUT_MS`. The SDK's own `idle_timeout` bounds a
/// silent turn; this bounds one that keeps talking.
pub(crate) const HARD_TURN_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// A boxed future, for the object-safe ports below.
pub(crate) type PortFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Decides whether one canonical directory may be a session's workspace.
///
/// Only ever asked about a path that already exists, is a directory, and was
/// given in its canonical form. Omission is a denial; there is no allow-all.
///
/// `hub` is the session the call arrived on: the authority may ask the peer
/// that made the request, and never a different one.
pub(crate) trait WorkspaceAuthority: Send + Sync {
    /// Whether `canonical` may be opened, answered before any vendor launch.
    fn authorize<'a>(&'a self, hub: &'a HubSession, canonical: &'a Path) -> PortFuture<'a, bool>;
}

/// The fallback authority, for a host with no authorisation source: every
/// workspace is refused.
///
/// Test-only today: every admission runs on a hub session, so production
/// always has [`super::hub_authority::HubWorkspaceAuthority`] to ask. A
/// future caller without a session must use this, never an allow-all.
#[cfg(test)]
pub(crate) struct DenyEveryWorkspace;

#[cfg(test)]
impl WorkspaceAuthority for DenyEveryWorkspace {
    fn authorize<'a>(&'a self, _hub: &'a HubSession, _canonical: &'a Path) -> PortFuture<'a, bool> {
        Box::pin(async { false })
    }
}

/// Finds the executable a target launches, the way `probing.agent-clis` does.
pub(crate) trait ExecutableResolver: Send + Sync {
    /// The resolved path, or `None` when the target is not installed.
    fn resolve<'a>(
        &'a self,
        target: TargetId,
        cancel: &'a CancellationToken,
    ) -> PortFuture<'a, Option<PathBuf>>;
}

/// This machine's Codex account-fingerprint key, read fresh for each Codex
/// discovery so a home that becomes readable later is picked up without a
/// restart, as `hostLocalDigestKey()` was per call in the TypeScript adapter.
/// Blocking: the production source stats the home.
pub(crate) type AccountKeySource = Arc<dyn Fn() -> Option<AccountKey> + Send + Sync>;

/// Whether `externalAgents` consent is granted right now. A read that fails
/// closed answers `false`.
pub(crate) type ConsentProbe = Arc<dyn Fn() -> bool + Send + Sync>;

/// Everything the supervisor reaches outside itself, injected so tests use
/// named fakes rather than a vendor CLI or the real consent store.
pub(crate) struct Ports {
    /// Builds a target's harness.
    pub harnesses: Arc<dyn AgentBackend>,
    /// Authorises a session's workspace.
    pub workspaces: Arc<dyn WorkspaceAuthority>,
    /// Resolves a target's executable.
    pub executables: Arc<dyn ExecutableResolver>,
    /// This machine's environment snapshot, read per launch.
    pub environment: Arc<dyn Fn() -> PathEnv + Send + Sync>,
    /// A fresh `externalAgents` consent read.
    pub consent: ConsentProbe,
    /// A private, runtime-owned directory. Probes run with it as their
    /// working directory; each session gets a scratch leaf beneath it.
    pub private_root: PathBuf,
    /// This runtime's version, sent to vendors as the client identity.
    pub runtime_version: String,
    /// The host-local key Codex account fingerprints are computed under; see
    /// `isolation::account_fingerprint_key`. A `None` read sends no
    /// fingerprint.
    pub account_key: AccountKeySource,
    /// Live plus opening sessions allowed at once.
    pub session_cap: usize,
    /// How often consent is re-read while anything is live or opening.
    pub consent_poll: Duration,
    /// The bound on one watcher consent read; a read past it is unknown, not
    /// a withdrawal.
    pub consent_read_timeout: Duration,
    /// The bound on each awaited cleanup.
    pub cleanup_timeout: Duration,
    /// The bound on one turn, from its start to its end.
    pub hard_turn_timeout: Duration,
}

/// One live session, as registered after its open succeeded.
pub(crate) struct LiveSession {
    pub(super) session_id: String,
    pub(super) target: TargetId,
    workspace: PathBuf,
    /// The canonical roots `open` authorised; a turn may narrow them, never widen.
    pub(super) authorized_roots: std::collections::BTreeSet<String>,
    executable: Option<PathBuf>,
    opened_at: Instant,
    open_result: OpenResult,
    pub(super) session: Box<dyn AgentSession>,
    scratch: PathBuf,
    pub(super) closing: AtomicBool,
    closed: watch::Sender<Option<Result<(), CloseFailure>>>,
    /// Turns, receipts, interactions and the event stream to the hub.
    pub(super) turns: super::turns::TurnState,
}

/// Why a live session's close did not finish cleanly.
#[derive(Clone, Debug, PartialEq, Eq)]
enum CloseFailure {
    /// The owning close was dropped before the vendor finished closing — the
    /// hub went away mid-request. Expected at teardown, not a vendor fault.
    Interrupted,
    /// The vendor close or the scratch cleanup failed; the detail says how.
    Failed(String),
}

/// Publishes a live session's close outcome and drops its slot when the
/// owning `close_live` call finishes or is dropped, whichever comes first.
///
/// ```ignore
/// let _owner = CloseOwner { supervisor, live, outcome: Some(Ok(())) };
/// ```
struct CloseOwner<'a> {
    supervisor: &'a Supervisor,
    live: &'a Arc<LiveSession>,
    outcome: Option<Result<(), CloseFailure>>,
}

impl Drop for CloseOwner<'_> {
    fn drop(&mut self) {
        // A close dropped before it finished (the hub went away mid-request) never reached the
        // scratch removal after the vendor close. The session is closing and takes no more work,
        // and nothing else sweeps the leaf, so it goes here; removing a leaf twice is harmless.
        if matches!(self.outcome, Some(Err(CloseFailure::Interrupted))) {
            remove_scratch(&self.live.scratch);
        }
        {
            let mut slots = self.supervisor.slots();
            if matches!(slots.get(&self.live.session_id), Some(Slot::Live(current)) if Arc::ptr_eq(current, self.live))
            {
                slots.remove(&self.live.session_id);
            }
        }
        self.live.closed.send_replace(self.outcome.take());
    }
}

/// An operation stopped by its deadline, its caller or shutdown, with any
/// value it still produced while it was being told to stop.
struct Interrupted<T> {
    error: RemoteError,
    late: Option<T>,
}

/// What an open found when it took the lock.
enum Admission {
    /// The session is live: answer what its open answered.
    Ready(Box<OpenResult>),
    /// The same open is in flight: wait for its outcome.
    Join(Arc<Opening>),
    /// Nothing was there: this call reserved the slot.
    Fresh(Arc<Opening>),
}

enum Slot {
    Opening(Arc<Opening>),
    Live(Arc<LiveSession>),
}

/// An open in flight: joinable by a repeat of the same open, cancellable by a
/// close, consent revocation or shutdown, which record why.
struct Opening {
    target: TargetId,
    cancel: CancellationToken,
    close_cause: Mutex<Option<CloseCause>>,
    outcome: watch::Sender<Option<Result<OpenResult, RemoteError>>>,
    /// Resolves once the task is finished, including any cleanup of a result
    /// nobody registered. A close of an opening session waits on this.
    settled: watch::Sender<bool>,
    /// Why closing a session this open produced but never registered failed.
    cleanup_failure: Mutex<Option<String>>,
}

impl Opening {
    fn cancel_with(&self, cause: CloseCause) {
        let mut recorded = self
            .close_cause
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        recorded.get_or_insert(cause);
        drop(recorded);
        self.cancel.cancel();
    }

    fn record_cleanup(&self, outcome: Result<(), String>) {
        if let Err(detail) = outcome {
            *self
                .cleanup_failure
                .lock()
                .unwrap_or_else(|poison| poison.into_inner()) = Some(detail);
        }
    }

    /// Whether everything this open produced was released.
    fn cleanup_outcome(&self) -> Result<(), RemoteError> {
        let failure = self
            .cleanup_failure
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        match failure {
            None => Ok(()),
            Some(detail) => Err(RemoteError::new(
                codes::INTERNAL,
                format!("External-agent late-open cleanup failed: {detail}"),
            )),
        }
    }

    fn cause(&self) -> Option<CloseCause> {
        *self
            .close_cause
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

/// A health row for one live session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveSessionHealth {
    /// The hub's id.
    pub session_id: String,
    /// Its target.
    pub target: TargetId,
    /// Milliseconds since it opened.
    pub age_ms: u64,
    /// `idle`, `running` or `closing`.
    pub state: &'static str,
}

/// Owns every external-agent session for one hub session.
pub struct Supervisor {
    ports: Ports,
    slots: Mutex<HashMap<String, Slot>>,
    shutdown: CancellationToken,
    pub(super) tasks: TaskTracker,
    watcher_started: AtomicBool,
    /// Whether a consent-revocation close is already running, so the watcher starts one at a time.
    revoking: Arc<AtomicBool>,
    consent_reader: ConsentReader,
}

impl Supervisor {
    /// A supervisor with no sessions.
    ///
    /// # Example
    ///
    /// ```ignore
    /// let supervisor = Supervisor::new(ports);
    /// let result = supervisor.discover(params, &cancel).await?;
    /// ```
    pub(crate) fn new(ports: Ports) -> Arc<Self> {
        Arc::new(Self {
            ports,
            slots: Mutex::new(HashMap::new()),
            shutdown: CancellationToken::new(),
            tasks: TaskTracker::new(),
            watcher_started: AtomicBool::new(false),
            revoking: Arc::new(AtomicBool::new(false)),
            consent_reader: ConsentReader::new("externalAgents"),
        })
    }

    fn slots(&self) -> std::sync::MutexGuard<'_, HashMap<String, Slot>> {
        self.slots
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// The bound on one turn, from its start to its end.
    pub(super) fn hard_turn_timeout(&self) -> Duration {
        self.ports.hard_turn_timeout
    }

    /// Health rows for the live sessions, oldest first, and the true count.
    pub(crate) fn live_sessions(&self) -> (usize, Vec<LiveSessionHealth>) {
        let mut rows: Vec<_> = self
            .slots()
            .values()
            .filter_map(|slot| match slot {
                Slot::Live(live) => Some(Arc::clone(live)),
                Slot::Opening(_) => None,
            })
            .collect();
        rows.sort_by_key(|live| live.opened_at);
        let count = rows.len();
        let rows = rows
            .into_iter()
            .map(|live| LiveSessionHealth {
                session_id: live.session_id.clone(),
                target: live.target,
                age_ms: u64::try_from(live.opened_at.elapsed().as_millis()).unwrap_or(u64::MAX),
                state: if live.closing.load(Ordering::Acquire) {
                    "closing"
                } else if live.turns.is_busy() {
                    "running"
                } else {
                    "idle"
                },
            })
            .collect();
        (count, rows)
    }

    /// The `runtime.health` `externalAgents` subtree: the product targets, the
    /// live sessions (count kept true, rows bounded by the schema's limit),
    /// and this process's attestation unless the hub withdrew it.
    pub async fn health(&self, isolation_withdrawn: bool) -> serde_json::Value {
        const LIVE_SESSION_ROW_LIMIT: usize = 128;
        let (count, rows) = self.live_sessions();
        let rows: Vec<_> = rows
            .into_iter()
            .take(LIVE_SESSION_ROW_LIMIT)
            .map(|row| {
                serde_json::json!({
                    "sessionId": row.session_id,
                    "targetId": row.target,
                    "ageMs": row.age_ms,
                    "state": row.state,
                })
            })
            .collect();
        let mut health = serde_json::json!({
            "targets": TargetId::ALL,
            "liveSessionCount": count,
            "liveSessions": rows,
        });
        if !isolation_withdrawn
            && let Some(isolation) =
                run_blocking(super::isolation::detect_external_agent_isolation).await
        {
            health["identityIsolation"] = serde_json::json!(isolation);
        }
        health
    }

    /// The live session for `session_id`, refusing one that is closing.
    pub(super) fn require_live(&self, session_id: &str) -> Result<Arc<LiveSession>, RemoteError> {
        match self.slots().get(session_id) {
            Some(Slot::Live(live)) if !live.closing.load(Ordering::Acquire) => Ok(Arc::clone(live)),
            _ => Err(tool_argument(format!(
                "External-agent session {session_id:?} is not open; expected an open session id."
            ))),
        }
    }

    /// `external-agent.discover`: one descriptor per target that answered.
    ///
    /// Each target is bounded by `timeoutMs` on its own, so one slow vendor
    /// costs only its own descriptor. A batch where nothing answered is still
    /// a failure, carrying the first target's error.
    pub(crate) async fn discover(
        &self,
        params: DiscoverParams,
        cancel: &CancellationToken,
    ) -> Result<DiscoverResult, RemoteError> {
        let deadline = Duration::from_millis(params.timeout_ms);
        let outcomes = futures_util::future::join_all(
            params
                .target_ids
                .iter()
                .map(|target| self.discover_one(*target, deadline, cancel)),
        )
        .await;
        let mut first_error = None;
        let mut descriptors = Vec::new();
        for outcome in outcomes {
            match outcome {
                Ok(descriptor) => descriptors.push(descriptor),
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        if descriptors.is_empty() {
            return Err(first_error.unwrap_or_else(|| {
                RemoteError::new(
                    codes::INTERNAL,
                    "External-agent discovery returned no descriptors.",
                )
            }));
        }
        Ok(DiscoverResult { descriptors })
    }

    async fn discover_one(
        &self,
        target: TargetId,
        deadline: Duration,
        cancel: &CancellationToken,
    ) -> Result<Descriptor, RemoteError> {
        let host_cancel = CancellationToken::new();
        let work = async {
            let executable = self.ports.executables.resolve(target, cancel).await;
            let probe_dir = self.probe_dir().await?;
            let host = self
                .host_context(&probe_dir, None, None, &host_cancel)
                .await;
            stopped_before_launch(cancel, &host_cancel)?;
            let key = self.account_key(target).await;
            let found = self
                .ports
                .harnesses
                .discover(target, executable, host, key.as_ref())
                .await;
            let found = match found {
                Ok(found) => found,
                Err(error) => return Err(error.into_remote()),
            };
            Ok(found)
        };
        self.bounded(work, deadline, cancel, &host_cancel, || {
            format!(
                "External-agent discovery for {:?} timed out.",
                target.as_str()
            )
        })
        .await
        .map_err(|stopped| stopped.error)
    }

    /// `external-agent.open`.
    ///
    /// A repeat of an open for the same id joins it, or answers what it
    /// answered; the same id for another target is refused. The aggregate cap
    /// counts live and opening sessions together.
    pub(crate) async fn open(
        self: &Arc<Self>,
        params: OpenParams,
        session: &mango_protocol::session::Session,
        cancel: &CancellationToken,
    ) -> Result<OpenResult, RemoteError> {
        if self.shutdown.is_cancelled() {
            return Err(tool_argument(
                "The external-agent supervisor is closed; expected a live runtime session.",
            ));
        }
        let opening = match self.admit(&params)? {
            Admission::Ready(result) => return Ok(*result),
            Admission::Join(opening) => return join_opening(&opening).await,
            Admission::Fresh(opening) => opening,
        };
        self.start_watcher(session.clone());

        let params_session_id = params.session_id.clone();
        let this = Arc::clone(self);
        let task_opening = Arc::clone(&opening);
        let hub = session.clone();
        self.tasks.spawn(async move {
            let session_id = params.session_id.clone();
            let outcome = this.run_open(params, &task_opening, hub).await;
            let published = match outcome {
                Ok(live) => this.register(&session_id, &task_opening, live).await,
                Err(error) => {
                    this.remove_opening(&session_id, &task_opening);
                    Err(error)
                }
            };
            task_opening.outcome.send_replace(Some(published));
            task_opening.settled.send_replace(true);
        });

        tokio::select! {
            outcome = join_opening(&opening) => outcome,
            () = cancel.cancelled() => {
                // The hub stopped waiting. The open itself keeps its own
                // deadline; a result nobody registers is closed by its task.
                self.cancel_opening(&params_session_id, &opening, CloseCause::Requested).await;
                Err(RemoteError::new(codes::CANCELLED, "External-agent open was cancelled."))
            }
        }
    }

    /// Decides, under one lock, whether an open joins, answers, or starts.
    fn admit(&self, params: &OpenParams) -> Result<Admission, RemoteError> {
        let mut slots = self.slots();
        let existing_target = match slots.get(&params.session_id) {
            Some(Slot::Live(live)) => Some((
                live.target,
                Admission::Ready(Box::new(live.open_result.clone())),
            )),
            Some(Slot::Opening(opening)) => {
                Some((opening.target, Admission::Join(Arc::clone(opening))))
            }
            None => None,
        };
        if let Some((target, admission)) = existing_target {
            if target != params.target_id {
                return Err(tool_argument(format!(
                    "External-agent session {:?} already belongs to target {:?}; expected {:?}.",
                    params.session_id,
                    target.as_str(),
                    params.target_id.as_str()
                )));
            }
            return Ok(admission);
        }
        if self.shutdown.is_cancelled() {
            return Err(tool_argument(
                "The external-agent supervisor is closed; expected a live runtime session.",
            ));
        }
        if slots.len() >= self.ports.session_cap {
            // Its own kind, not `tool_argument`: the cap frees when a session's close ends, which
            // can take longer than the hub waited for it, so the hub may retry this refusal.
            return Err(RemoteError::new(
                codes::INTERNAL,
                format!(
                    "External-agent session capacity is {}; close a session before opening another.",
                    self.ports.session_cap
                ),
            )
            .with_detail("kind", CAPACITY_KIND));
        }
        let opening = Arc::new(Opening {
            target: params.target_id,
            cancel: self.shutdown.child_token(),
            close_cause: Mutex::new(None),
            outcome: watch::channel(None).0,
            settled: watch::channel(false).0,
            cleanup_failure: Mutex::new(None),
        });
        slots.insert(
            params.session_id.clone(),
            Slot::Opening(Arc::clone(&opening)),
        );
        Ok(Admission::Fresh(opening))
    }

    /// Runs one open to a live session, or fails having cleaned up after itself.
    async fn run_open(
        &self,
        params: OpenParams,
        opening: &Opening,
        hub: HubSession,
    ) -> Result<LiveSession, RemoteError> {
        let deadline = Duration::from_millis(params.timeout_ms);
        let host_cancel = CancellationToken::new();
        let cancel = opening.cancel.clone();
        let target = params.target_id;
        let work = async {
            refuse_unoffered_configuration(target, &params.configuration)?;
            let workspace = self
                .authorized_workspace(&hub, &params.workspace_path)
                .await?;
            // Every extra root is authorised at open, and refuses the whole
            // open if any one is not; a later turn may only narrow the set.
            let mut authorized_roots = std::collections::BTreeSet::from([path_text(&workspace)]);
            for root in &params.configuration.workspace_roots {
                authorized_roots.insert(path_text(&self.authorized_workspace(&hub, root).await?));
            }
            // Nothing is probed, created or launched once the open has been
            // told to stop: the grace in `bounded` is for work already
            // launched, and resolving an executable itself runs its version.
            stopped_before_launch(&cancel, &host_cancel)?;
            let executable = self
                .ports
                .executables
                .resolve(target, &cancel)
                .await
                .ok_or_else(|| not_installed(target))?;
            let scratch = self.session_scratch(&params.session_id).await?;
            let host = self
                .host_context(
                    &workspace,
                    Some(scratch.path()),
                    params.toolchain.as_ref(),
                    &host_cancel,
                )
                .await;
            stopped_before_launch(&cancel, &host_cancel)?;
            let opened = self
                .ports
                .harnesses
                .open(target, executable.clone(), host, &params)
                .await;
            match opened {
                Ok(session) => Ok((session, workspace, authorized_roots, executable, scratch)),
                Err(error) => Err(error.into_remote()),
            }
        };
        let opened = self
            .bounded(work, deadline, &cancel, &host_cancel, || {
                format!(
                    "Opening external-agent target {:?} timed out.",
                    target.as_str()
                )
            })
            .await;
        let (session, workspace, authorized_roots, executable, scratch) = match opened {
            Ok(opened) => opened,
            Err(stopped) => {
                // The vendor finished opening while it was being told to stop:
                // nobody will register that session, so it is closed here.
                if let Some((session, _, _, _, scratch)) = stopped.late {
                    let cause = opening.cause().unwrap_or(if self.shutdown.is_cancelled() {
                        CloseCause::Shutdown
                    } else {
                        CloseCause::Requested
                    });
                    let closed =
                        tokio::time::timeout(self.close_bound(target), session.close(cause)).await;
                    drop(scratch);
                    opening.record_cleanup(match closed {
                        Ok(Ok(())) => Ok(()),
                        Ok(Err(error)) => Err(error.to_string()),
                        Err(_) => Err("the vendor close did not finish in time".to_owned()),
                    });
                }
                return Err(stopped.error);
            }
        };
        let open_result = session.open_result(&params.configuration);
        let (closed, _) = watch::channel(None);
        Ok(LiveSession {
            session_id: params.session_id,
            target,
            workspace,
            authorized_roots,
            executable: Some(executable),
            opened_at: Instant::now(),
            open_result,
            session,
            scratch: scratch.keep(),
            closing: AtomicBool::new(false),
            closed,
            turns: super::turns::TurnState::new(hub),
        })
    }

    /// Makes an opened session live, unless a close, revocation or shutdown
    /// claimed it first; then it is closed for that cause and the open fails.
    async fn register(
        self: &Arc<Self>,
        session_id: &str,
        opening: &Arc<Opening>,
        live: LiveSession,
    ) -> Result<OpenResult, RemoteError> {
        let live = Arc::new(live);
        let refused = {
            let mut slots = self.slots();
            let cause = opening.cause();
            let still_ours = matches!(
                slots.get(session_id),
                Some(Slot::Opening(current)) if Arc::ptr_eq(current, opening)
            );
            if cause.is_none() && still_ours && !self.shutdown.is_cancelled() {
                slots.insert(session_id.to_owned(), Slot::Live(Arc::clone(&live)));
                None
            } else {
                if still_ours {
                    slots.remove(session_id);
                }
                Some(cause.unwrap_or(CloseCause::Shutdown))
            }
        };
        let Some(cause) = refused else {
            return Ok(live.open_result.clone());
        };
        let cleanup = self.finish_close(&live, cause).await;
        opening.record_cleanup(cleanup.clone());
        let message = "External-agent open was cancelled before registration.";
        Err(match cleanup {
            Ok(()) => RemoteError::new(codes::CANCELLED, message),
            Err(detail) => RemoteError::new(codes::CANCELLED, format!("{message} {detail}")),
        })
    }

    fn remove_opening(&self, session_id: &str, opening: &Arc<Opening>) {
        let mut slots = self.slots();
        if matches!(slots.get(session_id), Some(Slot::Opening(current)) if Arc::ptr_eq(current, opening))
        {
            slots.remove(session_id);
        }
    }

    /// `external-agent.close`: idempotent, and awaited. An unknown id is
    /// already closed. An opening one is cancelled, and this returns once its
    /// open has settled and anything it produced has been closed.
    pub(crate) async fn close_session(
        &self,
        params: CloseParams,
        cause: CloseCause,
    ) -> Result<AckResult, RemoteError> {
        let slot = {
            let slots = self.slots();
            match slots.get(&params.session_id) {
                None => return Ok(AckResult::OK),
                Some(Slot::Opening(opening)) => {
                    // Under the same lock `register` decides under, so the open
                    // either registered already (and is Live here) or will see
                    // this cause and close what it opened.
                    opening.cancel_with(cause);
                    Slot::Opening(Arc::clone(opening))
                }
                Some(Slot::Live(live)) => Slot::Live(Arc::clone(live)),
            }
        };
        match slot {
            Slot::Opening(opening) => {
                wait_settled(&opening).await;
                opening.cleanup_outcome().map(|()| AckResult::OK)
            }
            Slot::Live(live) => self.close_live(&live, cause).await.map(|()| AckResult::OK),
        }
    }

    /// Cancels an opening for `cause` under the slot lock, then, if the open
    /// had already registered, closes the live session it became.
    async fn cancel_opening(&self, session_id: &str, opening: &Arc<Opening>, cause: CloseCause) {
        let registered = {
            let slots = self.slots();
            match slots.get(session_id) {
                Some(Slot::Opening(current)) if Arc::ptr_eq(current, opening) => {
                    opening.cancel_with(cause);
                    None
                }
                Some(Slot::Live(live)) => Some(Arc::clone(live)),
                _ => None,
            }
        };
        if let Some(live) = registered {
            let _ = self.close_live(&live, cause).await;
        }
    }

    /// Closes one live session once, however many callers ask; every caller
    /// awaits the same outcome.
    async fn close_live(
        &self,
        live: &Arc<LiveSession>,
        cause: CloseCause,
    ) -> Result<(), RemoteError> {
        if !live.closing.swap(true, Ordering::AcqRel) {
            // This caller's future owns the close. If it is dropped mid-close
            // (a request aborted at hub teardown), the guard still publishes an
            // outcome, so every other closer — including `close_all` — returns.
            let mut guard = CloseOwner {
                supervisor: self,
                live,
                outcome: Some(Err(CloseFailure::Interrupted)),
            };
            guard.outcome = Some(
                self.finish_close(live, cause)
                    .await
                    .map_err(CloseFailure::Failed),
            );
        }
        let mut closed = live.closed.subscribe();
        let outcome = loop {
            if let Some(outcome) = closed.borrow_and_update().clone() {
                break outcome;
            }
            if closed.changed().await.is_err() {
                break Err(CloseFailure::Failed(
                    "the session owner ended without a cleanup record".to_owned(),
                ));
            }
        };
        outcome.map_err(|failure| match failure {
            // `CANCELLED`, not `INTERNAL`: the close was abandoned by its
            // caller, which a closer racing hub teardown should expect.
            CloseFailure::Interrupted => RemoteError::new(
                codes::CANCELLED,
                format!(
                    "External-agent session {:?} close was interrupted before the vendor finished \
                     closing.",
                    live.session_id
                ),
            ),
            CloseFailure::Failed(detail) => RemoteError::new(
                codes::INTERNAL,
                format!(
                    "External-agent session {:?} cleanup failed: {detail}",
                    live.session_id
                ),
            ),
        })
    }

    /// The vendor close, bounded, then the scratch leaf. Both always run.
    async fn finish_close(&self, live: &LiveSession, cause: CloseCause) -> Result<(), String> {
        let bound = self.close_bound(live.target);
        let vendor = tokio::time::timeout(bound, live.session.close(cause)).await;
        remove_scratch(&live.scratch);
        match vendor {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(error.to_string()),
            Err(_) => Err(format!(
                "the vendor close did not finish within {} ms",
                bound.as_millis()
            )),
        }
    }

    /// How long one vendor close of a `target` session may take: the SDK's
    /// documented worst case for that harness at the limits the backend runs
    /// with, with the cleanup bound on top, so a close that uses its whole
    /// documented budget is not reported as failed while the SDK still reaps.
    fn close_bound(&self, target: TargetId) -> Duration {
        self.ports
            .harnesses
            .close_budget(target)
            .saturating_add(self.ports.cleanup_timeout)
    }

    /// `external-agent.list-sessions`: the vendor's own history for one target.
    ///
    /// Never opens a conversation: it asks the harness, which uses a bounded
    /// probe connection. A `workspacePath` is authorised exactly as `open`
    /// authorises one, because a listing is a read of conversation titles. A target
    /// that lists one workspace at a time is refused when neither the request nor a
    /// live session names one: the probe directory holds no session, so its empty
    /// page would read as "this machine has none".
    pub(crate) async fn list_sessions(
        &self,
        params: ListSessionsParams,
        hub: &HubSession,
        cancel: &CancellationToken,
    ) -> Result<ListSessionsResult, RemoteError> {
        let live = self.live_for_target(params.session_id.as_deref(), params.target_id)?;
        let deadline = Duration::from_millis(params.timeout_ms);
        let host_cancel = CancellationToken::new();
        let target = params.target_id;
        if params.workspace_path.is_none()
            && live.is_none()
            && self.ports.harnesses.lists_one_workspace(target)
        {
            return Err(tool_argument(format!(
                "External-agent target {:?} lists sessions one workspace at a time; expected a workspacePath | received: none.",
                target.as_str()
            ))
            .with_detail(
                EXTERNAL_AGENT_LISTING_DETAIL,
                EXTERNAL_AGENT_LISTING_WORKSPACE_REQUIRED,
            ));
        }
        let work = async {
            let workspace = match &params.workspace_path {
                Some(path) => Some(self.authorized_workspace(hub, path).await?),
                None => None,
            };
            let executable = match &live {
                Some(live) => live.executable.clone(),
                None => self.ports.executables.resolve(target, cancel).await,
            };
            let cwd = match (&workspace, &live) {
                (Some(workspace), _) => workspace.clone(),
                (None, Some(live)) => live.workspace.clone(),
                (None, None) => self.probe_dir().await?,
            };
            let host = self.host_context(&cwd, None, None, &host_cancel).await;
            let query = SessionQuery {
                cursor: params.cursor.clone(),
                limit: params.limit.map(|limit| limit as usize),
                workspace_path: workspace.clone(),
            };
            stopped_before_launch(cancel, &host_cancel)?;
            match self
                .ports
                .harnesses
                .list_sessions(target, executable, host, query)
                .await
            {
                Ok(page) => Ok(page),
                Err(AgentFailure {
                    cause: FailureCause::Unsupported,
                    context: FailureContext::Direct,
                    ..
                }) => Err(tool_argument(format!(
                    "External-agent target {:?} cannot list sessions; expected a target with session listing.",
                    target.as_str()
                ))),
                Err(error) => Err(error.into_remote()),
            }
        };
        self.bounded(work, deadline, cancel, &host_cancel, || {
            format!(
                "Listing external-agent sessions for {:?} timed out.",
                target.as_str()
            )
        })
        .await
        .map_err(|stopped| stopped.error)
    }

    /// `external-agent.refresh-account-usage`.
    ///
    /// A live session is asked through its own connection. Without one, the
    /// SDK has no harness-level usage service, so the answer is `{}`: nothing
    /// to report, which is not the same as "no limits".
    pub(crate) async fn refresh_account_usage(
        &self,
        params: RefreshAccountUsageParams,
        cancel: &CancellationToken,
    ) -> Result<RefreshAccountUsageResult, RemoteError> {
        let live = self.live_for_target(params.session_id.as_deref(), params.target_id)?;
        let Some(live) = live else {
            return Ok(RefreshAccountUsageResult::default());
        };
        let deadline = Duration::from_millis(params.timeout_ms);
        let host_cancel = CancellationToken::new();
        let target = params.target_id;
        let work = async {
            match live.session.refresh_account_usage().await {
                Ok(usage) => Ok(usage),
                Err(AgentFailure {
                    cause: FailureCause::Unsupported,
                    context: FailureContext::Direct,
                    ..
                }) => Ok(RefreshAccountUsageResult::default()),
                Err(error) => Err(error.into_remote()),
            }
        };
        self.bounded(work, deadline, cancel, &host_cancel, || {
            format!(
                "External-agent account-usage refresh for {:?} timed out.",
                target.as_str()
            )
        })
        .await
        .map_err(|stopped| stopped.error)
    }

    fn live_for_target(
        &self,
        session_id: Option<&str>,
        target: TargetId,
    ) -> Result<Option<Arc<LiveSession>>, RemoteError> {
        let Some(session_id) = session_id else {
            return Ok(None);
        };
        let live = match self.slots().get(session_id) {
            Some(Slot::Live(live)) if !live.closing.load(Ordering::Acquire) => Arc::clone(live),
            _ => return Ok(None),
        };
        if live.target != target {
            return Err(tool_argument(format!(
                "Session {session_id:?} belongs to {:?}; expected {:?}.",
                live.target.as_str(),
                target.as_str()
            )));
        }
        Ok(Some(live))
    }

    /// Canonicalises `input`, requires it to have been given canonically, and
    /// asks the workspace authority. Mirrors `#canonicalAuthorizedWorkspace`.
    async fn authorized_workspace(
        &self,
        hub: &HubSession,
        input: &str,
    ) -> Result<PathBuf, RemoteError> {
        let requested = PathBuf::from(input);
        let canonical = run_blocking(move || mangostudio_runtime_core::canonical::canonical_directory(&requested))
        .await
        .ok_or_else(|| {
            tool_argument(format!(
                "External-agent workspace {input:?} is not a directory; expected an existing directory."
            ))
        })?;
        if path_text(&canonical) != input {
            return Err(tool_argument(format!(
                "External-agent workspace {input:?} is not canonical; expected {:?}.",
                path_text(&canonical)
            )));
        }
        if !self.ports.workspaces.authorize(hub, &canonical).await {
            return Err(tool_argument(format!(
                "External-agent workspace {input:?} is not authorized for this session; expected a workspace the runtime owner authorized."
            )));
        }
        Ok(canonical)
    }

    /// What a vendor launch needs from this machine. The environment snapshot and the toolchain
    /// selection both read the filesystem, so they run on the blocking pool.
    async fn host_context(
        &self,
        cwd: &Path,
        scratch: Option<&Path>,
        toolchain: Option<&crate::commands::toolchain::Selection>,
        cancel: &CancellationToken,
    ) -> Host {
        let snapshot = Arc::clone(&self.ports.environment);
        let toolchain = toolchain.cloned();
        let env = run_blocking(move || {
            crate::commands::toolchain::build(
                &snapshot(),
                toolchain.as_ref(),
                &crate::commands::toolchain::NativeToolchainFs,
            )
        })
        .await;
        Host {
            cwd: cwd.to_path_buf(),
            scratch: scratch.map(Path::to_path_buf),
            environment: env,
            runtime_version: self.ports.runtime_version.clone(),
            cancel: cancel.clone(),
        }
    }

    /// The fingerprint key for a Codex discovery, read off the async runtime;
    /// no other target reports an account fingerprint, so none reads it.
    async fn account_key(&self, target: TargetId) -> Option<AccountKey> {
        if target != TargetId::Codex {
            return None;
        }
        let source = Arc::clone(&self.ports.account_key);
        run_blocking(move || source()).await
    }

    /// The private directory probes run in. Created owner-only on first use.
    async fn probe_dir(&self) -> Result<PathBuf, RemoteError> {
        let dir = self.ports.private_root.join("probe");
        run_blocking(move || create_private_dir(&dir).map(|()| dir)).await
    }

    /// A fresh scratch leaf for one session, under the private root. A caller that stops waiting
    /// leaves nothing behind: the leaf is owned by its guard before it exists.
    async fn session_scratch(&self, session_id: &str) -> Result<ScratchLeaf, RemoteError> {
        let scratch_root = self.ports.private_root.join("scratch");
        // Unique per open, not per session id: supervisors of successive hub
        // connections share this root, and one's close must never remove the
        // leaf another's live session is using.
        let leaf = scratch_root.join(scratch_leaf_name(session_id, open_nonce()));
        run_blocking(move || {
            create_private_dir(&scratch_root)?;
            let leaf = ScratchLeaf(Some(leaf));
            create_private_dir(leaf.path())?;
            Ok(leaf)
        })
        .await
    }

    /// Runs `work` under `deadline`, the caller's `cancel` and shutdown.
    ///
    /// When one of them wins, `host_cancel` tells the harness to stop, and
    /// `work` is still polled for up to the cleanup bound so the harness can
    /// stop its vendor the way it knows how, rather than having its future
    /// dropped mid-exchange. A value it produces in that grace is returned as
    /// [`Interrupted::late`], for a caller that must release it. Past the
    /// grace `work` is dropped, and the launcher reaps what it started.
    async fn bounded<T>(
        &self,
        work: impl Future<Output = Result<T, RemoteError>>,
        deadline: Duration,
        cancel: &CancellationToken,
        host_cancel: &CancellationToken,
        timed_out: impl FnOnce() -> String,
    ) -> Result<T, Interrupted<T>> {
        let mut work = std::pin::pin!(work);
        let error = tokio::select! {
            outcome = tokio::time::timeout(deadline, &mut work) => match outcome {
                Ok(Ok(value)) => return Ok(value),
                Ok(Err(error)) => return Err(Interrupted { error, late: None }),
                Err(_) => RemoteError::new(codes::TIMEOUT, timed_out()),
            },
            () = cancel.cancelled() => RemoteError::new(
                codes::CANCELLED,
                "External-agent operation was cancelled.",
            ),
            () = self.shutdown.cancelled() => RemoteError::new(
                codes::CANCELLED,
                "The external-agent supervisor is shutting down.",
            ),
        };
        host_cancel.cancel();
        let late = tokio::time::timeout(self.ports.cleanup_timeout, &mut work)
            .await
            .ok()
            .and_then(Result::ok);
        Err(Interrupted { error, late })
    }

    /// Starts the consent watcher once; it also owns shutdown when the hub
    /// session ends.
    fn start_watcher(self: &Arc<Self>, session: mango_protocol::session::Session) {
        if self.watcher_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = Arc::clone(self);
        self.tasks.spawn(async move {
            let mut ticks = tokio::time::interval(this.ports.consent_poll);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ticks.tick().await;
            loop {
                tokio::select! {
                    _ = session.closed() => break,
                    () = this.shutdown.cancelled() => break,
                    _ = ticks.tick() => {
                        if this.slots().is_empty() {
                            continue;
                        }
                        if this.consent_read().await.revokes() {
                            this.revoke_consent();
                        }
                    }
                }
            }
            this.shutdown.cancel();
            this.close_all(CloseCause::Shutdown).await;
        });
    }

    /// Closes every session for a withdrawn consent without holding the watcher.
    ///
    /// A close can take as long as the SDK documents (up to 38 s for Codex at the default limits,
    /// cleanup allowance included), and the watcher also owns shutdown when the hub session ends,
    /// so the close runs on its own task, one at a time. Every session is told to stop at once either way; only the watcher's
    /// next poll and its shutdown arm are no longer waiting behind the slowest close.
    fn revoke_consent(self: &Arc<Self>) {
        if self.revoking.swap(true, Ordering::AcqRel) {
            return;
        }
        let this = Arc::clone(self);
        self.tasks.spawn(async move {
            this.close_all(CloseCause::ConsentRevoked).await;
            this.revoking.store(false, Ordering::Release);
        });
    }

    /// One bounded, coalesced watcher read. Only an explicit denial revokes;
    /// a read that does not finish in time is [`ConsentRead::Unknown`], which
    /// keeps every session until the next poll (see [`ConsentRead::revokes`]).
    async fn consent_read(&self) -> ConsentRead {
        let probe = Arc::clone(&self.ports.consent);
        self.consent_reader
            .read(self.ports.consent_read_timeout, move || probe())
            .await
    }

    /// Cancels every opening and closes every live session for `cause`,
    /// awaiting all of it.
    pub(crate) async fn close_all(&self, cause: CloseCause) {
        let (openings, lives): (Vec<_>, Vec<_>) = {
            let slots = self.slots();
            slots
                .values()
                .map(|slot| match slot {
                    Slot::Opening(opening) => {
                        opening.cancel_with(cause);
                        (Some(Arc::clone(opening)), None)
                    }
                    Slot::Live(live) => (None, Some(Arc::clone(live))),
                })
                .unzip()
        };
        let closes = lives
            .iter()
            .flatten()
            .map(|live| self.close_live(live, cause));
        // Each failure is already recorded on its session's own close outcome,
        // which any concurrent `close` of that session receives.
        let _ = futures_util::future::join_all(closes).await;
        for opening in openings.into_iter().flatten() {
            wait_settled(&opening).await;
        }
    }
}

async fn join_opening(opening: &Opening) -> Result<OpenResult, RemoteError> {
    let mut outcome = opening.outcome.subscribe();
    loop {
        if let Some(result) = outcome.borrow_and_update().clone() {
            return result;
        }
        if outcome.changed().await.is_err() {
            return Err(RemoteError::new(
                codes::INTERNAL,
                "The external-agent open ended without an outcome.",
            ));
        }
    }
}

async fn wait_settled(opening: &Opening) {
    let mut settled = opening.settled.subscribe();
    while !*settled.borrow_and_update() {
        if settled.changed().await.is_err() {
            return;
        }
    }
}

/// The refusal for a session that can no longer run a turn, naming why.
///
/// It stays an argument refusal (`kind: "tool_argument"`), which a caller that does not know the
/// extra fact already reads as a lost session. `details.session` adds that nothing was dispatched
/// and says what the next session should do: [`EXTERNAL_AGENT_SESSION_CLOSED`] when the vendor's
/// process ended or the SDK sealed the session, so the conversation is intact and a new session
/// resumes it, and [`EXTERNAL_AGENT_SESSION_NONRESUMABLE`] when the SDK refuses every later turn
/// on the vendor session, so a new session must start a fresh conversation.
///
/// `session_refusal(EXTERNAL_AGENT_SESSION_CLOSED, "External-agent session \"s1\" is not open; expected an open session id.")`
/// answers the call with that message and `details.session == "closed"`.
pub(super) fn session_refusal(state: &'static str, message: impl Into<String>) -> RemoteError {
    tool_argument(message).with_detail(EXTERNAL_AGENT_SESSION_DETAIL, state)
}

/// Refuses a configuration the product never offers for `target`, even where
/// the SDK harness would accept it.
///
/// An ACP profile reports auto-review routing as supported, but the product
/// has no reviewer for Cursor or Antigravity: the descriptor refuses those cells
/// with `cursorNoAutoReview` / `antigravityNoAutoReview`, and a hub that sends
/// one anyway must not reach the vendor with it.
pub(super) fn refuse_unoffered_configuration(
    target: TargetId,
    configuration: &super::wire::Configuration,
) -> Result<(), RemoteError> {
    if matches!(target, TargetId::Cursor | TargetId::Antigravity)
        && configuration.routing == super::wire::ApprovalRouting::AutoReview
    {
        return Err(tool_argument(format!(
            "External-agent target \"{}\" does not offer auto-review routing; expected routing \"user\".",
            target.as_str()
        )));
    }
    Ok(())
}

/// The refusal for a target whose executable the runtime cannot find on this machine.
///
/// Its own `kind`, not `tool_argument`: workspace and configuration refusals share that one, and
/// the hub must tell "install the CLI" from "fix the request" without reading the message. The
/// executable is resolved at every open, so this also answers an agent that discovery found
/// earlier and that has been removed since. `INTERNAL` is the code the refusal always had, so the
/// hub's wait for a lost connection (which keys on `UNAVAILABLE`) does not take it for one. A hub
/// that does not know the kind shows the generic sentence on a first open, as before; its runtime
/// client no longer turns this into a `ToolArgumentError`, so a resubmission that reopens ends the
/// turn as a vendor error rather than as a lost session.
///
/// # Example
///
/// ```ignore
/// let error = not_installed(TargetId::Codex);
/// assert_eq!(error.details.unwrap()["kind"], "external_agent_not_installed");
/// ```
fn not_installed(target: TargetId) -> RemoteError {
    RemoteError::new(
        codes::INTERNAL,
        format!(
            "External-agent executable for {:?} is not installed; expected an installed target.",
            target.as_str()
        ),
    )
    .with_detail("kind", "external_agent_not_installed")
}

/// Refuses to start anything new once an operation has been told to stop.
fn stopped_before_launch(
    cancel: &CancellationToken,
    host_cancel: &CancellationToken,
) -> Result<(), RemoteError> {
    if cancel.is_cancelled() || host_cancel.is_cancelled() {
        return Err(RemoteError::new(
            codes::CANCELLED,
            "External-agent operation was stopped before it launched anything.",
        ));
    }
    Ok(())
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A scratch leaf name that is a pure function of the session id, holds no
/// path syntax, and stays short enough for a vendor command line.
fn scratch_leaf_name(session_id: &str, nonce: u64) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(session_id.as_bytes());
    let hex = hex(&digest[..8]);
    format!("s-{hex}-{nonce:016x}")
}

/// A value no other open in this process, or a recent one, will reuse.
fn open_nonce() -> u64 {
    use std::sync::atomic::AtomicU64;
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut random = [0_u8; 8];
    let _ = getrandom::fill(&mut random);
    u64::from_le_bytes(random) ^ NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Creates `dir` and every missing ancestor as directories only this account
/// can enter: mode `0700` on Unix, an owner-only ACL on Windows. An existing
/// directory is re-restricted, so a loosened mode does not survive a restart.
fn create_private_dir(dir: &Path) -> Result<(), RemoteError> {
    let failed = |what: &str| {
        RemoteError::new(
            codes::INTERNAL,
            format!("Could not {what} the runtime's private external-agent directory {dir:?}."),
        )
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt as _, PermissionsExt as _};
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|_| failed("create"))?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| failed("restrict"))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir).map_err(|_| failed("create"))?;
        if !mangostudio_runtime_core::runtime_home::owner_only::restrict_to_owner(dir) {
            return Err(failed("restrict"));
        }
    }
    Ok(())
}

/// A scratch leaf no live session owns yet; dropping it removes the directory.
///
/// # Example
///
/// ```ignore
/// let leaf = supervisor.session_scratch("s1").await?;
/// let dir = leaf.keep(); // the live session removes it from here on
/// ```
struct ScratchLeaf(Option<PathBuf>);

impl ScratchLeaf {
    fn path(&self) -> &Path {
        self.0
            .as_deref()
            .expect("only `keep` takes the path, and it consumes the leaf")
    }

    /// Hands the directory over to an owner that removes it itself.
    fn keep(mut self) -> PathBuf {
        self.0
            .take()
            .expect("only `keep` takes the path, and it consumes the leaf")
    }
}

impl Drop for ScratchLeaf {
    fn drop(&mut self) {
        if let Some(dir) = &self.0 {
            remove_scratch(dir);
        }
    }
}

fn remove_scratch(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(test)]
#[path = "product_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "adapter/integration_tests.rs"]
mod sdk_tests;

#[cfg(test)]
#[path = "lifecycle_product_tests.rs"]
pub(super) mod lifecycle_product_tests;
