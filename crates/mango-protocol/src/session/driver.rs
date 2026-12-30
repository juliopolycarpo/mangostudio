//! `SessionDriver::run` — the `select!` loop that drives one session.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::close::close_codes;
use crate::codec::ndjson::DEFAULT_MAX_FRAME_BYTES;
use crate::error::{RemoteError, codes};
use crate::frame::{Cancel, Frame, Hello, Limits};
use crate::port::{Inbound, PortClosure, PortRx, PortTx, SendOutcome};
use crate::session::DEFAULT_MAX_IN_FLIGHT;
use crate::transports::CLOSE_FLUSH_GRACE;
use crate::version::{Negotiation, negotiate};

use super::command::Command;
use super::dispatch::{self, RequestTracking};
use super::handle::{RemotePeer, SessionState};
use super::shared::{Shared, lock};
use super::teardown::{self, DriverGone, SessionClosure, Teardown};

/// One outbound item handed to the [`Writer`] task.
enum Outbound {
    /// A frame to send over the port.
    Frame(Frame),
    /// Finish whatever is queued, then stop and hand the port back.
    Shutdown,
}

/// Owns a port's send half on a dedicated task, so a slow or blocking send
/// never stalls the driver's own `select!` loop.
pub(super) struct Writer<Tx> {
    sender: mpsc::UnboundedSender<Outbound>,
    task: JoinHandle<Tx>,
    /// Makes the task give up on the frame it is sending and hand the port
    /// back. Cancelled by [`Writer::shut_down`] only: a `Writer` that is merely
    /// dropped still flushes what it queued.
    abandon: CancellationToken,
}

/// Resolves with the first send outcome that was not [`SendOutcome::Sent`],
/// or with `Err` if the writer task itself went away.
pub(super) type SendFailure = oneshot::Receiver<SendOutcome>;

impl<Tx: PortTx> Writer<Tx> {
    /// Spawns the writer task, which owns `tx` until [`Writer::shut_down`],
    /// and hands back the channel on which it reports a frame that never
    /// reached the peer.
    pub(super) fn spawn(mut tx: Tx) -> (Self, SendFailure) {
        let (sender, mut receiver) = mpsc::unbounded_channel::<Outbound>();
        let (report, failure) = oneshot::channel();
        let abandon = CancellationToken::new();
        let abandoned = abandon.clone();
        let task = tokio::spawn(async move {
            // Only the first failure is reported: once one frame is lost the
            // driver tears the session down, and every later refusal on the
            // same dying transport says nothing new.
            let mut report = Some(report);
            while let Some(message) = receiver.recv().await {
                match message {
                    Outbound::Frame(frame) => {
                        let outcome = tokio::select! {
                            biased;
                            () = abandoned.cancelled() => break,
                            outcome = tx.send(frame) => outcome,
                        };
                        if !matches!(outcome, SendOutcome::Sent)
                            && let Some(report) = report.take()
                        {
                            let _ = report.send(outcome);
                        }
                    }
                    Outbound::Shutdown => break,
                }
            }
            tx
        });
        let writer = Self {
            sender,
            task,
            abandon,
        };
        (writer, failure)
    }

    /// Queues a frame; never blocks the caller.
    pub(super) fn enqueue(&self, frame: Frame) {
        let _ = self.sender.send(Outbound::Frame(frame));
    }

    /// Flushes whatever is queued, then returns the port's send half, or
    /// `None` if the writer task itself panicked (never expected: its body
    /// has no fallible operation besides an already-ignored send).
    ///
    /// The flush is bounded by [`CLOSE_FLUSH_GRACE`]: a byte pipe whose peer
    /// stopped reading holds a send for ever, and only closing the port, which
    /// needs the half this returns, would evict it. The task is told to give
    /// up rather than aborted, because an abort would drop that half unclosed.
    pub(super) async fn shut_down(mut self) -> Option<Tx> {
        let _ = self.sender.send(Outbound::Shutdown);
        drop(self.sender);
        if let Ok(flushed) = tokio::time::timeout(CLOSE_FLUSH_GRACE, &mut self.task).await {
            return flushed.ok();
        }
        self.abandon.cancel();
        self.task.await.ok()
    }
}

