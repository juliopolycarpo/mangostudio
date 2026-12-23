//! Turns on a live session: `turn`, `start-review`, `respond`, `steer` and
//! `cancel`, and the relay that carries each turn's events to the hub.
//!
//! The runtime owns the SDK's `TurnStream` and drains it whether or not a hub
//! is listening: a turn edits a workspace, and a viewer leaving is not a reason
//! to abandon it. What decides that a session is busy is the relay, not the
//! caller reading the stream: a turn whose events are all read releases the
//! session, while a turn whose cancellation has not settled keeps it, exactly
//! as long as the SDK keeps it.
//!
//! # Interactions
//!
//! An approval is answered as a `PermissionResponse`. A question the product
//! can show — one single-choice question — travels as an approval card, the
//! way the TypeScript runtime carried it, but is answered as a
//! `QuestionResponse`: a question never grants authority, so answering it
//! never goes through the permission path. Any other question form is
//! declined back to the vendor by name, and nothing reaches the hub.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use super::failure::{AgentFailure, FailureCause, FailureContext, SessionUsability};
use super::hub_reads_terminal_marker;
use super::port::Dispatch;
use super::port::{
    Attachment as OwnedAttachment, CancelReason, ReviewStream, Steer, TurnEvent, TurnRequest,
    TurnStream,
};
use base64::Engine as _;
use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::{EventInput, Session as HubSession};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::interactions::{self, PendingInteraction};
use super::supervisor::{CloseCause, LiveSession, Supervisor};
use super::wire::{
    AckResult, AgentError, Attachment, CancelParams, Event, EventEnvelope, RespondParams,
    StartReviewParams, StartReviewResult, SteerParams, SteerRejection, SteerResult, TurnParams,
    TurnResult,
};
use mangostudio_runtime_contract::errors::{
    EXTERNAL_AGENT_SESSION_CLOSED, EXTERNAL_AGENT_SESSION_DETAIL,
    EXTERNAL_AGENT_SESSION_NONRESUMABLE,
};
use mangostudio_runtime_core::diagnostics::{DiagnosticSink, StderrDiagnostics, diagnostic_line};
use mangostudio_runtime_core::json_size::serialized_len;
use mangostudio_runtime_core::ports::wall_clock::epoch_millis;
use mangostudio_runtime_core::tool_argument::tool_argument;

/// The topic every turn event travels on.
pub(crate) const EVENT_TOPIC: &str = "external-agent.event";
/// `EXTERNAL_TURN_PAYLOAD_MAX_BYTES`: what the hub will persist for one turn.
const TURN_PAYLOAD_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Held back from the budget so the error that reports its overflow still fits.
const TURN_ERROR_RESERVE_BYTES: usize = 4_096;
/// `MAX_EXTERNAL_NOTICES_PER_TURN`: how many vendor notices the hub keeps for one turn. The relay
/// forwards no more, so a vendor that repeats itself cannot spend the payload budget above on
/// asides and end the turn. `apps/shared/tests/unit/external-notice.test.ts` reads this line.
const NOTICES_PER_TURN: usize = 8;

/// What one accepted `clientMessageId` answered, so a retry is answered
/// rather than run twice. A turn and a review share the id space.
/// One steer's input digest and outcome, for answering its repeats.
struct SteerReceipt {
    input: [u8; 32],
    outcome: watch::Receiver<Option<Result<SteerResult, RemoteError>>>,
}

struct Receipt {
    kind: ReceiptKind,
    fingerprint: [u8; 32],
    outcome: watch::Receiver<Option<Result<Value, RemoteError>>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReceiptKind {
    Turn,
    Review,
}

/// The turn a session is running, or reserving while it starts.
struct ActiveTurn {
    /// The hub's id for it, which is also the SDK turn id.
    client_message_id: String,
    /// Set once the SDK accepted the turn.
    native_turn_id: Option<String>,
}

/// Everything a live session keeps about its turns.
pub(crate) struct TurnState {
    hub: HubSession,
    diagnostics: Arc<dyn DiagnosticSink>,
    sequence: Mutex<u64>,
    /// Set once the hub session refused an event; final for this session.
    unobserved: AtomicBool,
    active: Mutex<Option<ActiveTurn>>,
    receipts: Mutex<HashMap<String, Receipt>>,
    interactions: Mutex<HashMap<String, PendingInteraction>>,
    /// Each steer of the running turn by its id: a repeat with the same input
    /// answers what the first answered; other input under the id is refused.
    steers: Mutex<HashMap<String, SteerReceipt>>,
}

impl TurnState {
    /// No turn yet; events go to `hub`, diagnostics to stderr.
    pub(crate) fn new(hub: HubSession) -> Self {
        Self::with_diagnostics(hub, Arc::new(StderrDiagnostics))
    }

    /// No turn yet; events go to `hub`, diagnostics to `diagnostics`.
    ///
    /// # Example
    /// ```ignore
    /// let turns = TurnState::with_diagnostics(hub, Arc::new(StderrDiagnostics));
    /// ```
    pub(crate) fn with_diagnostics(hub: HubSession, diagnostics: Arc<dyn DiagnosticSink>) -> Self {
        Self {
            hub,
            diagnostics,
            sequence: Mutex::new(0),
            unobserved: AtomicBool::new(false),
            active: Mutex::new(None),
            receipts: Mutex::new(HashMap::new()),
            interactions: Mutex::new(HashMap::new()),
            steers: Mutex::new(HashMap::new()),
        }
    }

    /// Whether a turn is running or starting.
    pub(crate) fn is_busy(&self) -> bool {
        lock(&self.active).is_some()
    }

    fn active_native_turn(&self) -> Option<(String, String)> {
        lock(&self.active).as_ref().and_then(|active| {
            active
                .native_turn_id
                .clone()
                .map(|native| (active.client_message_id.clone(), native))
        })
    }

