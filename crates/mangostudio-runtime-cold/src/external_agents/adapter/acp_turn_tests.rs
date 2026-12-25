//! ACP turn outcomes that 0.6.0 and 0.6.1 of the SDK changed, observed through the product seams:
//! an agent's own prompt error keeps the session, a prompt refused for authentication ends the
//! turn with the sign-in hint, a refusal before queueing is safe to resend, and a tool call is
//! named by what the agent called it.
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use mango_external_agents::testing::{FakeLauncher, FakeProcess};
use serde_json::{Value, json};

use super::backend::{Backend, ProductHarnesses};
use super::test_support::{self as fixtures, Rig};
use crate::external_agents::port::{AgentBackend, CloseCause, Dispatch, TurnRequest};
use crate::external_agents::wire;
use crate::test_support::ScratchDir;

/// An ACP agent that answers its first `session/prompt` with a JSON-RPC error of its own and every
/// later one with a short reply: the agent refused one prompt and is otherwise healthy.
struct RefusingFirstPromptAgent {
    prompts: AtomicUsize,
}

impl RefusingFirstPromptAgent {
    const REFUSAL_CODE: i64 = -32603;
    const REFUSAL_MESSAGE: &'static str = "synthetic agent refusal";
    const REPLY: &'static str = "second turn answered";

    fn process() -> FakeProcess {
        let agent = Self {
            prompts: AtomicUsize::new(0),
        };
        FakeProcess::responding(move |line| agent.answer(line))
    }

    fn answer(&self, line: &str) -> Vec<String> {
        let frame: Value = serde_json::from_str(line).expect("a JSON-RPC frame");
        let (Some(method), id) = (frame["method"].as_str(), frame.get("id")) else {
            return Vec::new();
        };
        let Some(id) = id else { return Vec::new() };
        let result = |value: Value| json!({"jsonrpc":"2.0","id":id,"result":value}).to_string();
        match method {
            "initialize" => vec![result(json!({
                "protocolVersion": 1,
                "agentInfo": {"name": "refusing-first-prompt", "version": "1.0.0"},
                "agentCapabilities": {
                    "loadSession": false,
                    "mcpCapabilities": {"http": false},
                    "promptCapabilities": {"image": true, "embeddedContext": true},
                    "sessionCapabilities": {},
                },
                "authMethods": [],
            }))],
            "session/new" => vec![result(json!({
                "sessionId": "sess_refusing",
                "modes": fixtures::cursor_mode_state(),
            }))],
            "session/set_mode" => vec![result(json!({}))],
            "session/prompt" if self.prompts.fetch_add(1, Ordering::SeqCst) == 0 => vec![
                json!({"jsonrpc":"2.0","id":id,"error":{
                    "code": Self::REFUSAL_CODE,
                    "message": Self::REFUSAL_MESSAGE,
                }})
                .to_string(),
            ],
            "session/prompt" => vec![
                json!({"jsonrpc":"2.0","method":"session/update","params":{
                    "sessionId": "sess_refusing",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": Self::REPLY},
                    },
                }})
                .to_string(),
                result(json!({"stopReason": "end_turn"})),
            ],
            _ => vec![
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"method not found"}})
                    .to_string(),
            ],
        }
    }
}

/// Whether a refusal is the session's busy answer, the only one worth waiting out.
fn is_busy(error: &mango_protocol::error::RemoteError) -> bool {
    error
        .details
        .as_ref()
        .is_some_and(|details| details["kind"] == "external_agent_busy")
}