/// An outbound request this session is waiting on a `res`/`err` for.
pub(super) struct PendingRequest {
    pub(super) method: String,
    pub(super) reply: oneshot::Sender<Result<Value, RemoteError>>,
}

/// Drives one session: owns the port, the command inbox, the outbound
/// requests awaiting an answer, and the inbound requests it is answering.
///
/// Built by [`super::Session::open`]; nothing progresses until this future is
/// polled, typically via [`super::Session::spawn`] or `tokio::spawn(driver.run())`.
pub struct SessionDriver<Tx, Rx> {
    /// First, so it runs before the other fields drop: a request failed by
    /// `pending` going away then finds the closure already published.
    pub(super) _gone: DriverGone,
    pub(super) shared: Arc<Shared>,
    pub(super) tx: Tx,
    pub(super) rx: Rx,
    pub(super) commands: mpsc::UnboundedReceiver<Command>,
    pub(super) handshake_timeout: Duration,
    pub(super) pending: HashMap<String, PendingRequest>,
    pub(super) tracking: RequestTracking,
    /// `None` disables liveness (TS's `livenessIntervalMs: false`).
    pub(super) liveness_interval: Option<Duration>,
    /// Lazily built the moment the handshake completes, so the first tick is
    /// one full interval after becoming ready, never after construction.
    pub(super) liveness: Option<tokio::time::Interval>,
    /// Set on every ping this side sends, cleared on every pong it receives;
    /// still set when the next tick fires means the peer missed a round trip.
    pub(super) awaiting_pong: bool,
}