    /// The envelope's `terminal` marker for `event`: `Some(true)` when it ends the turn and the hub
    /// announced it reads the key, otherwise absent. Only a terminal event reads the hub's hello,
    /// so the delta stream never pays for it.
    fn terminal_marker_for(&self, event: &Event) -> Option<bool> {
        if !event.is_terminal() {
            return None;
        }
        let reads_marker = self
            .hub
            .remote()
            .is_ok_and(|remote| hub_reads_terminal_marker(&remote.capabilities));
        reads_marker.then_some(true)
    }

    /// Publishes one event, until the hub stops taking them, when its
    /// envelope fits in `remaining` bytes. Answers whether it reached a hub.
    ///
    /// The sequence number is taken and the frame sent under one lock, and a
    /// number is spent only on a frame that was sent: the hub's sequencer
    /// reads a reordered or skipped number as a gap and ends the turn.
    fn emit(
        &self,
        session_id: &str,
        native_turn_id: Option<&str>,
        emitted_at_ms: u64,
        event: Event,
        remaining: usize,
    ) -> Emitted {
        if self.unobserved.load(Ordering::Acquire) {
            return Emitted::Unobserved;
        }
        let mut sequence = lock(&self.sequence);
        let envelope = EventEnvelope {
            session_id: session_id.to_owned(),
            native_turn_id: native_turn_id.map(str::to_owned),
            sequence: *sequence + 1,
            emitted_at_ms,
            terminal: self.terminal_marker_for(&event),
            event,
        };
        let Ok(payload) = serde_json::to_value(&envelope) else {
            return Emitted::Invalid;
        };
        let bytes = serialized_len(&payload).unwrap_or(usize::MAX);
        if bytes > remaining {
            return Emitted::OverBudget;
        }
        let input = EventInput {
            topic: EVENT_TOPIC.to_owned(),
            payload,
            stream_id: Some(session_id.to_owned()),
            end: false,
        };
        match mangostudio_runtime_core::event_check::checked_emit(&self.hub, input) {
            Ok(true) => {
                *sequence += 1;
                Emitted::Delivered(bytes)
            }
            Ok(false) => {
                // Written once: every later event of this session is
                // silenced by the same refusal.
                if !self.unobserved.swap(true, Ordering::AcqRel) {
                    let mut detail = json!({ "sessionId": session_id });
                    if let Some(native) = native_turn_id {
                        detail["nativeTurnId"] = json!(native);
                    }
                    detail["sequence"] = json!((*sequence + 1).to_string());
                    self.diagnostics.write_line(&diagnostic_line(
                        "external_agent_events_unobserved",
                        &detail,
                    ));
                }
                Emitted::Unobserved
            }
            Err(_) => Emitted::Invalid,
        }
    }