/// Starts a turn, retrying only while the previous turn's slot is still being released: the
/// terminal is published a moment before the slot is, so an immediate start may be told it is busy.
async fn start_when_released(rig: &Rig, prefix: &str) -> Result<wire::TurnResult, String> {
    let mut last = String::new();
    for attempt in 0..100 {
        match rig.turn(&format!("{prefix}-{attempt}")).await {
            Ok(started) => return Ok(started),
            Err(error) if is_busy(&error) => last = error.message,
            Err(error) => return Err(error.message),
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Err(last)
}

#[tokio::test]
async fn an_agents_prompt_error_ends_one_turn_and_the_next_turn_runs_on_the_same_session() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(RefusingFirstPromptAgent::process());
    let mut rig = Rig::new(launcher.clone(), wire::TargetId::Cursor, fixtures::limits()).await;
    rig.open().await;

    rig.turn("refused").await.expect("the first turn starts");
    let first = rig.through("error").await;
    let error = &first
        .iter()
        .find(|event| event["event"]["type"] == "error")
        .unwrap_or_else(|| {
            panic!(
                "expected an error event from the agent's refusal | received {:?}",
                fixtures::shape(&first)
            )
        })["event"]["error"];
    assert_eq!(
        (error["code"].as_str(), error["vendorCode"].as_str()),
        (Some("acp-request-failed"), Some("-32603")),
        "expected the agent's own refusal to be reported as acp-request-failed with its code | received {error}"
    );
    assert_eq!(
        launcher.live_children(),
        1,
        "expected the agent to stay alive after answering one prompt with an error"
    );

    let second = start_when_released(&rig, "answered").await;
    assert!(
        second.is_ok(),
        "expected a second turn on the same session after an agent error | received {second:?}"
    );
    let events = rig.through("completed").await;
    let text: String = events
        .iter()
        .filter(|event| event["event"]["type"] == "text_delta")
        .filter_map(|event| event["event"]["text"].as_str())
        .collect();
    assert_eq!(
        (text.as_str(), launcher.launches().len()),
        (RefusingFirstPromptAgent::REPLY, 1),
        "expected the reply on the original child, with no relaunch | received {:?}",
        fixtures::shape(&events)
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

/// What the Cursor profile tells a person to run when the agent wants a sign-in.
const CURSOR_SIGN_IN_HINT: &str = "cursor-agent login";

/// A credential-shaped string the refusing agent puts in its own message: it must not reach any
/// event of the turn.
const AGENT_SECRET: &str = "sk-synthetic-agent-secret";

#[tokio::test]
async fn a_prompt_refused_for_authentication_ends_the_turn_with_the_sign_in_hint_and_keeps_the_session()
 {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .refusing_prompt(-32_000, format!("token expired: {AGENT_SECRET}"))
            .process(),
    );
    let mut rig = Rig::new(launcher.clone(), wire::TargetId::Cursor, fixtures::limits()).await;
    rig.open().await;

    rig.turn("signed-out").await.expect("the turn starts");
    let events = rig.through("error").await;
    let error = &events
        .iter()
        .find(|event| event["event"]["type"] == "error")
        .unwrap_or_else(|| {
            panic!(
                "expected an error event from the authentication refusal | received {:?}",
                fixtures::shape(&events)
            )
        })["event"]["error"];
    let received = (
        error["code"].as_str(),
        error["message"].as_str(),
        error["vendorCode"].as_str(),
        error["retryable"].as_bool(),
    );
    let expected_message = format!("authentication required; to sign in: {CURSOR_SIGN_IN_HINT}");
    assert_eq!(
        received,
        (
            Some("acp-auth-required"),
            Some(expected_message.as_str()),
            Some("-32000"),
            Some(false),
        ),
        "expected (code, message, vendorCode, retryable) of an authentication refusal, with none of the agent's own text | received {error}"
    );

    let serialized = serde_json::to_string(&events).expect("the events serialize");
    assert!(
        !serialized.contains(AGENT_SECRET),
        "expected none of the agent's own text in any event of the turn | received {:?}",
        fixtures::shape(&events)
    );

    let next = start_when_released(&rig, "after-sign-in-hint").await;
    assert!(
        next.is_ok(),
        "expected the session to stay usable after an authentication refusal | received {next:?}"
    );
    assert_eq!(
        (launcher.live_children(), launcher.launches().len()),
        (1, 1),
        "expected the same agent child, alive and not relaunched, after the refusal"
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

#[tokio::test]
async fn a_cursor_agent_that_wants_a_sign_in_at_open_is_refused_with_the_signed_out_kind() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .refusing_new_session(-32_000, "token expired")
            .process(),
    );
    let backend = Backend::new(
        launcher.clone(),
        Arc::new(ProductHarnesses),
        fixtures::limits(),
        Duration::from_secs(2),
    );
    let workspace = ScratchDir::created("acp-signed-out-open-workspace");
    let params = wire::OpenParams {
        session_id: "signed-out-open".into(),
        target_id: wire::TargetId::Cursor,
        workspace_path: workspace.path().to_string_lossy().into_owned(),
        configuration: fixtures::configuration(),
        resume_ref: None,
        resume_mode: wire::ResumeMode::Fallback,
        timeout_ms: 5_000,
        toolchain: None,
    };
    let Err(failure) = backend
        .open(
            wire::TargetId::Cursor,
            "/synthetic/cursor".into(),
            fixtures::host(workspace.path().to_path_buf()),
            &params,
        )
        .await
    else {
        panic!("expected an open the agent answers with authentication required to be refused");
    };

    let received = (
        failure.remote.code.clone(),
        failure
            .remote
            .details
            .as_ref()
            .and_then(|details| details.get("kind").cloned()),
    );
    assert_eq!(
        received,
        (
            "UNAVAILABLE".to_owned(),
            Some(json!("external_agent_signed_out"))
        ),
        "expected (code, kind) of a signed-out Cursor open | received {received:?}"
    );
}

/// What the Antigravity profile tells a person to run when the agent wants a sign-in. Its sign-in
/// lives in the OS keyring, so this command is the only remedy the product can name.
const ANTIGRAVITY_SIGN_IN_HINT: &str = "agy acp --login";

#[tokio::test]
async fn an_antigravity_open_the_agent_answers_with_authentication_required_is_signed_out() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .refusing_new_session(-32_000, "Authentication required")
            .process(),
    );
    let backend = Backend::new(
        launcher.clone(),
        Arc::new(ProductHarnesses),
        fixtures::limits(),
        Duration::from_secs(2),
    );
    let workspace = ScratchDir::created("acp-antigravity-signed-out-workspace");
    let params = wire::OpenParams {
        session_id: "antigravity-signed-out".into(),
        target_id: wire::TargetId::Antigravity,
        workspace_path: workspace.path().to_string_lossy().into_owned(),
        configuration: fixtures::configuration(),
        resume_ref: None,
        resume_mode: wire::ResumeMode::Fallback,
        timeout_ms: 5_000,
        toolchain: None,
    };
    let Err(failure) = backend
        .open(
            wire::TargetId::Antigravity,
            "/synthetic/agy".into(),
            fixtures::host(workspace.path().to_path_buf()),
            &params,
        )
        .await
    else {
        panic!("expected an open the agent answers with -32000 to be refused");
    };

    let received = (
        failure.remote.code.clone(),
        failure
            .remote
            .details
            .as_ref()
            .and_then(|details| details.get("kind").cloned()),
    );
    assert_eq!(
        received,
        (
            "UNAVAILABLE".to_owned(),
            Some(json!("external_agent_signed_out"))
        ),
        "expected (code, kind) of a signed-out Antigravity open | received {received:?}"
    );
}