impl<Tx: PortTx, Rx: PortRx> SessionDriver<Tx, Rx> {
    /// Sends `hello`, negotiates the handshake, then answers frames and
    /// commands until something ends the session; tears it down and returns
    /// why.
    pub async fn run(mut self) -> SessionClosure {
        // One deadline for the whole handshake, armed before the hello goes
        // out: a peer that never reads can hold that send for ever.
        let handshake_deadline = tokio::time::sleep(self.handshake_timeout);
        tokio::pin!(handshake_deadline);

        let hello = Frame::Hello(self.build_hello());
        // The hello takes the same preflight as every other outbound frame:
        // `PortTx::send` promises its implementors a frame that is already
        // valid and within the ceiling, and a port that trusts that promise —
        // a clone-mode `MemoryPort`, say — would otherwise put an invalid
        // `PeerInfo`, or an oversized capability object, straight on the wire.
        let mut held = Vec::new();
        let failure = match self.shared.assert_fits(&hello, "The hello") {
            Err(error) => Some(on_refused_hello(&self.shared, error)),
            Ok(()) => {
                let send = self.tx.send(hello);
                tokio::pin!(send);
                tokio::select! {
                    biased;
                    // The transport can also go away between construction and
                    // the first send: a peer that refuses the credential
                    // closes the socket the moment it opens.
                    outcome = &mut send => {
                        refused_hello(outcome).map(|error| on_refused_hello(&self.shared, error))
                    }
                    () = &mut handshake_deadline => Some(on_handshake_timeout(
                        &self.shared,
                        self.handshake_timeout,
                        "accept this side's hello",
                    )),
                    reason = close_requested(&mut self.commands, &mut held) => {
                        // The hello gets the grace every other queued frame
                        // gets on a close, and is dropped after it.
                        let _ = tokio::time::timeout(CLOSE_FLUSH_GRACE, &mut send).await;
                        Some(reason)
                    }
                }
            }
        };
        let (writer, mut send_failed) = Writer::spawn(self.tx);
        if let Some(reason) = failure {
            return teardown::teardown(self.shared, self.pending, self.tracking, reason, writer)
                .await;
        }
        for command in held {
            // Never a teardown: `close_requested` holds back everything else.
            let _ = on_command(command, &mut self.pending, &writer);
        }

        // self.tx has been moved into the writer, so the rest of this loop
        // only ever borrows individual fields (self.shared, self.rx, ...)
        // rather than `self` as a whole.
        let reason = loop {
            let state = lock(&self.shared.inner).state;
            if self.liveness.is_none()
                && state == SessionState::Ready
                && let Some(period) = self.liveness_interval
            {
                let mut interval =
                    tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                // Coalesce a run of missed ticks (the driver task stalled past
                // a full period) into one, rather than firing back-to-back: a
                // burst would arm `awaiting_pong` on the first tick and see it
                // still armed on the second, closing on a healthy peer that
                // simply never had a chance to answer. JS `setInterval`
                // coalesces the same way, so TS has no such case to guard.
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                self.liveness = Some(interval);
            }
            // `biased` polls these in source order and stops at the first
            // ready branch, so the control plane comes first and inbound last.
            // The peer sets the inbound rate and a port may be unbounded, so
            // an inbound-first order lets a frame flood hold off everything
            // below it: `close()` would not land, a settled handler could not
            // send its `res` until the flood eased, and the handshake deadline
            // would never fire. Everything above inbound is either a timer or
            // bounded by work this side already accepted. The TypeScript SDK
            // has no equivalent coupling — its timers run off the event loop,
            // independent of `onFrame`.
            tokio::select! {
                biased;
                outcome = &mut send_failed => break on_send_failure(outcome),
                () = &mut handshake_deadline, if state == SessionState::Handshaking => {
                    break on_handshake_timeout(&self.shared, self.handshake_timeout, "send hello");
                }
                () = liveness_tick(self.liveness.as_mut()) => {
                    if let Some(reason) = on_liveness_tick(&mut self.awaiting_pong, &writer) {
                        break reason;
                    }
                }
                Some(settled) = self.tracking.tasks.join_next_with_id(), if !self.tracking.tasks.is_empty() => {
                    // §6.2: what the handler emitted before it returned goes
                    // out ahead of its response. Its sends happened before the
                    // task settled, so they are already in `commands`; this
                    // branch sits above that one, so without the drain a `res`
                    // would overtake events queued in the same wake.
                    let queued = drain_queued(&mut self.commands, |command| {
                        on_command(command, &mut self.pending, &writer)
                    });
                    // The answer is already computed, so it goes out even when
                    // the drain stopped at a close: teardown flushes the
                    // writer before it closes the port.
                    dispatch::on_handler_settled(
                        &self.shared,
                        &mut self.tracking,
                        &writer,
                        settled,
                    );
                    if let Some(reason) = queued {
                        break reason;
                    }
                }
                Some(command) = self.commands.recv() => {
                    if let Some(reason) = on_command(command, &mut self.pending, &writer) {
                        break reason;
                    }
                }
                inbound = self.rx.recv() => match inbound {
                    Some(Inbound::Frame(frame)) => {
                        if let Some(reason) = on_frame(
                            &self.shared,
                            &mut self.tracking,
                            &mut self.pending,
                            &mut self.awaiting_pong,
                            &writer,
                            frame,
                        ) {
                            break reason;
                        }
                    }
                    Some(Inbound::Closed(closure)) => break Teardown::Port(closure),
                    None => break Teardown::Port(PortClosure::Closed { code: None, reason: None }),
                },
            }
        };

        teardown::teardown(self.shared, self.pending, self.tracking, reason, writer).await
    }

    fn build_hello(&self) -> Hello {
        Hello {
            protocol: self.shared.local_protocol,
            peer: self.shared.local_peer.clone(),
            capabilities: self.shared.local_capabilities.clone(),
            // Announced whole, never gated on the effective minor: nobody
            // knows it yet, and §4 has a 1.0 peer ignore what it cannot read.
            limits: Some(Limits {
                max_frame_bytes: (self.shared.local_max_frame_bytes < DEFAULT_MAX_FRAME_BYTES)
                    .then(|| self.shared.local_max_frame_bytes as u64),
                max_in_flight: (self.shared.max_in_flight != DEFAULT_MAX_IN_FLIGHT)
                    .then(|| self.shared.max_in_flight as u64),
            })
            .filter(|limits| limits != &Limits::default()),
        }
    }
}