    /// Publishes the error that is the whole record of how a turn ended,
    /// outside any budget. A hub that no longer listens is told nothing, so
    /// the failure goes to the diagnostics instead of vanishing.
    fn emit_error(&self, session_id: &str, native_turn_id: &str, at: u64, error: AgentError) {
        let message = error.message.clone();
        let emitted = self.emit(
            session_id,
            Some(native_turn_id),
            at,
            Event::Error { error },
            usize::MAX,
        );
        if matches!(emitted, Emitted::Unobserved) {
            self.diagnostics.write_line(&diagnostic_line(
                "external_agent_turn_failed_unobserved",
                &json!({
                    "sessionId": session_id,
                    "nativeTurnId": native_turn_id,
                    "message": message,
                }),
            ));
        }
    }
}

enum Emitted {
    Delivered(usize),
    Unobserved,
    Invalid,
    OverBudget,
}

impl Supervisor {
    /// `external-agent.turn`.
    ///
    /// A repeated `clientMessageId` with the same input answers what the first
    /// answered; with different input it is refused. One turn at a time.
    pub(crate) async fn turn(
        self: &Arc<Self>,
        mut params: TurnParams,
        _cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<TurnResult, RemoteError> {
        // Only a turn is reopened on a new session by the hub, so only its refusal says the
        // session is closed; a respond, steer or cancel against the same session stays a plain
        // argument refusal.
        let live = self.require_live(&params.session_id).map_err(|refusal| {
            refusal.with_detail(EXTERNAL_AGENT_SESSION_DETAIL, EXTERNAL_AGENT_SESSION_CLOSED)
        })?;
        super::supervisor::refuse_unoffered_configuration(live.target, &params.configuration)?;
        // Decoded before the session's one turn slot is taken, so a malformed
        // attachment refuses this call and leaves the session idle.
        let attachments = decoded_attachments(params.attachments.as_deref().unwrap_or_default())?;
        for root in &params.configuration.workspace_roots {
            if !live.authorized_roots.contains(root) {
                return Err(tool_argument(format!(
                    "External-agent workspace root {root:?} was not authorized when session {:?} opened; expected one of its opened roots.",
                    params.session_id
                )));
            }
        }
        let fingerprint = fingerprint(&params);
        let publish = match admit(
            &live,
            &params.client_message_id,
            ReceiptKind::Turn,
            fingerprint,
        )? {
            Admitted::Replay(outcome) => return decode_outcome(outcome).await,
            Admitted::Fresh(publish) => publish,
        };
        let request = turn_request(&mut params, attachments);
        // Not raced against the hub's request cancel: the hub reconciles a
        // lost reply by sending this same id again, and the receipt has to
        // hold what really happened, not that the first caller stopped waiting.
        let result = match live.session.start_turn(request).await {
            Ok(stream) => match bounded_native_turn_id(&stream) {
                Ok(native) => {
                    self.relay(&live, &params.client_message_id, stream);
                    Ok(TurnResult {
                        native_turn_id: native,
                    })
                }
                Err(refusal) => {
                    self.discard(&live, &params.client_message_id, stream);
                    Err(refusal)
                }
            },
            Err(error) => Err(self
                .refused_start(&live, &params.client_message_id, error)
                .await),
        };
        publish.send_replace(Some(result.clone().map(|value| to_value(&value))));
        result
    }

    /// `external-agent.start-review`: a native review on the same session,
    /// under the same one-turn rule and idempotency key as a turn.
    pub(crate) async fn start_review(
        self: &Arc<Self>,
        params: StartReviewParams,
        _cancel: &tokio_util::sync::CancellationToken,
    ) -> Result<StartReviewResult, RemoteError> {
        let live = self.require_live(&params.session_id)?;
        if !live.session.capabilities().native_review {
            return Err(tool_argument(format!(
                "External-agent target {:?} cannot start a native review; expected a target with native review.",
                live.target.as_str()
            )));
        }
        let fingerprint = fingerprint(&params);
        let publish = match admit(
            &live,
            &params.client_message_id,
            ReceiptKind::Review,
            fingerprint,
        )? {
            Admitted::Replay(outcome) => return decode_outcome(outcome).await,
            Admitted::Fresh(publish) => publish,
        };
        // Not raced against the caller's cancel either, for the same reason
        // as a turn: a resend under the same id is answered from the receipt.
        let result = match live
            .session
            .start_review(params.client_message_id.clone())
            .await
        {
            Ok(review) => match admissible_review(&live, &review) {
                Ok(native) => {
                    self.relay(&live, &params.client_message_id, review.turn);
                    Ok(StartReviewResult {
                        native_turn_id: native,
                        review_thread_id: review.review_thread_id,
                    })
                }
                Err(refusal) => {
                    self.discard(&live, &params.client_message_id, review.turn);
                    Err(refusal)
                }
            },
            Err(error) => Err(self
                .refused_start(&live, &params.client_message_id, error)
                .await),
        };
        publish.send_replace(Some(result.clone().map(|value| to_value(&value))));
        result
    }

    /// Releases a reservation whose turn never started, and forgets its
    /// receipt when the SDK proves nothing reached the vendor, so the same id
    /// may be tried again.
    async fn refused_start(
        &self,
        live: &LiveSession,
        client_message_id: &str,
        error: AgentFailure,
    ) -> RemoteError {
        // The session itself refused: it can never run a turn again. The
        // Claude harness answers cancelled once a forced stop made it
        // nonresumable; the Codex harness answers closed once it sealed a
        // session it tore down itself. Relayed as "not submitted",
        // the hub would resend to it forever; closing it and reporting it
        // lost makes the next send open a session that can run the turn.
        // It starts closing while this turn still holds the slot, so a
        // concurrent turn is refused rather than sent to the spent session.
        let spent =
            error.dispatch().is_safe_to_replay() && error.session == SessionUsability::Spent;
        let closed = if spent {
            Some(
                self.close_session(
                    super::wire::CloseParams {
                        session_id: live.session_id.clone(),
                    },
                    CloseCause::Requested,
                )
                .await,
            )
        } else {
            None
        };
        release_turn(live, client_message_id);
        if error.dispatch().is_safe_to_replay() {
            lock(&live.turns.receipts).remove(client_message_id);
        }
        if let Some(closed) = closed {
            let cleanup = closed
                .err()
                .map(|failure| format!(" Closing it also failed: {}", failure.message))
                .unwrap_or_default();
            // The SDK answers `Cancelled` once a forced stop or an unverified resume made a vendor
            // session nonresumable (Claude), and `Closed` once the session or its process is gone
            // (Codex). The first needs a fresh conversation, the second resumes the same one. A
            // `Cancelled` for the host's own shutdown is not that taint: it is the host going away,
            // and the conversation is intact.
            let state = if error.cause == FailureCause::Cancelled && !error.cancelled_by_shutdown {
                EXTERNAL_AGENT_SESSION_NONRESUMABLE
            } else {
                EXTERNAL_AGENT_SESSION_CLOSED
            };
            return super::supervisor::session_refusal(
                state,
                format!(
                    "External-agent session {:?} can no longer run turns ({error}); expected a new session.{cleanup}",
                    live.session_id
                ),
            );
        }
        // Preserve the established bare Busy refusal, but an explicit committed
        // dispatch is a stronger fact than the cause's advice to try again.
        if error.busy_refusal && matches!(error.dispatch, None | Some(Dispatch::NotSubmitted)) {
            return busy(&live.session_id);
        }
        if error.is_deterministic_start_refusal() {
            return error
                .into_remote()
                .with_detail("kind", "external_agent_turn_refused")
                .with_detail("retryable", false);
        }
        error.into_remote()
    }

    /// Drains one turn's stream to the hub, owned by the supervisor's tasks.
    ///
    /// The session's slash-command catalog travels here too, under this
    /// turn's id: the hub listens to a session only while a turn runs, and
    /// drops an event that names no turn once one has begun.
    fn relay(
        self: &Arc<Self>,
        live: &Arc<LiveSession>,
        client_message_id: &str,
        mut stream: TurnStream,
    ) {
        let native = stream.native_turn_id().to_owned();
        {
            let mut active = lock(&live.turns.active);
            if let Some(turn) = active
                .as_mut()
                .filter(|turn| turn.client_message_id == client_message_id)
            {
                turn.native_turn_id = Some(native.clone());
            }
        }
        let this = Arc::clone(self);
        let live = Arc::clone(live);
        let client_message_id = client_message_id.to_owned();
        self.tasks.spawn(async move {
            let mut relay = Relay {
                live: Arc::clone(&live),
                tasks: this.tasks.clone(),
                native: native.clone(),
                spent: 0,
                failed: false,
                shown_commands: None,
                notices: NoticeCap::default(),
            };
            let mut subscription = live.session.subscribe();
            relay.commands(subscription.current());
            let mut facts_open = true;
            let deadline = tokio::time::sleep(this.hard_turn_timeout());
            tokio::pin!(deadline);
            let mut past_deadline = false;
            loop {
                tokio::select! {
                    biased;
                    // First, so a stream that never pauses cannot starve it.
                    () = &mut deadline, if !past_deadline => {
                        past_deadline = true;
                        if !relay.failed {
                            relay.fail(
                                epoch_millis(SystemTime::now()),
                                "adapter-stream",
                                "External-agent turn exceeded its hard timeout.",
                                CancelReason::Timeout,
                            );
                        }
                    }
                    event = stream.recv() => {
                        let Some(event) = event else { break };
                        relay.event(event).await;
                    }
                    changed = subscription.changed(), if facts_open => match changed {
                        Some(snapshot) => relay.commands(snapshot),
                        None => facts_open = false,
                    },
                }
            }
            lock(&live.turns.interactions).clear();
            lock(&live.turns.steers).clear();
            release_turn(&live, &client_message_id);
        });
    }

    /// Stops a turn the hub must never see and drains it unpublished.
    ///
    /// The session's turn slot stays taken until the SDK ends the stream, as
    /// for a relayed turn: a vendor still stopping must not be handed the
    /// next turn. The drain is bounded by the hard turn deadline; past it the
    /// stream is dropped, which asks the SDK for native cleanup.
    fn discard(
        self: &Arc<Self>,
        live: &Arc<LiveSession>,
        client_message_id: &str,
        mut stream: TurnStream,
    ) {
        let deadline = self.hard_turn_timeout();
        let live = Arc::clone(live);
        let client_message_id = client_message_id.to_owned();
        self.tasks.spawn(async move {
            let _ = live.session.cancel(CancelReason::Requested).await;
            let drained = async { while stream.recv().await.is_some() {} };
            let _ = tokio::time::timeout(deadline, drained).await;
            drop(stream);
            release_turn(&live, &client_message_id);
        });
    }

    /// `external-agent.respond`: answers one pending interaction of the
    /// running turn with one of the options it offered.
    pub(crate) async fn respond(&self, params: RespondParams) -> Result<AckResult, RemoteError> {
        let live = self.require_live(&params.session_id)?;
        match live.turns.active_native_turn() {
            Some((_, native)) if native == params.native_turn_id => {}
            _ => {
                return Err(tool_argument(format!(
                    "External-agent turn {:?} is not running on session {:?}; expected the session's running turn.",
                    params.native_turn_id, params.session_id
                )));
            }
        }
        let pending = lock(&live.turns.interactions)
            .get(&params.request_id)
            .cloned();
        let Some(pending) = pending else {
            return Err(tool_argument(format!(
                "External-agent request {:?} is not pending; expected an open approval of the running turn.",
                params.request_id
            )));
        };
        let outcome = live
            .session
            .respond(interactions::answer(&pending, &params.option_id)?)
            .await;
        match outcome {
            Ok(()) => Ok(AckResult::OK),
            Err(error) => Err(error.into_remote()),
        }
    }

    /// `external-agent.steer`: adds input to the running turn. A target or a
    /// turn that cannot take it is answered, not thrown: a stale capability
    /// cache can reach this mid-turn.
    pub(crate) async fn steer(&self, params: SteerParams) -> Result<SteerResult, RemoteError> {
        let live = self.require_live(&params.session_id)?;
        if !live.session.capabilities().steering {
            return Ok(SteerResult::rejected(SteerRejection::NotSupported));
        }
        let Some((turn_id, native)) = live.turns.active_native_turn() else {
            return Ok(SteerResult::rejected(SteerRejection::TurnAlreadyCompleted));
        };
        if native != params.native_turn_id {
            return Ok(SteerResult::rejected(SteerRejection::TurnAlreadyCompleted));
        }
        let input = fingerprint(&params.input);
        let seen = {
            let mut steers = lock(&live.turns.steers);
            match steers.get(&params.client_message_id) {
                Some(receipt) if receipt.input != input => {
                    return Ok(SteerResult::rejected(SteerRejection::IdReused));
                }
                Some(receipt) => Err(receipt.outcome.clone()),
                None => {
                    let (publish, outcome) = watch::channel(None);
                    steers.insert(
                        params.client_message_id.clone(),
                        SteerReceipt { input, outcome },
                    );
                    Ok(publish)
                }
            }
        };
        let publish = match seen {
            Ok(publish) => publish,
            Err(outcome) => return await_steer(&live, &params.client_message_id, outcome).await,
        };
        let steer = Steer {
            turn_id,
            native_turn_id: native,
            input: params.input,
        };
        let result = match live.session.steer(steer).await {
            Ok(outcome) => outcome,
            Err(AgentFailure {
                cause: FailureCause::Unsupported,
                context: FailureContext::Direct,
                ..
            }) => SteerResult::rejected(SteerRejection::NotSupported),
            Err(error) => {
                // A duplicate that arrives before the failure is known, even
                // while a child is being reaped, gets the same failure; after
                // it, the id may be sent again.
                let failure = error.into_remote();
                publish.send_replace(Some(Err(failure.clone())));
                lock(&live.turns.steers).remove(&params.client_message_id);
                return Err(failure);
            }
        };
        publish.send_replace(Some(Ok(result)));
        Ok(result)
    }

    /// `external-agent.cancel`: asks the vendor to stop the running turn. The
    /// SDK bounds the settle itself (`Limits::cancel_settle_timeout`); the
    /// session stays busy until the turn's real terminal arrives.
    pub(crate) async fn cancel(&self, params: CancelParams) -> Result<AckResult, RemoteError> {
        let live = self.require_live(&params.session_id)?;
        // A cancel naming a turn that is no longer running is already
        // satisfied; it must never stop the newer turn that replaced it.
        if let Some(named) = &params.native_turn_id
            && live
                .turns
                .active_native_turn()
                .is_none_or(|(_, running)| &running != named)
        {
            return Ok(AckResult::OK);
        }
        match live.session.cancel(CancelReason::Requested).await {
            Ok(()) => Ok(AckResult::OK),
            Err(error) => Err(error.into_remote()),
        }
    }
}

/// One turn's relay state: what it has spent of the persisted budget,
/// whether it already ended the turn with its own error, and the command
/// catalog it last showed.
struct Relay {
    live: Arc<LiveSession>,
    tasks: tokio_util::task::TaskTracker,
    native: String,
    spent: usize,
    failed: bool,
    shown_commands: Option<Vec<super::wire::Command>>,
    notices: NoticeCap,
}

/// How many of a turn's notices were forwarded, and whether one was dropped.
#[derive(Default)]
struct NoticeCap {
    forwarded: usize,
    dropped: bool,
}

impl NoticeCap {
    /// Whether one more notice may go to the hub. Past the cap it is dropped, and the first drop of
    /// a turn is said once on `diagnostics`, without any of the vendor's text.
    fn admit(&mut self, session_id: &str, diagnostics: &dyn DiagnosticSink) -> bool {
        if self.forwarded < NOTICES_PER_TURN {
            self.forwarded += 1;
            return true;
        }
        if !std::mem::replace(&mut self.dropped, true) {
            diagnostics.write_line(&diagnostic_line(
                "external_agent_notices_dropped",
                &json!({ "sessionId": session_id, "kept": NOTICES_PER_TURN }),
            ));
        }
        false
    }
}

impl Relay {
    fn remaining(&self) -> usize {
        (TURN_PAYLOAD_MAX_BYTES - TURN_ERROR_RESERVE_BYTES).saturating_sub(self.spent)
    }