#[tokio::test]
async fn an_antigravity_prompt_refused_for_authentication_names_agy_acp_login() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .refusing_prompt(-32_000, format!("token expired: {AGENT_SECRET}"))
            .process(),
    );
    let mut rig = Rig::new(
        launcher.clone(),
        wire::TargetId::Antigravity,
        fixtures::limits(),
    )
    .await;
    rig.open().await;

    rig.turn("signed-out").await.expect("the turn starts");
    let events = rig.through("error").await;
    let error = &events
        .iter()
        .find(|event| event["event"]["type"] == "error")
        .unwrap_or_else(|| {
            panic!(
                "expected an error event from the authentication refusal | received {:?}",
                fixtures::shape(&events)
            )
        })["event"]["error"];
    let expected_message =
        format!("authentication required; to sign in: {ANTIGRAVITY_SIGN_IN_HINT}");
    let received = (error["code"].as_str(), error["message"].as_str());
    assert_eq!(
        received,
        (Some("acp-auth-required"), Some(expected_message.as_str())),
        "expected (code, message) of an Antigravity authentication refusal, with none of the agent's own text | received {error}"
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

/// A turn shaped like the live `pong` capture: a command catalog that lists a user skill, usage,
/// a title, the text and usage again. Names the update kinds `agy` emits that Cursor's turns do not.
#[tokio::test]
async fn an_antigravity_turn_launches_agy_acp_and_streams_the_captured_update_order() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .with_updates(vec![
                json!({"sessionUpdate":"available_commands_update","availableCommands":[
                    {"name":"synthetic-skill","description":"A user skill"}
                ]}),
                json!({"sessionUpdate":"usage_update","used":0,"size":1_000_000}),
                json!({"sessionUpdate":"session_info_update","title":"Synthetic ping"}),
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"pong"}}),
                json!({"sessionUpdate":"usage_update","used":1200,"size":1_000_000}),
            ])
            .closing_sessions()
            .process(),
    );
    let mut rig = Rig::new(
        launcher.clone(),
        wire::TargetId::Antigravity,
        fixtures::limits(),
    )
    .await;
    rig.open().await;
    rig.turn("pong").await.expect("the turn starts");
    let events = rig.through("completed").await;
    let text: String = events
        .iter()
        .filter(|event| event["event"]["type"] == "text_delta")
        .filter_map(|event| event["event"]["text"].as_str())
        .collect();
    assert_eq!(
        text,
        "pong",
        "expected the captured text and no other | received {:?}",
        fixtures::shape(&events)
    );
    let launches = launcher.launches();
    let argv: Vec<&[String]> = launches
        .iter()
        .map(|launch| launch.argv.get(1..).unwrap_or_default())
        .collect();
    assert_eq!(
        argv,
        [["acp".to_owned()].as_slice()],
        "expected one launch whose only argument is `acp` | received {launches:?}"
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

#[tokio::test]
async fn a_turn_on_a_closed_session_was_not_submitted_and_the_hub_may_resend_it() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(fixtures::cursor_agent().process());
    let backend = Backend::new(
        launcher.clone(),
        Arc::new(ProductHarnesses),
        fixtures::limits(),
        Duration::from_secs(2),
    );
    let workspace = ScratchDir::created("acp-closed-session-workspace");
    let params = wire::OpenParams {
        session_id: "closed-session".into(),
        target_id: wire::TargetId::Cursor,
        workspace_path: workspace.path().to_string_lossy().into_owned(),
        configuration: fixtures::configuration(),
        resume_ref: None,
        resume_mode: wire::ResumeMode::Fallback,
        timeout_ms: 5_000,
        toolchain: None,
    };
    let session = backend
        .open(
            wire::TargetId::Cursor,
            "/synthetic/cursor".into(),
            fixtures::host(workspace.path().to_path_buf()),
            &params,
        )
        .await
        .expect("the ACP session opens");
    session
        .close(CloseCause::Requested)
        .await
        .expect("the session closes");

    let configuration = fixtures::configuration();
    let Err(failure) = session
        .start_turn(TurnRequest {
            turn_id: "after-close".into(),
            input: "synthetic input".into(),
            attachments: Vec::new(),
            configuration: &configuration,
        })
        .await
    else {
        panic!("expected a turn on a closed ACP session to be refused | received a started turn");
    };

    let received = (
        failure.dispatch,
        failure.remote.code.clone(),
        failure.remote.details.clone().map(Value::Object),
    );
    assert_eq!(
        received,
        (
            Some(Dispatch::NotSubmitted),
            "UNAVAILABLE".to_owned(),
            Some(json!({"kind": "external_agent_closed", "dispatch": "not-submitted"})),
        ),
        "expected the closed-session refusal the hub reads as safe to resend | received {received:?}"
    );
}