/// The writer reported a frame that never reached the peer, so this session
/// can no longer keep its side of the protocol: a lost `res`/`err` breaks the
/// response guarantee the peer is waiting on, and a lost `req` would sit in
/// `pending` for ever whenever the receive half stays open and liveness is
/// off. Ending the session is what fails those pending calls.
///
/// The TypeScript SDK rejects the one caller instead, because its `port.send`
/// is synchronous and can report back inline. Rust's writer owns the send half
/// on its own task, so there is no caller left to reject by the time an
/// outcome is known — teardown is the nearest equivalent.
fn on_send_failure(outcome: Result<SendOutcome, oneshot::error::RecvError>) -> Teardown {
    let reason = match outcome {
        Ok(SendOutcome::Refused(error)) => format!("the transport refused a frame: {error}"),
        Ok(_) => "the transport is gone".to_string(),
        Err(_) => "the writer task ended".to_string(),
    };
    Teardown::Local {
        code: close_codes::RELEASED,
        reason: Some(reason),
    }
}

/// Why the hello never reached the peer, or `None` when it went out.
fn refused_hello(outcome: SendOutcome) -> Option<RemoteError> {
    let detail = match outcome {
        SendOutcome::Sent => return None,
        SendOutcome::Refused(error) => error.to_string(),
        _ => "the port is already closed".to_string(),
    };
    Some(RemoteError::new(
        codes::UNAVAILABLE,
        format!("The transport refused the hello: {detail}"),
    ))
}

/// Fails `ready` with why the hello never went out, and ends the session.
fn on_refused_hello(shared: &Shared, error: RemoteError) -> Teardown {
    shared.settle_ready(Err(error));
    Teardown::Local {
        code: close_codes::RELEASED,
        reason: Some("hello could not be sent".into()),
    }
}

/// Routes one inbound frame. `Some` breaks the main loop with that reason.
///
/// A free function, rather than a method, so it only ever borrows individual
/// fields: by the time the main loop runs, `SessionDriver::tx` has already
/// moved into the `Writer` task, and a `&self`-taking method would need every
/// field, `tx` included, to still be there.
fn on_frame<Tx: PortTx>(
    shared: &Arc<Shared>,
    tracking: &mut RequestTracking,
    pending: &mut HashMap<String, PendingRequest>,
    awaiting_pong: &mut bool,
    writer: &Writer<Tx>,
    frame: Frame,
) -> Option<Teardown> {
    match frame {
        Frame::Hello(hello) => on_hello(shared, hello),
        Frame::Close(close) => Some(Teardown::PeerFrame {
            code: close.code,
            reason: close.reason,
        }),
        Frame::Req(request) => {
            dispatch::on_request(shared, tracking, writer, request);
            None
        }
        Frame::Res(response) => {
            on_response(pending, response.id, Ok(response.result));
            None
        }
        Frame::Err(error_response) => {
            let mut error =
                RemoteError::new(error_response.error.code, error_response.error.message);
            if let Some(details) = error_response.error.details {
                error = error.with_details(details);
            }
            on_response(pending, error_response.id, Err(error));
            None
        }
        Frame::Evt(event) => {
            shared.fan_out_event(event);
            None
        }
        Frame::Cancel(cancel) => {
            dispatch::on_cancel(&tracking.active, &cancel.id);
            None
        }
        Frame::Ping => {
            writer.enqueue(Frame::Pong);
            None
        }
        Frame::Pong => {
            *awaiting_pong = false;
            shared.fan_out_pong();
            None
        }
    }
}