    /// Shows the catalog when it differs from what this turn last showed.
    fn commands(&mut self, commands: Vec<super::wire::Command>) {
        if self.failed || self.shown_commands.as_ref() == Some(&commands) {
            return;
        }
        let at = epoch_millis(SystemTime::now());
        self.shown_commands = Some(commands.clone());
        self.publish(at, Event::CommandsAvailable { commands });
    }

    async fn event(&mut self, event: TurnEvent) {
        // The SDK ends a silent turn, or one whose approval lapsed, as a
        // timeout cancellation. A bare `cancelled` reads to the hub as the
        // agent stopping on its own, so the turn ends with the runtime's own
        // error, as the TypeScript supervisor's idle deadline did, and the
        // `completed` behind it is dropped. Every other reason stays a cancel.
        if event.idle_timeout {
            if !self.failed {
                self.failed = true;
                let at = event
                    .at_ms
                    .unwrap_or_else(|| epoch_millis(SystemTime::now()));
                self.error(
                    at,
                    "adapter-stream",
                    "External-agent turn exceeded its idle timeout.",
                );
            }
            return;
        }
        let live = Arc::clone(&self.live);
        let mapped = event.mapped;
        if let Some(pending) = mapped.opened {
            lock(&live.turns.interactions).insert(pending.request_id().to_owned(), pending);
        }
        // A round that was declined without a card resolves in the SDK too;
        // the hub never saw it opened, so it hears nothing.
        let never_shown = mapped
            .closed
            .as_ref()
            .is_some_and(|request_id| lock(&live.turns.interactions).remove(request_id).is_none());
        let at = event
            .at_ms
            .unwrap_or_else(|| epoch_millis(SystemTime::now()));
        if let Some((response, reason)) = mapped.unrenderable {
            // A form the product cannot show is declined by name, so the
            // vendor is not left waiting on nobody. A required question cannot
            // be declined; that turn fails explicitly rather than hanging
            // until the question expires.
            if live.session.respond(response).await.is_err() && !self.failed {
                self.fail(
                    at,
                    "unsupported-question",
                    &format!(
                        "The agent asked a question MangoStudio cannot show ({reason}), and it could not be declined."
                    ),
                    CancelReason::Requested,
                );
                return;
            }
        }
        let wire = match mapped.wire {
            Some(Event::ApprovalResolved { .. }) if never_shown => return,
            Some(wire) => wire,
            None => return,
        };
        if self.failed {
            return;
        }
        if matches!(wire, Event::Notice { .. })
            && !self
                .notices
                .admit(&self.live.session_id, self.live.turns.diagnostics.as_ref())
        {
            return;
        }
        self.publish(at, wire);
    }

