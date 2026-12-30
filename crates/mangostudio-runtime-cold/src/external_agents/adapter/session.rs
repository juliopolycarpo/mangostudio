//! Pull-based session adaptation. Vendor owners remain here until their product handles drop.
use super::super::interactions::Answer;
use super::super::port::{self, AgentResult, AgentSession, CancelReason, CloseCause, TurnEvent};
use super::super::wire;
use super::{failure, map, map_events};
use mango_agent_acp::SessionModeIds;
use mango_external_agents as sdk;
use std::time::{Duration, SystemTime};

pub(super) struct SessionAdapter {
    inner: Box<dyn sdk::Session>,
    target: wire::TargetId,
    /// The modes this session can be put in: none when its agent lists none.
    modes: SessionModeIds,
    cleanup_timeout: Duration,
}
impl SessionAdapter {
    pub(super) fn new(
        inner: Box<dyn sdk::Session>,
        target: wire::TargetId,
        modes: SessionModeIds,
        cleanup_timeout: Duration,
    ) -> Self {
        Self {
            inner,
            target,
            modes,
            cleanup_timeout,
        }
    }
    /// Puts an ACP agent in the mode of this turn's permission level, before its prompt.
    ///
    /// The harness sets a mode only when the session opens and refuses a turn that needs another
    /// one, while the hub keeps the session when the person changes the permission. It is sent
    /// for every turn, not only after a change: a request whose answer got lost, or an agent that
    /// left plan mode by itself, would otherwise leave a careful turn in the wrong mode.
    ///
    /// ```ignore
    /// self.enter_mode(&map::configuration_patch(configuration)).await?;
    /// ```
    async fn enter_mode(&self, configuration: &sdk::ConfigurationPatch) -> sdk::Result<()> {
        if self.modes == SessionModeIds::UNKNOWN {
            // Without the mode, read-only would only be a refusal to answer: what the agent does
            // without asking would still run.
            let wanted = configuration
                .level
                .set_value()
                .and_then(|level| map::session_modes(self.target).for_level(*level));
            return match (configuration.level.set_value(), wanted) {
                (Some(sdk::PermissionLevel::ReadOnly), Some(_)) => Err(refused_mode()),
                _ => Ok(()),
            };
        }
        let mut patch = sdk::ConfigurationPatch::new();
        patch.level = configuration.level;
        patch.routing = configuration.routing;
        // Whatever goes wrong here, the prompt was not sent.
        let not_submitted = |error: sdk::Error| error.with_dispatch(sdk::Dispatch::NotSubmitted);
        let outcome = self.inner.configure(patch).await.map_err(|error| {
            // The SDK words "a turn is running" as a protocol error here and as busy when a turn
            // starts. The hub waits for busy and reports a protocol error.
            let turn_running = matches!(error.cause(), sdk::Error::Protocol { received, .. }
                if received == "an active session/prompt request");
            not_submitted(if turn_running {
                sdk::Error::Busy
            } else {
                error
            })
        })?;
        if outcome.rejected.is_empty() {
            return Ok(());
        }
        Err(refused_mode())
    }
    async fn result<T>(&self, result: sdk::Result<T>) -> AgentResult<T> {
        failure::settled(result, self.cleanup_timeout).await
    }
}

/// The answer to a turn whose permission level the agent has no mode for. Its prompt was not sent.
fn refused_mode() -> sdk::Error {
    sdk::Error::Protocol {
        expected: String::from("an agent that enters the mode of the requested permission level"),
        received: String::from("an agent without that mode, or one that refused it"),
    }
    .with_dispatch(sdk::Dispatch::NotSubmitted)
}

/// The SDK call one hub answer routes to: a permission decision or question information.
#[cfg_attr(test, derive(Debug, PartialEq))]
pub(super) enum SdkAnswer {
    Permission(sdk::PermissionResponse),
    Question(sdk::QuestionResponse),
}
pub(super) fn sdk_answer(answer: Answer) -> SdkAnswer {
    match answer {
        Answer::Permission {
            request_id,
            option_id,
        } => SdkAnswer::Permission(sdk::PermissionResponse::from_user(
            sdk::InteractionId::new(request_id),
            option_id,
        )),
        Answer::Question {
            request_id,
            question_id,
            choice_id,
        } => SdkAnswer::Question(sdk::QuestionResponse::new(
            sdk::InteractionId::new(request_id),
            vec![sdk::Answer::new(
                sdk::QuestionId::new(question_id),
                sdk::AnswerValue::chosen(sdk::QuestionOptionId::new(choice_id)),
            )],
        )),
        Answer::DeclineQuestions {
            request_id,
            question_ids,
        } => SdkAnswer::Question(sdk::QuestionResponse::new(
            sdk::InteractionId::new(request_id),
            question_ids
                .into_iter()
                .map(|id| sdk::Answer::new(sdk::QuestionId::new(id), sdk::AnswerValue::Declined))
                .collect(),
        )),
    }
}