fn on_hello(shared: &Shared, hello: Hello) -> Option<Teardown> {
    if lock(&shared.inner).state != SessionState::Handshaking {
        return Some(Teardown::Local {
            code: close_codes::PROTOCOL_ERROR,
            reason: Some("duplicate hello".into()),
        });
    }
    match negotiate(shared.local_protocol, hello.protocol) {
        Negotiation::Mismatch { close_code } => {
            shared.settle_ready(Err(RemoteError::new(
                codes::PROTOCOL_MISMATCH,
                format!(
                    "Peer \"{}\" speaks wire major {}; this session speaks major {}.",
                    hello.peer.name, hello.protocol.major, shared.local_protocol.major
                ),
            )
            .with_detail("local_major", shared.local_protocol.major)
            .with_detail("remote_major", hello.protocol.major)
            .with_detail("close_code", close_code)));
            Some(Teardown::Local {
                code: close_code,
                reason: Some("protocol version unsupported".into()),
            })
        }
        Negotiation::Compatible { effective_minor } => {
            let remote = Arc::new(RemotePeer {
                peer: hello.peer,
                protocol: hello.protocol,
                capabilities: hello.capabilities,
                limits: hello.limits,
                effective_minor,
            });
            {
                let mut guard = lock(&shared.inner);
                guard.state = SessionState::Ready;
                guard.remote = Some(Arc::clone(&remote));
            }
            shared.settle_ready(Ok((*remote).clone()));
            None
        }
    }
}

/// Settles an outbound request's pending reply. A response for an id nobody
/// is waiting on (already settled, or never sent) is silently ignored.
fn on_response(
    pending: &mut HashMap<String, PendingRequest>,
    id: String,
    result: Result<Value, RemoteError>,
) {
    if let Some(request) = pending.remove(&id) {
        let _ = request.reply.send(result);
    }
}

fn on_command<Tx: PortTx>(
    command: Command,
    pending: &mut HashMap<String, PendingRequest>,
    writer: &Writer<Tx>,
) -> Option<Teardown> {
    match command {
        Command::Close { code, reason } => Some(Teardown::Local { code, reason }),
        Command::Request { frame, reply } => {
            if let Frame::Req(request) = &frame {
                pending.insert(
                    request.id.clone(),
                    PendingRequest {
                        method: request.method.clone(),
                        reply,
                    },
                );
            }
            writer.enqueue(frame);
            None
        }
        Command::Cancel { id, forget } => {
            if !forget {
                pending.remove(&id);
            }
            writer.enqueue(Frame::Cancel(Cancel { id }));
            None
        }
        Command::Send(frame) => {
            writer.enqueue(frame);
            None
        }
    }
}

/// Waits for a close while the hello is still being sent, keeping every other
/// command in `held`: nothing may overtake the hello (§5.1).
async fn close_requested(
    commands: &mut mpsc::UnboundedReceiver<Command>,
    held: &mut Vec<Command>,
) -> Teardown {
    while let Some(command) = commands.recv().await {
        match command {
            Command::Close { code, reason } => return Teardown::Local { code, reason },
            other => held.push(other),
        }
    }
    std::future::pending().await
}

/// Hands `handle` every command already queued in `commands` when this is
/// called, in order, and none sent after: the count is taken up front, so a
/// sender that keeps the channel busy — a flood of emits from another task,
/// or `handle` itself queueing more — cannot hold the caller here, and the
/// response waiting behind this drain always goes out. Returns the first
/// `Some` reason `handle` produces, leaving the rest queued for the main
/// loop, which is about to break on that reason anyway.
///
/// ```ignore
/// if let Some(reason) = drain_queued(&mut commands, |command| on_command(command, &mut pending, &writer)) {
///     break reason;
/// }
/// ```
fn drain_queued<T>(
    commands: &mut mpsc::UnboundedReceiver<T>,
    mut handle: impl FnMut(T) -> Option<Teardown>,
) -> Option<Teardown> {
    for _ in 0..commands.len() {
        let Ok(command) = commands.try_recv() else {
            return None;
        };
        if let Some(reason) = handle(command) {
            return Some(reason);
        }
    }
    None
}

/// Ticks `interval`, or never resolves if there is none (liveness disabled,
/// or not yet built — see [`SessionDriver::liveness`]).
async fn liveness_tick(interval: Option<&mut tokio::time::Interval>) {
    match interval {
        Some(interval) => {
            interval.tick().await;
        }
        None => std::future::pending().await,
    }
}