    /// Sends one event within the budget; past it, or for an envelope the
    /// schema refuses, ends the turn with this relay's own error instead.
    fn publish(&mut self, at: u64, wire: Event) {
        match self.live.turns.emit(
            &self.live.session_id,
            Some(&self.native),
            at,
            wire,
            self.remaining(),
        ) {
            Emitted::Delivered(bytes) => self.spent = self.spent.saturating_add(bytes),
            Emitted::Unobserved => {}
            Emitted::OverBudget => {
                self.overflow("External-agent turn exceeded its persisted payload limit.")
            }
            Emitted::Invalid => {
                self.overflow("External-agent adapter produced an invalid event envelope.")
            }
        }
    }

    fn overflow(&mut self, message: &str) {
        self.failed = true;
        self.error(epoch_millis(SystemTime::now()), "adapter-stream", message);
        let stopping = Arc::clone(&self.live);
        self.tasks.spawn(async move {
            let _ = stopping.session.cancel(CancelReason::Timeout).await;
        });
    }

    fn fail(&mut self, at: u64, code: &str, message: &str, reason: CancelReason) {
        self.failed = true;
        self.error(at, code, message);
        let stopping = Arc::clone(&self.live);
        self.tasks.spawn(async move {
            let _ = stopping.session.cancel(reason).await;
        });
    }

