//! Which session mode each Cursor turn runs in. The hub keeps a session when the person changes
//! the permission, so the mode has to follow the turn and not the session.
use std::sync::Arc;
use std::time::Duration;

use mango_agent_acp::SessionModeIds;
use mango_agent_acp::testing::FakeAcpAgent;
use mango_external_agents::testing::{FakeLauncher, FakeProcess};
use mango_protocol::error::RemoteError;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::map;
use super::test_support::{self as fixtures, Rig};
use crate::external_agents::wire::{PermissionLevel, TargetId};

/// What the agent was told, in order: `mode:<id>` for a mode and `prompt` for a turn.
fn told(launcher: &FakeLauncher) -> Vec<String> {
    launcher
        .written()
        .iter()
        .filter_map(|line| {
            let frame: Value = serde_json::from_str(line).ok()?;
            match frame["method"].as_str()? {
                "session/set_mode" => Some(format!(
                    "mode:{}",
                    frame["params"]["modeId"].as_str().unwrap_or("none")
                )),
                "session/prompt" => Some("prompt".to_owned()),
                _ => None,
            }
        })
        .collect()
}

async fn rig(agent: FakeProcess, level: PermissionLevel) -> (Arc<FakeLauncher>, Rig) {
    let launcher = Arc::new(FakeLauncher::new());
    launcher.push(agent);
    let mut rig = Rig::new(launcher.clone(), TargetId::Cursor, fixtures::limits()).await;
    rig.params.configuration.level = level;
    (launcher, rig)
}

fn is_busy(error: &RemoteError) -> bool {
    error
        .details
        .as_ref()
        .is_some_and(|details| details["kind"] == "external_agent_busy")
}