#[async_trait::async_trait]
impl AgentSession for SessionAdapter {
    fn open_result(&self, requested: &wire::Configuration) -> wire::OpenResult {
        map::open_result(requested, &self.inner.snapshot())
    }
    fn native_session_id(&self) -> String {
        self.inner.ids().native_session_id
    }
    fn capabilities(&self) -> wire::Capabilities {
        map::capabilities(self.inner.capabilities().capabilities())
    }
    fn subscribe(&self) -> Box<dyn port::SessionSubscription> {
        Box::new(Subscription(self.inner.subscribe()))
    }
    async fn start_turn(&self, request: port::TurnRequest<'_>) -> AgentResult<port::TurnStream> {
        let attachments = request
            .attachments
            .into_iter()
            .map(|attachment| sdk::Attachment {
                id: attachment.id,
                name: attachment.name,
                mime_type: attachment.mime_type,
                kind: match attachment.kind {
                    wire::AttachmentKind::Image => sdk::AttachmentKind::Image,
                    wire::AttachmentKind::Text => sdk::AttachmentKind::Text,
                    wire::AttachmentKind::Pdf => sdk::AttachmentKind::Pdf,
                    wire::AttachmentKind::Data => sdk::AttachmentKind::Data,
                    wire::AttachmentKind::Unknown => sdk::AttachmentKind::Unknown,
                },
                bytes: attachment.bytes,
            })
            .collect();
        let configuration = map::configuration_patch(request.configuration);
        if let Err(error) = self.enter_mode(&configuration).await {
            return self.result(Err(error)).await;
        }
        let request = sdk::TurnRequest::new(request.turn_id, request.input)
            .with_attachments(attachments)
            .with_configuration(configuration);
        self.result(self.inner.start_turn(request).await)
            .await
            .map(|stream| stream_adapter(stream, self.target))
    }
    async fn start_review(&self, turn_id: String) -> AgentResult<port::ReviewStream> {
        let request = sdk::ReviewRequest {
            turn_id: sdk::TurnId::new(turn_id),
            target: sdk::ReviewTarget::UncommittedChanges,
        };
        self.result(self.inner.start_review(request).await)
            .await
            .map(|review| port::ReviewStream {
                review_thread_id: review.review_thread_id,
                turn: stream_adapter(review.turn, self.target),
            })
    }
    async fn respond(&self, answer: Answer) -> AgentResult<()> {
        let result = match sdk_answer(answer) {
            SdkAnswer::Permission(response) => self.inner.respond(response).await,
            SdkAnswer::Question(response) => self.inner.answer(response).await,
        };
        self.result(result).await
    }
    async fn steer(&self, steer: port::Steer) -> AgentResult<wire::SteerResult> {
        let steer = sdk::Steer {
            turn_id: sdk::TurnId::new(steer.turn_id),
            native_turn_id: steer.native_turn_id,
            input: steer.input,
        };
        self.result(self.inner.steer(steer).await)
            .await
            .map(|outcome| match outcome {
                sdk::SteerOutcome::Accepted => wire::SteerResult::ACCEPTED,
                sdk::SteerOutcome::Rejected {
                    reason: sdk::SteerRejection::TurnAlreadyCompleted,
                } => wire::SteerResult::rejected(wire::SteerRejection::TurnAlreadyCompleted),
                _ => wire::SteerResult::rejected(wire::SteerRejection::TurnNotSteerable),
            })
    }
    async fn cancel(&self, reason: CancelReason) -> AgentResult<()> {
        let reason = match reason {
            CancelReason::Requested => sdk::CancelReason::Requested,
            CancelReason::Timeout => sdk::CancelReason::Timeout,
        };
        self.result(self.inner.cancel(reason).await).await
    }
    async fn close(&self, reason: CloseCause) -> AgentResult<()> {
        let reason = match reason {
            CloseCause::Requested => sdk::CloseReason::Requested,
            CloseCause::ConsentRevoked => sdk::CloseReason::ConsentRevoked,
            CloseCause::Shutdown => sdk::CloseReason::Shutdown,
        };
        failure::settled(
            self.inner.close(reason).await,
            failure::close_settle_bound(self.cleanup_timeout),
        )
        .await
    }
    async fn refresh_account_usage(&self) -> AgentResult<wire::RefreshAccountUsageResult> {
        self.result(self.inner.refresh_account_usage().await)
            .await
            .map(|usage| wire::RefreshAccountUsageResult {
                limits: usage
                    .limits
                    .as_ref()
                    .map(|limits| map::account_limits(self.target, limits, SystemTime::now())),
            })
    }
}

struct Subscription(sdk::SessionSubscription);
#[async_trait::async_trait]
impl port::SessionSubscription for Subscription {
    fn current(&self) -> Vec<wire::Command> {
        map_events::commands(&self.0.current().commands)
    }
    async fn changed(&mut self) -> Option<Vec<wire::Command>> {
        self.0
            .changed()
            .await
            .map(|snapshot| map_events::commands(&snapshot.commands))
    }
}

fn stream_adapter(stream: sdk::TurnStream, target: wire::TargetId) -> port::TurnStream {
    let native = stream.native_turn_id();
    let native_id = match sdk::normalize::opaque_id(native, "native turn id") {
        Ok(bounded) if bounded == native => Ok(bounded),
        Ok(received) => Err(map::remote_error(
            &sdk::Error::InvalidVendorValue {
                field: "native turn id",
                received,
            }
            .with_dispatch(stream.dispatch()),
        )),
        Err(error) => Err(map::remote_error(&error.with_dispatch(stream.dispatch()))),
    };
    port::TurnStream {
        dispatch: failure::dispatch(stream.dispatch()),
        native_id,
        events: Box::new(Events { stream, target }),
    }
}
struct Events {
    stream: sdk::TurnStream,
    target: wire::TargetId,
}
#[async_trait::async_trait]
impl port::EventStream for Events {
    fn native_turn_id(&self) -> &str {
        self.stream.native_turn_id()
    }
    async fn recv(&mut self) -> Option<TurnEvent> {
        let event = self.stream.recv().await?;
        let at_ms = map::epoch_ms(event.at);
        let idle_timeout = matches!(
            &event.kind,
            sdk::EventKind::Cancelled {
                reason: sdk::CancelReason::Timeout
            }
        );
        Some(TurnEvent {
            at_ms,
            idle_timeout,
            mapped: map_events::map_owned_event(self.target, event),
        })
    }
}