    /// The error that is the whole record of how this turn ended. The budget
    /// reserve exists so it always fits.
    fn error(&self, at: u64, code: &str, message: &str) {
        self.live.turns.emit_error(
            &self.live.session_id,
            &self.native,
            at,
            AgentError {
                code: code.to_owned(),
                message: message.to_owned(),
                request_id: None,
                retryable: Some(false),
                vendor_code: None,
                truncated: None,
            },
        );
    }
}

/// Frees the session's turn slot, if `client_message_id` still holds it.
fn release_turn(live: &LiveSession, client_message_id: &str) {
    let mut active = lock(&live.turns.active);
    if active
        .as_ref()
        .is_some_and(|turn| turn.client_message_id == client_message_id)
    {
        *active = None;
    }
}

/// The vendor's handle for a started turn, when it is a usable opaque id
/// exactly as sent: the hub echoes it back on `respond`, `steer` and
/// `cancel`, so a handle the wire bound would cut names a different turn.
///
/// The refusal carries the stream's dispatch: the vendor may already be
/// running the turn, so the hub must not read it as safe to resend.
///
/// # Example
///
/// ```ignore
/// let native = bounded_native_turn_id(&stream)?;
/// ```
fn bounded_native_turn_id(stream: &TurnStream) -> Result<String, RemoteError> {
    stream.native_id.clone()
}

/// A started review's handle, when the review also runs on the vendor thread
/// this session is subscribed to. A review the vendor detached onto another
/// thread would stream nothing this session hears and stall until the SDK's
/// idle bound, so it is refused instead. Like a refused handle, the refusal
/// carries the stream's dispatch: the vendor may already be running it.
fn admissible_review(live: &LiveSession, review: &ReviewStream) -> Result<String, RemoteError> {
    if review.review_thread_id != live.session.native_session_id() {
        return Err(tool_argument(format!(
            "External-agent review on session {:?} ran on another vendor thread than the session's; expected a review on the session's own thread.",
            live.session_id
        ))
        .with_detail("dispatch", review.turn.dispatch.name()));
    }
    bounded_native_turn_id(&review.turn)
}

/// A turn refused because the session is still running one, typically a
/// cancelled turn the vendor has not finished settling. Nothing reached the
/// vendor, and the refusal is transient, so the hub retries it rather than
/// reading it as a lost session.
fn busy(session_id: &str) -> RemoteError {
    busy_not_submitted(format!(
        "External-agent session {session_id:?} already has an active turn; expected an idle session."
    ))
}

fn busy_not_submitted(message: String) -> RemoteError {
    RemoteError::new(codes::INTERNAL, message)
        .with_detail("kind", "external_agent_busy")
        .with_detail("retryable", true)
        .with_detail("dispatch", "not-submitted")
}

enum Admitted {
    Replay(watch::Receiver<Option<Result<Value, RemoteError>>>),
    Fresh(watch::Sender<Option<Result<Value, RemoteError>>>),
}

/// Answers a repeated id from its receipt, or reserves the session's one turn
/// slot and records a new receipt, all before any await.
fn admit(
    live: &LiveSession,
    client_message_id: &str,
    kind: ReceiptKind,
    fingerprint: [u8; 32],
) -> Result<Admitted, RemoteError> {
    let mut receipts = lock(&live.turns.receipts);
    if let Some(receipt) = receipts.get(client_message_id) {
        if receipt.kind != kind || receipt.fingerprint != fingerprint {
            return Err(tool_argument(format!(
                "clientMessageId {client_message_id:?} was reused with different turn input; expected the input it was first sent with."
            )));
        }
        return Ok(Admitted::Replay(receipt.outcome.clone()));
    }
    let mut active = lock(&live.turns.active);
    if active.is_some() {
        return Err(busy(&live.session_id));
    }
    *active = Some(ActiveTurn {
        client_message_id: client_message_id.to_owned(),
        native_turn_id: None,
    });
    let (publish, outcome) = watch::channel(None);
    receipts.insert(
        client_message_id.to_owned(),
        Receipt {
            kind,
            fingerprint,
            outcome,
        },
    );
    Ok(Admitted::Fresh(publish))
}

/// Answers a duplicate steer with its first attempt's outcome. A first attempt
/// that ended without recording one (its request was dropped) is forgotten, so
/// the same id can be sent again, and this duplicate is told to retry.
async fn await_steer(
    live: &LiveSession,
    client_message_id: &str,
    mut outcome: watch::Receiver<Option<Result<SteerResult, RemoteError>>>,
) -> Result<SteerResult, RemoteError> {
    if let Ok(recorded) = outcome.wait_for(Option::is_some).await {
        return recorded
            .clone()
            .expect("wait_for returned a recorded steer");
    }
    let mut steers = lock(&live.turns.steers);
    if steers
        .get(client_message_id)
        .is_some_and(|receipt| receipt.outcome.same_channel(&outcome))
    {
        steers.remove(client_message_id);
    }
    Err(RemoteError::new(
        codes::UNAVAILABLE,
        format!(
            "The first steer under clientMessageId \"{client_message_id}\" ended without an outcome; send it again."
        ),
    ))
}

async fn decode_outcome<T: serde::de::DeserializeOwned>(
    mut outcome: watch::Receiver<Option<Result<Value, RemoteError>>>,
) -> Result<T, RemoteError> {
    let recorded = outcome
        .wait_for(Option::is_some)
        .await
        .map_err(|_| {
            RemoteError::new(
                codes::INTERNAL,
                "The external-agent turn ended without an outcome.",
            )
        })?
        .clone()
        .expect("wait_for returned a recorded outcome");
    let value = recorded?;
    serde_json::from_value(value).map_err(|error| {
        RemoteError::new(
            codes::INTERNAL,
            format!("A recorded external-agent result could not be read: {error}"),
        )
    })
}

fn to_value(value: &impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// Identifies one request's complete serialized input, with the original empty-byte fallback.
fn fingerprint(params: &impl serde::Serialize) -> [u8; 32] {
    let bytes = serde_json::to_vec(params).unwrap_or_default();
    Sha256::digest(&bytes).into()
}

/// Prepares admitted input while keeping the configuration borrowed for the start call.
///
/// # Example
/// ```ignore
/// let request = turn_request(&mut params, decoded_attachments);
/// session.start_turn(request).await?;
/// ```
fn turn_request(params: &mut TurnParams, attachments: Vec<OwnedAttachment>) -> TurnRequest<'_> {
    // The receipt already identifies the complete encoded request. Only the
    // decoded owned bytes are needed while the SDK starts or retains the turn.
    params.attachments = None;
    TurnRequest {
        turn_id: params.client_message_id.clone(),
        input: std::mem::take(&mut params.input),
        attachments,
        configuration: &params.configuration,
    }
}

fn decoded_attachments(attachments: &[Attachment]) -> Result<Vec<OwnedAttachment>, RemoteError> {
    attachments
        .iter()
        .map(|attachment| {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&attachment.bytes_base64)
                .map_err(|_| {
                    tool_argument(format!(
                        "Attachment {:?} is not valid base64; expected the bytes the hub encoded.",
                        attachment.id
                    ))
                })?;
            Ok(OwnedAttachment {
                id: attachment.id.clone(),
                name: attachment.original_name.clone(),
                mime_type: attachment.mime_type.clone(),
                kind: attachment.kind,
                bytes,
            })
        })
        .collect()
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

#[cfg(test)]
#[path = "turns_bench.rs"]
mod benchmarks;

#[cfg(test)]
#[path = "turns_performance_tests.rs"]
mod performance_tests;

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use mango_protocol::frame::PeerInfo;
    use mango_protocol::port::port_pair;
    use mango_protocol::session::{Session as HubSession, SessionOptions};