#[tokio::test]
async fn an_acp_tool_call_is_named_by_the_agent_when_it_sends_a_name_and_by_its_title_otherwise() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(
        fixtures::cursor_agent()
            .with_updates(vec![
                json!({"sessionUpdate":"tool_call","toolCallId":"named","title":"Read the file","kind":"read","status":"completed","name":"read_file"}),
                json!({"sessionUpdate":"tool_call","toolCallId":"unnamed","title":"Run tests","kind":"execute","status":"completed"}),
            ])
            .process(),
    );
    let mut rig = Rig::new(launcher.clone(), wire::TargetId::Cursor, fixtures::limits()).await;
    rig.open().await;
    rig.turn("names").await.expect("the turn starts");
    let events = rig.through("completed").await;
    let names: Vec<&str> = events
        .iter()
        .filter(|event| event["event"]["type"] == "activity_started")
        .map(|event| {
            event["event"]["activity"]["name"]
                .as_str()
                .unwrap_or_default()
        })
        .collect();
    assert_eq!(
        names,
        ["read_file", "Run tests"],
        "expected the agent's own name where it sent one and the title otherwise"
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

/// The member order of the frames the SDK writes to an ACP agent: `jsonrpc`, `id`, `method`, then
/// `params`. SDK 0.10.0 writes that order in every build; before it, the order followed whether
/// `serde_json/preserve_order` was on, which this runtime's build gets from the ACP schema crate.
/// A change to either side shows up here as other bytes on the wire.
#[tokio::test]
async fn frames_to_an_acp_agent_keep_jsonrpc_id_method_params_order() {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(fixtures::cursor_agent().process());
    let mut rig = Rig::new(launcher.clone(), wire::TargetId::Cursor, fixtures::limits()).await;
    rig.open().await;
    rig.turn("order").await.expect("the turn starts");
    rig.through("completed").await;
    let written = launcher.written();
    rig.close().await;
    fixtures::reaped(&launcher).await;

    for method in ["initialize", "session/new", "session/prompt"] {
        let needle = format!("\"method\":\"{method}\"");
        let frame = written
            .iter()
            .find(|line| line.contains(&needle))
            .unwrap_or_else(|| panic!("expected a {method} frame | received {written:?}"));
        let positions: Vec<Option<usize>> = ["\"jsonrpc\"", "\"id\"", "\"method\"", "\"params\""]
            .iter()
            .map(|member| frame.find(member))
            .collect();
        let ordered = positions.iter().all(Option::is_some)
            && positions.windows(2).all(|pair| pair[0] < pair[1]);
        assert!(
            ordered,
            "expected members jsonrpc < id < method < params in the {method} frame | received {frame}"
        );
        assert!(
            frame.starts_with("{\"jsonrpc\":\"2.0\",\"id\":"),
            "expected the frame to open with the jsonrpc and id members | received {frame}"
        );
    }
}
