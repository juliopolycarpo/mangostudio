//! A stand-in `agy` for the compiled-runtime qualification suite.
//!
//! Like `fake_cursor_agent`, it pipes its real stdio through the SDK's own named fake,
//! `FakeAcpAgent`, so the wire it speaks is the one the SDK's harness is already proven against.
//! Unlike it, the fake is dressed as the Antigravity CLI 1.5.25 as captured live on 2026-12-06:
//!
//! - `initialize` answers the committed capture's `agentCapabilities` verbatim, snake_case
//!   duplicates (`load_session`, `session_capabilities`) included, because the real agent emits
//!   both and the host must tolerate it.
//! - `session/new` advertises the four ACP modes the CLI offers (`default`, `accept-edits`,
//!   `auto`, `plan`) and the model / thinking-level / mode select options.
//! - A turn replays the live update order (`available_commands_update` listing a user skill,
//!   `usage_update`, `session_info_update` with a title, the `pong` text, `usage_update`) and then
//!   asks one permission question before it ends, as the cursor fake does. An allow ends the turn
//!   with `end_turn`; a `session/cancel` ends it `cancelled`. `session/close` answers `{}`.
//! - `--version` prints the bare `1.5.25`.
//!
//! The sign-in state is never read or reproduced: this agent is always signed in, because the
//! product learns a signed-out state only from a vendor's `-32000` answer to `session/new`.
//!
//! Built by `cargo build -p mangostudio-runtime --example fake_antigravity_agent`, in its own
//! invocation: building it alongside the runtime binary would unify the SDK's `testing` feature
//! into the binary under qualification.
//!
//! ```text
//! $ fake_antigravity_agent --version
//! 1.5.25
//! ```

use mango_agent_acp::testing::{Approval, FakeAcpAgent};
use serde_json::{Value, json};

#[path = "support/fake_acp_stdio.rs"]
mod fake_acp_stdio;

/// What `agy --version` prints, and the version discovery is expected to report.
const VERSION: &str = "1.5.25";

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    fake_acp_stdio::run(
        "fake_antigravity_agent",
        VERSION,
        &["agy", "acp"],
        antigravity_agent(),
    )
    .await
}

/// `agentCapabilities` of the committed MEA capture
/// (`fixtures/acp/antigravity/contract/initialize.json`), verbatim.
fn captured_agent_capabilities() -> Value {
    let session_capabilities = json!({
        "resume": {},
        "close": {},
        "load": {},
        "list": {},
        "additionalDirectories": {},
        "fork": {}
    });
    json!({
        "loadSession": true,
        "load_session": true,
        "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
        "sessionCapabilities": session_capabilities,
        "session_capabilities": session_capabilities,
        "auth": { "logout": {} }
    })
}

/// The select options a live `session/new` returned: model and thinking level by category, and
/// the mode select. The values are the ones the CLI offers; the model names are placeholders.
fn captured_config_options() -> Vec<Value> {
    vec![
        json!({
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": "synthetic-model",
            "options": [{ "value": "synthetic-model", "name": "Synthetic model" }]
        }),
        json!({
            "id": "thought_level",
            "name": "Thinking level",
            "category": "thought_level",
            "type": "select",
            "currentValue": "medium",
            "options": [
                { "value": "low", "name": "Low" },
                { "value": "medium", "name": "Medium" },
                { "value": "high", "name": "High" },
                { "value": "xhigh", "name": "Extra high" }
            ]
        }),
        json!({
            "id": "mode",
            "name": "Mode",
            "category": "mode",
            "type": "select",
            "currentValue": "default",
            "options": [
                { "value": "default", "name": "Default" },
                { "value": "accept-edits", "name": "Accept edits" },
                { "value": "auto", "name": "Auto" },
                { "value": "plan", "name": "Plan" }
            ]
        }),
    ]
}

/// The update order of the live `pong` turn.
fn captured_turn_updates() -> Vec<Value> {
    vec![
        json!({
            "sessionUpdate": "available_commands_update",
            "availableCommands": [{
                "name": "synthetic-skill",
                "description": "A user skill the CLI lists as a slash command"
            }]
        }),
        json!({ "sessionUpdate": "usage_update", "used": 0, "size": 1_000_000 }),
        json!({ "sessionUpdate": "session_info_update", "title": "Synthetic ping" }),
        json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "pong" }
        }),
        json!({ "sessionUpdate": "usage_update", "used": 1200, "size": 1_000_000 }),
    ]
}

/// The scripted agent: the capture's surface plus one approval per turn.
fn antigravity_agent() -> FakeAcpAgent {
    FakeAcpAgent::new()
        .with_agent_capabilities(Some(captured_agent_capabilities()))
        .with_modes(["default", "accept-edits", "auto", "plan"])
        .with_config_options(captured_config_options())
        .with_updates(captured_turn_updates())
        .closing_sessions()
        .listing_sessions()
        .printing_version(VERSION)
        .asking_for_approval(Approval::Once)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every fixture value below is replayed to the host, so its shape is the contract.
    #[test]
    fn the_captured_surface_keeps_both_spellings_of_the_session_capabilities() {
        let capabilities = captured_agent_capabilities();
        assert_eq!(
            capabilities["session_capabilities"], capabilities["sessionCapabilities"],
            "expected the snake_case duplicate to equal sessionCapabilities | received {capabilities}"
        );
        assert_eq!(
            (
                capabilities["loadSession"].as_bool(),
                capabilities["load_session"].as_bool()
            ),
            (Some(true), Some(true)),
            "expected both spellings of loadSession | received {capabilities}"
        );
    }

    #[test]
    fn the_scripted_turn_ends_with_the_live_usage_update_after_the_pong() {
        let kinds: Vec<String> = captured_turn_updates()
            .iter()
            .filter_map(|update| update["sessionUpdate"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(
            kinds,
            [
                "available_commands_update",
                "usage_update",
                "session_info_update",
                "agent_message_chunk",
                "usage_update"
            ],
            "expected the live turn's update order | received {kinds:?}"
        );
    }

    #[test]
    fn the_configuration_options_carry_the_model_and_thinking_level_categories() {
        let categories: Vec<String> = captured_config_options()
            .iter()
            .filter_map(|option| option["category"].as_str().map(str::to_owned))
            .collect();
        assert_eq!(
            categories,
            ["model", "thought_level", "mode"],
            "expected model, thought_level and mode selects | received {categories:?}"
        );
    }
}