    use std::sync::Mutex;

    use super::{DiagnosticSink, Emitted, NOTICES_PER_TURN, NoticeCap, TurnState};
    use crate::external_agents::wire::{ActivityKind, AgentError, ApprovalRequest, Event};

    /// Named fake: records every diagnostic line instead of writing it.
    #[derive(Default)]
    struct RecordingDiagnostics(Mutex<Vec<String>>);

    impl DiagnosticSink for RecordingDiagnostics {
        fn write_line(&self, line: &str) {
            self.0.lock().unwrap().push(line.to_owned());
        }
    }

    /// A session whose handshake never completes, so the hub never carries
    /// an event: what a session looks like once its hub stopped listening.
    fn unheard(diagnostics: &Arc<RecordingDiagnostics>) -> TurnState {
        let (port, _peer) = port_pair();
        let info = PeerInfo {
            name: "turn-state-test".into(),
            version: "0.1.0".into(),
            role: "runtime".into(),
        };
        let (session, _driver) = HubSession::open(port, SessionOptions::new(info));
        TurnState::with_diagnostics(session, Arc::clone(diagnostics) as Arc<dyn DiagnosticSink>)
    }

    async fn pair() -> (HubSession, HubSession) {
        pair_with_hub_capabilities(serde_json::Map::new()).await
    }

    /// A runtime session and a hub session whose hello announces `hub_capabilities`.
    async fn pair_with_hub_capabilities(
        hub_capabilities: serde_json::Map<String, serde_json::Value>,
    ) -> (HubSession, HubSession) {
        let (port, peer) = port_pair();
        let info = |role: &str| PeerInfo {
            name: "turn-state-test".into(),
            version: "0.1.0".into(),
            role: role.into(),
        };
        let (runtime, _) = HubSession::spawn(port, SessionOptions::new(info("runtime")));
        let (hub, _) = HubSession::spawn(
            peer,
            SessionOptions::new(info("hub")).with_capabilities(hub_capabilities),
        );
        let (a, b) = tokio::join!(runtime.ready(), hub.ready());
        a.expect("runtime handshake");
        b.expect("hub handshake");
        (runtime, hub)
    }

    fn text(n: usize) -> Event {
        Event::TextDelta {
            text: format!("chunk {n}"),
        }
    }

    fn error_event() -> Event {
        Event::Error {
            error: AgentError {
                code: "vendor".into(),
                message: "the vendor failed".into(),
                request_id: None,
                retryable: Some(false),
                vendor_code: None,
                truncated: None,
            },
        }
    }

    /// Emits `events` in order and returns each published payload.
    async fn published(
        hub_capabilities: serde_json::Map<String, serde_json::Value>,
        events: Vec<Event>,
    ) -> Vec<serde_json::Value> {
        let (runtime, hub) = pair_with_hub_capabilities(hub_capabilities).await;
        let mut stream = hub.events();
        let state = TurnState::new(runtime);
        let count = events.len();
        for event in events {
            let emitted = state.emit("s", Some("t"), 0, event, usize::MAX);
            assert!(
                matches!(emitted, Emitted::Delivered(_)),
                "expected every frame delivered"
            );
        }
        let mut payloads = Vec::new();
        while payloads.len() < count {
            payloads.push(
                stream
                    .recv()
                    .await
                    .expect("expected a published frame")
                    .payload,
            );
        }
        payloads
    }

    fn announcing_terminal_marker() -> serde_json::Map<String, serde_json::Value> {
        let serde_json::Value::Object(map) =
            serde_json::json!({ "externalAgentTerminalMarker": true })
        else {
            unreachable!("a json! object literal is an object")
        };
        map
    }

    #[test]
    fn exactly_the_ending_event_kinds_are_terminal() {
        assert!(
            Event::Completed.is_terminal(),
            "expected completed terminal"
        );
        assert!(
            Event::Cancelled.is_terminal(),
            "expected cancelled terminal"
        );
        assert!(error_event().is_terminal(), "expected error terminal");
        for event in [
            text(1),
            Event::ReasoningStarted,
            Event::ReasoningEnded,
            Event::ReasoningDelta { text: "r".into() },
        ] {
            assert!(
                !event.is_terminal(),
                "expected a progress event to be non-terminal | received {event:?}"
            );
        }
    }

    #[tokio::test]
    async fn every_ending_event_is_marked_for_a_hub_that_reads_the_marker() {
        let payloads = published(
            announcing_terminal_marker(),
            vec![text(1), Event::Completed, Event::Cancelled, error_event()],
        )
        .await;
        let marked: Vec<_> = payloads
            .iter()
            .map(|payload| payload.get("terminal").cloned())
            .collect();
        assert_eq!(
            marked,
            [
                None,
                Some(serde_json::json!(true)),
                Some(serde_json::json!(true)),
                Some(serde_json::json!(true)),
            ],
            "expected terminal: true on completed, cancelled and error only | received {payloads:?}"
        );
    }