/// One liveness interval elapsed. Closes with a liveness timeout if the
/// previous ping never got a pong back — one missed round trip, since the
/// interval is already several times a healthy peer's round trip — otherwise
/// sends a fresh ping and arms the check for the next tick.
fn on_liveness_tick<Tx: PortTx>(awaiting_pong: &mut bool, writer: &Writer<Tx>) -> Option<Teardown> {
    if *awaiting_pong {
        return Some(Teardown::Local {
            code: close_codes::RELEASED,
            reason: Some("liveness timeout".into()),
        });
    }
    *awaiting_pong = true;
    writer.enqueue(Frame::Ping);
    None
}

/// The handshake deadline passed. `missed` is what the peer did not do in time.
fn on_handshake_timeout(shared: &Shared, handshake_timeout: Duration, missed: &str) -> Teardown {
    let millis = u64::try_from(handshake_timeout.as_millis()).unwrap_or(u64::MAX);
    shared.settle_ready(Err(RemoteError::new(
        codes::UNAVAILABLE,
        format!("The peer did not {missed} within {millis}ms."),
    )
    .with_detail("timeout_ms", millis)));
    Teardown::Local {
        code: close_codes::PROTOCOL_ERROR,
        reason: Some(super::options::HANDSHAKE_TIMEOUT_REASON.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn close_requested_returns_the_close_and_holds_back_the_rest() {
        let (sender, mut commands) = mpsc::unbounded_channel();
        let close = Command::Close {
            code: close_codes::RELEASED,
            reason: Some("bye".into()),
        };
        for command in [Command::Send(Frame::Ping), close] {
            assert!(sender.send(command).is_ok(), "the receiver is alive");
        }
        let mut held = Vec::new();
        let reason = close_requested(&mut commands, &mut held).await;
        assert!(
            matches!(&reason, Teardown::Local { code: close_codes::RELEASED, reason: Some(text) } if text == "bye"),
            "expected the close that was asked for"
        );
        assert!(
            matches!(held.as_slice(), [Command::Send(Frame::Ping)]),
            "expected the ping to be held back; received {} commands",
            held.len()
        );
    }

    #[test]
    fn drain_queued_hands_over_the_backlog_in_order_and_stops_there() {
        let (sender, mut commands) = mpsc::unbounded_channel::<u32>();
        for command in 0..4 {
            sender.send(command).expect("the receiver is alive");
        }
        let mut handed = Vec::new();
        // Every command handled queues another, the way a flood of emits
        // keeps the channel busy: an until-empty drain would never return.
        let reason = drain_queued(&mut commands, |command| {
            handed.push(command);
            assert!(
                handed.len() <= 4,
                "expected the drain to stop after the 4 commands queued before it; received {handed:?}"
            );
            sender.send(command + 100).expect("the receiver is alive");
            None
        });
        assert!(reason.is_none(), "expected no teardown reason");
        assert_eq!(
            handed,
            vec![0, 1, 2, 3],
            "expected exactly the four commands queued before the drain"
        );
        assert_eq!(
            commands.len(),
            4,
            "expected the four commands queued during the drain to stay queued"
        );
    }

    #[test]
    fn drain_queued_stops_at_the_first_teardown_and_leaves_the_rest() {
        let (sender, mut commands) = mpsc::unbounded_channel::<u32>();
        for command in 0..3 {
            sender.send(command).expect("the receiver is alive");
        }
        let mut handed = Vec::new();
        let reason = drain_queued(&mut commands, |command| {
            handed.push(command);
            (command == 1).then_some(Teardown::Local {
                code: close_codes::RELEASED,
                reason: None,
            })
        });
        assert!(
            matches!(
                reason,
                Some(Teardown::Local {
                    code: close_codes::RELEASED,
                    ..
                })
            ),
            "expected the teardown the second command produced"
        );
        assert_eq!(
            handed,
            vec![0, 1],
            "expected the drain to stop at command 1"
        );
        assert_eq!(commands.len(), 1, "expected command 2 to stay queued");
    }

    #[test]
    fn drain_queued_returns_at_once_on_an_empty_channel() {
        let (_sender, mut commands) = mpsc::unbounded_channel::<u32>();
        let reason = drain_queued(&mut commands, |command| {
            panic!("expected no command on an empty channel; received {command}")
        });
        assert!(reason.is_none(), "expected no teardown reason");
    }
}