/// Runs a turn to its end. The slot of the turn before is released a moment after its last
/// event, so an immediate start may be told that the session is busy.
async fn run_turn(rig: &mut Rig, name: &str, level: PermissionLevel) {
    for attempt in 0..100 {
        let Err(error) = rig.turn_at(&format!("{name}-{attempt}"), level).await else {
            rig.through("completed").await;
            return;
        };
        assert!(
            is_busy(&error),
            "expected the {name} turn to start or to wait | received: {error:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("expected the {name} turn to start within 2 s | received: a busy session");
}

#[tokio::test]
async fn a_kept_session_runs_each_turn_in_the_mode_of_its_permission() {
    let (launcher, mut rig) = rig(
        fixtures::cursor_agent().process(),
        PermissionLevel::ReadOnly,
    )
    .await;
    rig.open().await;
    assert_eq!(told(&launcher), ["mode:plan"], "a careful session opens");

    run_turn(&mut rig, "careful", PermissionLevel::ReadOnly).await;
    run_turn(&mut rig, "balanced", PermissionLevel::Default).await;
    run_turn(&mut rig, "careful-again", PermissionLevel::ReadOnly).await;

    assert_eq!(
        told(&launcher),
        [
            "mode:plan",
            "mode:plan",
            "prompt",
            "mode:agent",
            "prompt",
            "mode:plan",
            "prompt"
        ],
        "expected every prompt right after the mode of its own permission"
    );
    assert_eq!(launcher.launches().len(), 1, "expected one kept session");
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

/// A Cursor that opens in any mode and then refuses `refused`, as an account without it would.
fn agent_refusing_a_later_mode(refused: &'static str) -> FakeProcess {
    FakeProcess::responding(move |line| {
        let frame: Value = serde_json::from_str(line).expect("a JSON-RPC frame");
        let (Some(method), Some(id)) = (frame["method"].as_str(), frame.get("id")) else {
            return Vec::new();
        };
        let result = |value: Value| json!({"jsonrpc":"2.0","id":id,"result":value}).to_string();
        vec![match method {
            "initialize" => result(json!({
                "protocolVersion": 1,
                "agentCapabilities": {"loadSession": true},
                "authMethods": [],
            })),
            "session/new" => result(json!({
                "sessionId": "sess_modes",
                "modes": fixtures::cursor_mode_state(),
            })),
            "session/set_mode" if frame["params"]["modeId"] == refused => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":"Invalid mode ID"}})
                    .to_string()
            }
            "session/set_mode" => result(json!({})),
            method => panic!("expected no {method} after a refused mode"),
        }]
    })
}

#[tokio::test]
async fn a_turn_whose_mode_the_agent_refuses_never_reaches_it() {
    let (launcher, rig) = rig(
        agent_refusing_a_later_mode("plan"),
        PermissionLevel::Default,
    )
    .await;
    rig.open().await;

    let refused = rig.turn_at("careful", PermissionLevel::ReadOnly).await;

    assert!(
        refused.is_err(),
        "expected a careful turn to be refused when plan mode is | received: {refused:?}"
    );
    assert_eq!(told(&launcher), ["mode:agent", "mode:plan"]);
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

#[tokio::test]
async fn a_turn_sent_while_another_runs_is_busy_and_leaves_the_mode_alone() {
    let (launcher, rig) = rig(
        fixtures::cursor_agent().never_finishing_turns().process(),
        PermissionLevel::ReadOnly,
    )
    .await;
    rig.open().await;
    rig.turn_at("running", PermissionLevel::ReadOnly)
        .await
        .expect("the first turn starts");

    let second = rig.turn_at("second", PermissionLevel::Default).await;

    let kind = second
        .as_ref()
        .err()
        .and_then(|error| error.details.as_ref()?["kind"].as_str().map(str::to_owned));
    assert_eq!(
        kind.as_deref(),
        Some("external_agent_busy"),
        "expected a second turn to be told the session is busy | received: {second:?}"
    );
    assert!(
        !told(&launcher).contains(&"mode:agent".to_owned()),
        "expected the running careful turn to stay in plan mode | received: {:?}",
        told(&launcher)
    );
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

/// Opens a session and returns the refusal's message, or `None` when it opened.
async fn open_refusal(rig: &Rig) -> Option<String> {
    rig.supervisor
        .open(rig.params.clone(), &rig.runtime, &CancellationToken::new())
        .await
        .err()
        .map(|error| error.message)
}

#[tokio::test]
async fn a_cursor_without_modes_runs_default_turns_and_refuses_careful_ones() {
    let (launcher, mut rig) = rig(FakeAcpAgent::new().process(), PermissionLevel::Default).await;
    launcher.push(FakeAcpAgent::new().process());
    rig.open().await;
    assert_eq!(
        launcher.live_children(),
        1,
        "expected the first agent to be gone once the second one opened"
    );

    run_turn(&mut rig, "balanced", PermissionLevel::Default).await;
    // The slot of the turn before is released a moment after its last event.
    let mut careful = rig.turn_at("careful", PermissionLevel::ReadOnly).await;
    for attempt in 0..100 {
        if !careful.as_ref().is_err_and(is_busy) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        careful = rig
            .turn_at(&format!("careful-{attempt}"), PermissionLevel::ReadOnly)
            .await;
    }

    assert!(
        careful.is_err(),
        "expected a careful turn to be refused by a Cursor without modes | received: {careful:?}"
    );
    run_turn(&mut rig, "balanced-again", PermissionLevel::Default).await;
    assert_eq!(told(&launcher), ["prompt", "prompt"]);
    rig.close().await;
    fixtures::reaped(&launcher).await;
}

#[tokio::test]
async fn a_careful_chat_does_not_open_on_a_cursor_without_modes() {
    let (launcher, rig) = rig(FakeAcpAgent::new().process(), PermissionLevel::ReadOnly).await;

    let refusal = open_refusal(&rig).await;

    assert!(
        refusal.is_some(),
        "expected a careful open to be refused | received: an open session"
    );
    assert_eq!(launcher.launches().len(), 1, "expected no second attempt");
    fixtures::reaped(&launcher).await;
}

/// The hub refuses the pair before it reaches the runtime; this is what holds if it did not.
#[tokio::test]
async fn full_access_is_refused_at_open_and_in_a_kept_plan_mode_session() {
    let (launcher, mut full) = rig(
        fixtures::cursor_agent().process(),
        PermissionLevel::FullAccess,
    )
    .await;
    assert!(
        open_refusal(&full).await.is_some(),
        "expected full access to be refused at open | received: an open session"
    );
    assert_eq!(launcher.launches().len(), 0, "expected no agent to start");

    full.params.configuration.level = PermissionLevel::ReadOnly;
    full.open().await;
    let turn = full.turn_at("full", PermissionLevel::FullAccess).await;

    assert!(
        turn.is_err(),
        "expected a full-access turn to be refused | received: {turn:?}"
    );
    assert_eq!(told(&launcher), ["mode:plan"]);
    full.close().await;
    fixtures::reaped(&launcher).await;
}

#[test]
fn antigravity_gets_no_mode_because_it_documents_none() {
    assert_eq!(
        map::session_modes(TargetId::Antigravity),
        SessionModeIds::UNKNOWN
    );
}