    /// An older hub never announces the capability, and its closed envelope schema would drop an
    /// event carrying the key, so the runtime must leave the key off.
    #[tokio::test]
    async fn no_event_is_marked_for_a_hub_that_never_announced_the_marker() {
        let payloads = published(
            serde_json::Map::new(),
            vec![text(1), Event::Completed, error_event()],
        )
        .await;
        for payload in &payloads {
            assert!(
                payload.get("terminal").is_none(),
                "expected no terminal key for a hub without the capability | received {payload}"
            );
        }
    }

    #[test]
    fn only_an_explicit_true_announcement_counts_as_reading_the_marker() {
        let announced = |value: serde_json::Value| {
            let mut map = serde_json::Map::new();
            map.insert("externalAgentTerminalMarker".into(), value);
            crate::external_agents::hub_reads_terminal_marker(&map)
        };
        assert!(announced(serde_json::json!(true)), "expected true to count");
        for value in [
            serde_json::json!(false),
            serde_json::json!("true"),
            serde_json::json!(1),
            serde_json::Value::Null,
        ] {
            assert!(
                !announced(value.clone()),
                "expected {value} not to count as announcing the marker"
            );
        }
        assert!(
            !crate::external_agents::hub_reads_terminal_marker(&serde_json::Map::new()),
            "expected an absent key not to count"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_emitters_never_reorder_or_skip_a_sequence() {
        let (runtime, hub) = pair().await;
        let mut events = hub.events();
        let state = Arc::new(TurnState::new(runtime));
        let mut senders = Vec::new();
        for sender in 0..4 {
            let state = Arc::clone(&state);
            senders.push(tokio::spawn(async move {
                for n in 0..50 {
                    let emitted = state.emit("s", Some("t"), 0, text(sender * 100 + n), usize::MAX);
                    assert!(
                        matches!(emitted, Emitted::Delivered(_)),
                        "expected every frame delivered"
                    );
                    tokio::task::yield_now().await;
                }
            }));
        }
        for sender in senders {
            sender.await.unwrap();
        }
        let mut received = Vec::new();
        while received.len() < 200 {
            let event = events.recv().await.expect("expected 200 frames");
            received.push(event.payload["sequence"].as_u64().unwrap());
        }
        assert_eq!(
            received,
            (1..=200).collect::<Vec<_>>(),
            "expected sequences in arrival order, gap-free"
        );
    }

    #[tokio::test]
    async fn a_refused_frame_spends_no_sequence() {
        let (runtime, hub) = pair().await;
        let mut events = hub.events();
        let state = TurnState::new(runtime);
        // No options: the schema requires at least one, so the frame is refused.
        let invalid = Event::ApprovalRequested {
            request: ApprovalRequest {
                request_id: "r".into(),
                kind: ActivityKind::Other,
                title: "t".into(),
                detail: None,
                options: Vec::new(),
                expires_at_ms: 0,
                truncated: None,
            },
        };
        assert!(matches!(
            state.emit("s", Some("t"), 0, invalid, usize::MAX),
            Emitted::Invalid
        ));
        assert!(matches!(
            state.emit("s", Some("t"), 0, text(1), 8),
            Emitted::OverBudget
        ));
        assert!(matches!(
            state.emit("s", Some("t"), 0, text(2), usize::MAX),
            Emitted::Delivered(_)
        ));
        let event = events.recv().await.expect("expected the delivered frame");
        assert_eq!(
            event.payload["sequence"],
            serde_json::json!(1),
            "expected refused and over-budget frames to spend no sequence number"
        );
    }

    #[tokio::test]
    async fn a_hub_that_stops_listening_is_diagnosed_once() {
        let diagnostics = Arc::new(RecordingDiagnostics::default());
        let state = unheard(&diagnostics);
        for n in 0..3 {
            let emitted = state.emit("s", Some("t"), 0, text(n), usize::MAX);
            assert!(
                matches!(emitted, Emitted::Unobserved),
                "expected an unheard event to be unobserved"
            );
        }
        assert_eq!(
            *diagnostics.0.lock().unwrap(),
            [
                r#"mangostudio-runtime: external_agent_events_unobserved {"sessionId":"s","nativeTurnId":"t","sequence":"1"}"#
            ],
            "expected exactly one diagnostic for the first refused event"
        );
    }

    #[test]
    fn dropped_notices_are_diagnosed_once() {
        let diagnostics = RecordingDiagnostics::default();
        let mut cap = NoticeCap::default();
        let admitted = (0..NOTICES_PER_TURN + 3)
            .filter(|_| cap.admit("s", &diagnostics))
            .count();
        assert_eq!(admitted, NOTICES_PER_TURN);
        assert_eq!(
            *diagnostics.0.lock().unwrap(),
            [r#"mangostudio-runtime: external_agent_notices_dropped {"sessionId":"s","kept":8}"#],
            "expected exactly one diagnostic for the three dropped notices"
        );
    }

    #[tokio::test]
    async fn a_turn_failure_nobody_hears_is_diagnosed_with_its_message() {
        let diagnostics = Arc::new(RecordingDiagnostics::default());
        let state = unheard(&diagnostics);
        let error = AgentError {
            code: "adapter-stream".into(),
            message: "External-agent turn exceeded its persisted payload limit.".into(),
            request_id: None,
            retryable: Some(false),
            vendor_code: None,
            truncated: None,
        };
        state.emit_error("s", "t", 0, error);
        let written = diagnostics.0.lock().unwrap();
        assert_eq!(
            written.last().map(String::as_str),
            Some(
                r#"mangostudio-runtime: external_agent_turn_failed_unobserved {"sessionId":"s","nativeTurnId":"t","message":"External-agent turn exceeded its persisted payload limit."}"#
            ),
            "expected the unheard turn failure diagnosed | received: {written:?}"
        );
    }
}
