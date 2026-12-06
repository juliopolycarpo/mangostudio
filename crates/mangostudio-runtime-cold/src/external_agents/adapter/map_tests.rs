//! Tests for the SDK → wire mapping.
//!
//! Every `Discovery` fixture mirrors the facts one TypeScript adapter test fed
//! its adapter, and builds its permission matrix with the SDK harness's own
//! public builder, so the key table is checked against real SDK verdicts.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use mango_agent_claude::auth::AccountKind;
use mango_agent_claude::permissions::ModeAvailability;
use mango_agent_codex::account::CodexAccount;
use mango_external_agents as sdk;
use mango_external_agents::Harness as _;
use mango_protocol::error::codes;
use serde_json::{Value, json};

use super::*;

// ---------------------------------------------------------------------------
// Named fixtures
// ---------------------------------------------------------------------------

const PROBED_AT_MS: u64 = 1_790_000_000_000;

fn claude_availability(account: Option<AccountKind>) -> ModeAvailability {
    ModeAvailability {
        account_kind: account,
        auto_mode_disabled_by_policy: false,
        accepted_modes: None,
    }
}

/// `survey.capabilities(true)` for a build that advertises its aliases.
fn claude_capabilities() -> sdk::DiscoveredCapabilities {
    sdk::DiscoveredCapabilities::new(sdk::Capabilities {
        structured_streaming: true,
        reasoning_stream: true,
        resume: true,
        cancellation: true,
        usage_reporting: true,
        model_catalog: true,
        ..sdk::Capabilities::none()
    })
}

fn claude_models() -> Vec<sdk::Model> {
    ["fable", "opus", "sonnet"]
        .into_iter()
        .map(|id| sdk::Model {
            reasoning_efforts: vec![sdk::ReasoningEffort {
                id: String::from("low"),
                ..sdk::ReasoningEffort::default()
            }],
            ..sdk::Model::new(id)
        })
        .collect()
}

/// `claude-adapter-lifecycle`: a signed-in subscription on a current build.
fn claude_subscription(availability: ModeAvailability) -> sdk::Discovery {
    sdk::Discovery {
        executable: Some(PathBuf::from("/usr/local/bin/claude")),
        version: Some(String::from("2.1.211 (Claude Code)")),
        gate: sdk::GateVerdict::Usable,
        auth: sdk::AuthState::LoggedIn {
            mode: sdk::AuthMode::Subscription,
        },
        capabilities: claude_capabilities(),
        permission_matrix: mango_agent_claude::permissions::matrix(&availability),
        models: claude_models(),
        configuration_catalog: sdk::ConfigurationCatalog::empty(),
    }
}

fn claude_signed_in_subscription() -> sdk::Discovery {
    claude_subscription(claude_availability(Some(AccountKind::Subscription)))
}

/// `claude-adapter-lifecycle`: "names the version to upgrade to when a flag
/// every turn passes is gone".
fn claude_missing_surface() -> sdk::Discovery {
    sdk::Discovery {
        gate: sdk::GateVerdict::MissingRequiredSurface {
            expected: "the launch flags every turn passes",
            received: "a help text without one of them",
        },
        auth: sdk::AuthState::Unknown,
        capabilities: sdk::DiscoveredCapabilities::none(),
        models: Vec::new(),
        ..claude_signed_in_subscription()
    }
}

/// `codex-adapter`: "reports the version, a minimal account label and the full
/// 2 x 3 matrix".
fn codex_signed_in() -> sdk::Discovery {
    sdk::Discovery {
        executable: Some(PathBuf::from("/usr/local/bin/codex")),
        version: Some(String::from("codex-cli 0.147.0")),
        gate: sdk::GateVerdict::Usable,
        auth: sdk::AuthState::LoggedIn {
            mode: sdk::AuthMode::Subscription,
        },
        capabilities: sdk::DiscoveredCapabilities::new(
            *CodexHarness::new().descriptor().capabilities.capabilities(),
        ),
        permission_matrix: mango_agent_codex::permissions::matrix(),
        models: vec![sdk::Model {
            is_default: true,
            display_name: Some(String::from("GPT-5.6 Sol")),
            ..sdk::Model::new("gpt-5.6-sol")
        }],
        configuration_catalog: sdk::ConfigurationCatalog::empty(),
    }
}

/// `codex-adapter`: "offers nothing selectable for a Codex too old to open a
/// session". The SDK keeps the declared matrix on a refused build.
fn codex_too_old() -> sdk::Discovery {
    sdk::Discovery {
        version: Some(String::from("codex-cli 0.140.0")),
        gate: sdk::GateVerdict::VersionTooOld {
            found: String::from("codex-cli 0.140.0"),
            minimum: String::from(mango_agent_codex::MINIMUM_CODEX_VERSION),
        },
        auth: sdk::AuthState::Unknown,
        capabilities: sdk::DiscoveredCapabilities::none(),
        models: Vec::new(),
        ..codex_signed_in()
    }
}

/// `cursor-adapter`: a current build. ACP discovery reads no auth surface and
/// reports the harness ceiling, so auth is unknown.
fn cursor_current() -> sdk::Discovery {
    let harness = AcpHarness::builtin("cursor").expect("the cursor profile");
    sdk::Discovery {
        executable: Some(PathBuf::from("/usr/local/bin/cursor-agent")),
        version: Some(String::from("2026.08.04-aaa8809")),
        gate: sdk::GateVerdict::Usable,
        auth: sdk::AuthState::Unknown,
        capabilities: sdk::DiscoveredCapabilities::new(
            *harness.descriptor().capabilities.capabilities(),
        ),
        permission_matrix: mango_agent_acp::profile::matrix(&harness.profile().modes),
        models: Vec::new(),
        configuration_catalog: sdk::ConfigurationCatalog::empty(),
    }
}

/// `cursor-adapter`: "names the version to upgrade to when an older build
/// fails its handshake".
fn cursor_too_old() -> sdk::Discovery {
    sdk::Discovery {
        version: Some(String::from("2026.07.16-899851b")),
        gate: sdk::GateVerdict::VersionTooOld {
            found: String::from("2026.07.16-899851b"),
            minimum: String::from("2026.08.04"),
        },
        ..cursor_current()
    }
}

/// `cursor-adapter`: "does not blame the version when a current build fails
/// its handshake".
fn cursor_missing_surface() -> sdk::Discovery {
    sdk::Discovery {
        gate: sdk::GateVerdict::MissingRequiredSurface {
            expected: "an ACP handshake",
            received: "none",
        },
        ..cursor_current()
    }
}

/// `antigravity` on `agy` 1.5.25: a current build. ACP discovery reads no auth surface and the
/// profile reads no keyring, so auth is unknown.
fn antigravity_current() -> sdk::Discovery {
    let harness = AcpHarness::builtin("antigravity").expect("the antigravity profile");
    sdk::Discovery {
        executable: Some(PathBuf::from("/home/synthetic/.local/bin/agy")),
        version: Some(String::from("1.5.25")),
        gate: sdk::GateVerdict::Usable,
        auth: sdk::AuthState::Unknown,
        capabilities: sdk::DiscoveredCapabilities::new(
            *harness.descriptor().capabilities.capabilities(),
        ),
        permission_matrix: mango_agent_acp::profile::matrix(&harness.profile().modes),
        models: Vec::new(),
        configuration_catalog: sdk::ConfigurationCatalog::empty(),
    }
}

/// A current Antigravity build that fails its handshake: not a version problem, so no floor.
fn antigravity_missing_surface() -> sdk::Discovery {
    sdk::Discovery {
        gate: sdk::GateVerdict::MissingRequiredSurface {
            expected: "an ACP handshake",
            received: "none",
        },
        ..antigravity_current()
    }
}

fn describe(target: TargetId, discovery: &sdk::Discovery) -> Value {
    serde_json::to_value(descriptor(target, discovery, None, PROBED_AT_MS)).expect("serializable")
}

fn live() -> Value {
    json!({ "source": "live", "probedAtMs": PROBED_AT_MS, "attempts": 1 })
}

fn cell(level: &str, routing: &str, supported: bool, unattended: bool) -> Value {
    json!({ "level": level, "routing": routing, "supported": supported, "unattended": unattended })
}

fn with(mut value: Value, extra: Value) -> Value {
    let (Value::Object(target), Value::Object(extra)) = (&mut value, extra) else {
        panic!("expected two objects");
    };
    target.extend(extra);
    value
}

fn no_capabilities() -> Value {
    serde_json::to_value(wire::Capabilities::default()).expect("serializable")
}

// ---------------------------------------------------------------------------
// Harnesses
// ---------------------------------------------------------------------------

#[test]
fn each_target_gets_its_own_harness_id_and_profile() {
    let pinned = [
        (TargetId::Claude, "claude", None),
        (TargetId::Codex, "codex", None),
        (TargetId::Cursor, "acp:cursor", Some("cursor")),
        (
            TargetId::Antigravity,
            "acp:antigravity",
            Some("antigravity"),
        ),
    ];
    for (target, id, profile) in pinned {
        let harness = harness_for(target, None);
        let received = harness.descriptor().id();
        assert_eq!(
            received.as_str(),
            id,
            "expected {target:?} to register as {id} | received {received}"
        );
        assert_eq!(
            harness_id(target),
            *received,
            "expected harness_id({target:?}) to match"
        );
        assert_eq!(
            received
                .acp_profile()
                .map(|profile| profile.to_string())
                .as_deref(),
            profile,
            "expected {target:?}'s ACP profile to be {profile:?}"
        );
    }
}

#[test]
fn the_registry_exposes_exactly_the_four_product_targets() {
    let registry = product_harnesses().expect("four distinct ids");
    let ids: Vec<String> = registry
        .ids()
        .into_iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        ids,
        ["acp:antigravity", "acp:cursor", "claude", "codex"],
        "expected only product targets"
    );
    for unreachable in ["acp:grok", "acp:opencode", "acp:gemini", "acp:codex", "acp"] {
        let id = sdk::HarnessId::new(unreachable).expect("a valid id");
        assert!(
            registry.get(&id).is_none(),
            "expected {unreachable} to be unreachable | received a registered harness"
        );
    }
}

#[test]
fn cursor_launches_cursor_agent_not_the_shared_agent_alias() {
    let harness = AcpHarness::builtin("cursor").expect("the cursor profile");
    let default = sdk::ExecutablePath::default();
    let argv = harness.profile().resolved_argv(&default);
    let version = harness.profile().resolved_version_argv(&default);
    assert_eq!(
        argv,
        ["cursor-agent", "acp"],
        "expected cursor-agent in ACP mode"
    );
    assert_eq!(version.first().map(String::as_str), Some("cursor-agent"));
    assert_eq!(
        harness.profile().login_hint.as_deref(),
        Some(login_command(TargetId::Cursor)),
        "expected the product's login constant to be the profile's own hint"
    );
}

#[test]
fn antigravity_launches_agy_acp_and_nothing_wider() {
    let harness = AcpHarness::builtin("antigravity").expect("the antigravity profile");
    let default = sdk::ExecutablePath::default();
    let argv = harness.profile().resolved_argv(&default);
    let version = harness.profile().resolved_version_argv(&default);
    // Terms clause 6 permits the unmodified CLI over its documented ACP launch only: no flag may
    // ride along, least of all one that skips permission prompts.
    assert_eq!(
        argv,
        ["agy", "acp"],
        "expected exactly `agy acp` | received {argv:?}"
    );
    assert_eq!(
        version,
        ["agy", "--version"],
        "expected the bare version probe | received {version:?}"
    );
    assert_eq!(
        harness.profile().login_hint.as_deref(),
        Some(login_command(TargetId::Antigravity)),
        "expected the product's login constant to be the profile's own hint"
    );
    assert_eq!(
        login_command(TargetId::Antigravity),
        "agy acp --login",
        "expected the documented sign-in command"
    );
}

#[test]
fn antigravity_forwards_no_credential_or_relocation_environment() {
    let harness = AcpHarness::builtin("antigravity").expect("the antigravity profile");
    let forwarded = harness.profile().vendor_environment_keys;
    assert!(
        forwarded.is_empty(),
        "expected no environment key forwarded to agy (no API key, ADC or home relocation) | received {forwarded:?}"
    );
}

#[test]
fn acp_profile_names_one_profile_per_acp_target_and_none_for_the_others() {
    let received = TargetId::ALL.map(|target| (target.as_str(), acp_profile(target)));
    assert_eq!(
        received,
        [
            ("codex", None),
            ("cursor", Some("cursor")),
            ("claude", None),
            ("antigravity", Some("antigravity")),
        ],
        "expected the ACP profile per target | received {received:?}"
    );
}

#[test]
fn a_resolved_executable_replaces_the_program_name() {
    let path = PathBuf::from("/opt/tools/cursor-agent");
    let harness = AcpHarness::builtin("cursor")
        .expect("the cursor profile")
        .with_executable(sdk::ExecutablePath::resolved(path.clone()));
    let argv = harness
        .profile()
        .resolved_argv(&sdk::ExecutablePath::resolved(path));
    assert_eq!(argv, ["/opt/tools/cursor-agent", "acp"]);
    // Each target accepts a path without changing which harness it is.
    for target in TargetId::ALL {
        let with_path = harness_for(target, Some(PathBuf::from("/opt/bin/agent")));
        assert_eq!(with_path.descriptor().id(), &harness_id(target));
    }
}

// ---------------------------------------------------------------------------
// Descriptors, per vendor
// ---------------------------------------------------------------------------

/// A CLI the operating system refused to start is installed and nothing else is known. The report
/// says why with the one code the hub turns into the `launch-refused` reason; the descriptor carries
/// no unavailable reason of its own, because a released hub rejects a reason literal it does not
/// know and, with it, the whole discover result.
#[test]
fn a_refused_launch_is_installed_undetermined_and_names_itself_in_the_discovery_report() {
    for (target, login) in [
        (TargetId::Claude, "claude auth login"),
        (TargetId::Codex, "codex login"),
        (TargetId::Cursor, "cursor-agent login"),
        (TargetId::Antigravity, "agy acp --login"),
    ] {
        let received = serde_json::to_value(launch_refused(target, PROBED_AT_MS))
            .expect("the descriptor serializes");
        let expected = json!({
            "targetId": target.as_str(),
            "installed": true,
            "discoveryState": "undetermined",
            "authState": "unknown",
            "loginCommand": login,
            "capabilities": no_capabilities(),
            "supportedConfigurations": [],
            "discovery": with(live(), json!({ "failureCode": "launch-refused" })),
        });
        assert_eq!(
            received, expected,
            "{target:?} launch-refused descriptor drifted"
        );
    }
}

/// The code the report carries is the one `strings.json` shares with the hub, not a second spelling.
#[test]
fn the_refused_launch_code_is_the_shared_contract_constant() {
    let received = serde_json::to_value(launch_refused(TargetId::Codex, PROBED_AT_MS))
        .expect("the descriptor serializes");
    assert_eq!(
        received["discovery"]["failureCode"],
        mangostudio_runtime_contract::errors::EXTERNAL_AGENT_DISCOVERY_LAUNCH_REFUSED_CODE
    );
}

/// Every other descriptor stays free of a failure code, so the hub reads none as a refusal.
#[test]
fn only_a_refused_launch_carries_a_discovery_failure_code() {
    for (target, discovery) in [
        (TargetId::Claude, sdk::Discovery::not_installed()),
        (TargetId::Claude, claude_signed_in_subscription()),
        (TargetId::Codex, codex_too_old()),
        (TargetId::Cursor, cursor_current()),
        (TargetId::Antigravity, antigravity_current()),
    ] {
        let received = describe(target, &discovery);
        assert!(
            received["discovery"].get("failureCode").is_none(),
            "expected no failureCode on {target:?} | received {received}"
        );
    }
}

/// A released hub validates the whole discover result against its own closed schema. The refused
/// descriptor has to pass that schema, or one refused CLI would cost that hub every target's answer.
#[test]
fn a_refused_launch_answers_the_released_hubs_discovery_contract() {
    let released: Value = serde_json::from_str(include_str!(
        "../../../../mangostudio-runtime/tests/fixtures/external-agents/discover-result-before-state.json"
    ))
    .expect("the historical result schema is JSON");
    let validator = jsonschema::validator_for(&released).expect("a valid JSON Schema");
    let result = serde_json::to_value(wire::DiscoverResult {
        descriptors: vec![launch_refused(TargetId::Claude, PROBED_AT_MS)],
    })
    .expect("the result serializes");
    let errors: Vec<String> = validator
        .iter_errors(&result)
        .map(|error| error.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "expected the released hub's schema to accept a launch-refused descriptor | received {errors:?}"
    );
}

/// An inconclusive gate remains tryable but must not promise a determined discovery.
#[test]
fn unknown_discovery_is_undetermined_without_an_unavailable_reason() {
    let mut discovery = claude_signed_in_subscription();
    discovery.gate = sdk::GateVerdict::Unknown;
    let received = describe(TargetId::Claude, &discovery);
    assert_eq!(received["discoveryState"], "undetermined");
    assert!(received.get("unavailableReason").is_none());
    assert_eq!(received["authState"], "signed-in");
    assert_eq!(received["supportedConfigurations"][2]["supported"], true);
}

/// Missing and empty versions give no visible label and no false discovery certainty.
#[test]
fn an_installed_target_without_a_version_is_undetermined() {
    for version in [None, Some(String::new()), Some(String::from("   "))] {
        let mut discovery = claude_signed_in_subscription();
        discovery.version = version;
        let received = describe(TargetId::Claude, &discovery);
        assert_eq!(received["discoveryState"], "undetermined");
        assert!(received.get("version").is_none());
        assert!(received.get("unavailableReason").is_none());
    }
}

/// An installed CLI's captured help is cut off by a controlled line-reader error.
struct CutOffClaudeProbe {
    launches: sdk::testing::FakeLauncher,
}

#[async_trait::async_trait]
impl sdk::ProcessLauncher for CutOffClaudeProbe {
    async fn spawn(&self, spec: sdk::LaunchSpec) -> sdk::Result<sdk::ManagedProcess> {
        let lines = if spec.argv.iter().any(|arg| arg == "--help") {
            let help = mango_agent_claude::testing::HELP_WITH_JSON_SCHEMA;
            let cut_at = help
                .lines()
                .position(|line| line.trim_start().starts_with("--permission-prompts"))
                .expect("expected the recorded help to declare --permission-prompts");
            let mut lines: Vec<String> = help.lines().map(String::from).collect();
            lines.insert(cut_at, "x".repeat(8192));
            lines
        } else if spec.argv.iter().any(|arg| arg == "--version") {
            vec![String::from("2.1.270 (Claude Code)")]
        } else {
            vec![String::from(
                r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}"#,
            )]
        };
        self.launches
            .push(sdk::testing::FakeProcess::transcript(lines));
        self.launches.spawn(spec).await
    }
}

/// A cut-off probe keeps SDK uncertainty and an installed target that may still be tried.
#[tokio::test]
async fn a_cut_off_claude_probe_is_undetermined_without_a_version_refusal() {
    let launcher = std::sync::Arc::new(CutOffClaudeProbe {
        launches: sdk::testing::FakeLauncher::new(),
    });
    let host = sdk::HostContext::builder()
        .launcher(launcher.clone())
        .cwd(std::env::temp_dir())
        .environment(sdk::EnvSource::from_pairs(
            std::iter::empty::<(&str, &str)>(),
        ))
        .client_info("mangostudio-discovery-test", "1.0")
        .limits(sdk::Limits {
            line: sdk::LineLimits {
                max_line_bytes: 4096,
                max_buffered_bytes: 8192,
            },
            ..sdk::Limits::default()
        })
        .build()
        .expect("expected the authorized fake host");
    let discovery = mango_agent_claude::ClaudeHarness::new()
        .discover(&host)
        .await
        .expect("expected a bounded discovery answer");
    assert_eq!(
        discovery.gate,
        sdk::GateVerdict::Unknown,
        "expected incomplete help to be inconclusive"
    );
    let received = describe(TargetId::Claude, &discovery);
    assert_eq!(received["discoveryState"], "undetermined");
    assert_eq!(received["installed"], true);
    assert_eq!(received["version"], "2.1.270 (Claude Code)");
    assert!(received.get("unavailableReason").is_none());
    assert_eq!(received["supportedConfigurations"][2]["supported"], true);
    assert_eq!(launcher.launches.live_children(), 0);
}

#[test]
fn claude_signed_in_subscription_descriptor() {
    let received = describe(TargetId::Claude, &claude_signed_in_subscription());
    let models: Vec<Value> = ["fable", "opus", "sonnet"]
        .into_iter()
        .map(|id| json!({ "id": id, "supportedReasoningEfforts": [{ "id": "low" }] }))
        .collect();
    let expected = json!({
        "targetId": "claude",
        "installed": true,
        "discoveryState": "determined",
        "version": "2.1.211 (Claude Code)",
        "authState": "signed-in",
        "capabilities": {
            "structuredStreaming": true, "reasoningStream": true, "interactiveApprovals": false,
            "resume": true, "modelCatalog": true, "images": false, "usageReporting": true,
            "cancellation": true, "steering": false, "sessionListing": false,
            "nativeReview": false, "accountUsage": false
        },
        "supportedConfigurations": [
            with(cell("read-only", "user", true, false), json!({ "vendorId": "plan" })),
            with(cell("read-only", "auto-review", false, true), json!({
                "unsupportedReasonKey": "externalAgents.unsupported.claudeReadOnlyHasNoReviewer"
            })),
            with(cell("default", "user", true, false), json!({ "vendorId": "default" })),
            with(cell("default", "auto-review", true, true), json!({ "vendorId": "auto" })),
            with(cell("full-access", "user", true, true), json!({ "vendorId": "bypassPermissions" })),
            with(cell("full-access", "auto-review", false, true), json!({
                "unsupportedReasonKey": "externalAgents.unsupported.claudeFullAccessHasNoReviewer"
            })),
        ],
        "models": models,
        "account": { "label": "Claude account" },
        "discovery": live(),
    });
    assert_eq!(received, expected, "claude subscription descriptor drifted");
}

#[test]
fn claude_refuses_auto_with_the_reason_the_account_gives() {
    let cases = [
        (
            claude_availability(Some(AccountKind::ApiKey)),
            "externalAgents.unsupported.claudeAutoNeedsSubscription",
        ),
        (
            claude_availability(Some(AccountKind::CloudProvider)),
            "externalAgents.unsupported.claudeAutoNeedsSubscription",
        ),
        (
            ModeAvailability {
                auto_mode_disabled_by_policy: true,
                ..claude_availability(Some(AccountKind::Subscription))
            },
            "externalAgents.unsupported.claudeAutoDisabledByPolicy",
        ),
        (
            claude_availability(None),
            "externalAgents.unsupported.claudeAutoUnverified",
        ),
    ];
    for (availability, key) in cases {
        let received = describe(TargetId::Claude, &claude_subscription(availability));
        let auto = &received["supportedConfigurations"][3];
        assert_eq!(
            auto,
            &with(
                cell("default", "auto-review", false, true),
                json!({
                    "unsupportedReasonKey": key, "vendorId": "auto"
                })
            ),
            "expected default/auto-review refused with {key}"
        );
    }
}

#[test]
fn claude_refuses_a_mode_the_build_does_not_list() {
    let availability = ModeAvailability {
        accepted_modes: Some(BTreeSet::from([
            String::from("plan"),
            String::from("bypassPermissions"),
        ])),
        ..claude_availability(Some(AccountKind::Subscription))
    };
    let received = describe(TargetId::Claude, &claude_subscription(availability));
    let cells = &received["supportedConfigurations"];
    assert_eq!(
        cells[2],
        with(
            cell("default", "user", false, false),
            json!({
                "unsupportedReasonKey": "externalAgents.unsupported.claudeModeMissing",
                "vendorId": "default"
            })
        )
    );
    assert_eq!(cells[0]["supported"], true, "expected read-only/user kept");
    assert_eq!(
        cells[4]["supported"], true,
        "expected full-access/user kept"
    );
    assert!(
        received.get("unavailableReason").is_none(),
        "expected the target kept"
    );
}

#[test]
fn claude_missing_surface_names_the_version_to_upgrade_to() {
    let received = describe(TargetId::Claude, &claude_missing_surface());
    let key = json!({ "unsupportedReasonKey": "externalAgents.unsupported.claudeVersionTooOld" });
    let expected = json!({
        "targetId": "claude",
        "installed": true,
        "discoveryState": "determined",
        "version": "2.1.211 (Claude Code)",
        "requiredVersion": "2.1.211",
        "authState": "unknown",
        "capabilities": no_capabilities(),
        "supportedConfigurations": [
            with(cell("read-only", "user", false, false), key.clone()),
            with(cell("read-only", "auto-review", false, true), key.clone()),
            with(cell("default", "user", false, false), key.clone()),
            with(cell("default", "auto-review", false, true), key.clone()),
            with(cell("full-access", "user", false, true), key.clone()),
            with(cell("full-access", "auto-review", false, true), key),
        ],
        "unavailableReason": "version-unsupported",
        "remedy": { "kind": "update" },
        "discovery": live(),
    });
    assert_eq!(
        received, expected,
        "claude refused-build descriptor drifted"
    );
}

#[test]
fn claude_signed_out_offers_the_vendor_hint_and_sign_in() {
    let discovery = sdk::Discovery {
        auth: sdk::AuthState::LoggedOut {
            login_hint: String::from("claude auth login"),
        },
        ..claude_signed_in_subscription()
    };
    let received = describe(TargetId::Claude, &discovery);
    assert_eq!(received["authState"], "signed-out");
    assert_eq!(received["loginCommand"], "claude auth login");
    assert_eq!(received["unavailableReason"], "signed-out");
    assert_eq!(
        received["remedy"],
        json!({ "kind": "sign-in", "command": "claude auth login" })
    );
    assert!(
        received.get("account").is_none(),
        "expected no account when signed out"
    );
}

#[test]
fn an_unknown_auth_state_still_offers_the_login_command() {
    let discovery = sdk::Discovery {
        auth: sdk::AuthState::Unknown,
        ..claude_signed_in_subscription()
    };
    let received = describe(TargetId::Claude, &discovery);
    assert_eq!(received["authState"], "unknown");
    assert_eq!(received["loginCommand"], "claude auth login");
    assert!(
        received.get("remedy").is_none(),
        "expected no remedy for an unknown state"
    );
}

#[test]
fn codex_signed_in_descriptor() {
    let received = describe(TargetId::Codex, &codex_signed_in());
    let vendor = |level: &str, routing: &str| {
        let sdk_level = match level {
            "read-only" => sdk::PermissionLevel::ReadOnly,
            "default" => sdk::PermissionLevel::Default,
            _ => sdk::PermissionLevel::FullAccess,
        };
        let sdk_routing = if routing == "user" {
            sdk::ApprovalRouting::User
        } else {
            sdk::ApprovalRouting::AutoReview
        };
        let unattended = level == "full-access" || routing == "auto-review";
        with(
            cell(level, routing, true, unattended),
            json!({
                "vendorId": mango_agent_codex::permissions::VendorConfiguration::for_pair(
                    sdk_level, sdk_routing,
                ).vendor_id()
            }),
        )
    };
    let expected = json!({
        "targetId": "codex",
        "installed": true,
        "discoveryState": "determined",
        "version": "codex-cli 0.147.0",
        "authState": "signed-in",
        "capabilities": {
            "structuredStreaming": true, "reasoningStream": true, "interactiveApprovals": true,
            "resume": true, "modelCatalog": true, "images": true, "usageReporting": true,
            "cancellation": true, "steering": true, "sessionListing": true,
            "nativeReview": true, "accountUsage": true
        },
        "supportedConfigurations": [
            vendor("read-only", "user"), vendor("read-only", "auto-review"),
            vendor("default", "user"), vendor("default", "auto-review"),
            vendor("full-access", "user"), vendor("full-access", "auto-review"),
        ],
        "models": [{ "id": "gpt-5.6-sol", "displayName": "GPT-5.6 Sol", "isDefault": true }],
        "account": { "label": "ChatGPT" },
        "discovery": live(),
    });
    assert_eq!(received, expected, "codex signed-in descriptor drifted");
    assert_eq!(
        received["supportedConfigurations"][2]["vendorId"], "workspace-write/on-request/user",
        "expected the SDK's own vendor id for default/user"
    );
}

#[test]
fn codex_account_labels_never_carry_an_identity() {
    let cases = [
        (sdk::AuthMode::Subscription, "ChatGPT"),
        (sdk::AuthMode::ApiKey, "API key"),
        (
            sdk::AuthMode::Other(String::from("amazon-bedrock")),
            "Amazon Bedrock",
        ),
        // SDK 0.8 reports a GCP sign-in as this mode (0.7 read it as `Unknown`). It has no label of
        // its own here, so it shows the generic one.
        (sdk::AuthMode::Other(String::from("gcp")), "Signed in"),
        (
            sdk::AuthMode::Other(String::from("someone@example.com")),
            "Signed in",
        ),
    ];
    for (mode, label) in cases {
        let discovery = sdk::Discovery {
            auth: sdk::AuthState::LoggedIn { mode },
            ..codex_signed_in()
        };
        let received = describe(TargetId::Codex, &discovery);
        assert_eq!(received["account"], json!({ "label": label }));
        assert!(
            !received.to_string().contains("someone@example.com"),
            "expected no raw identity on the wire"
        );
    }
}

#[test]
fn codex_too_old_offers_nothing_selectable() {
    let received = describe(TargetId::Codex, &codex_too_old());
    let refused = |level: &str, routing: &str, vendor: &str| {
        let unattended = level == "full-access" || routing == "auto-review";
        with(
            cell(level, routing, false, unattended),
            json!({
                "unsupportedReasonKey": "externalAgents.unsupported.codexVersionTooOld",
                "vendorId": vendor,
            }),
        )
    };
    let expected = json!({
        "targetId": "codex",
        "installed": true,
        "discoveryState": "determined",
        "version": "codex-cli 0.140.0",
        "requiredVersion": mango_agent_codex::MINIMUM_CODEX_VERSION,
        "authState": "unknown",
        "capabilities": no_capabilities(),
        "supportedConfigurations": [
            refused("read-only", "user", "read-only/never/user"),
            refused("read-only", "auto-review", "read-only/never/auto_review"),
            refused("default", "user", "workspace-write/on-request/user"),
            refused("default", "auto-review", "workspace-write/on-request/auto_review"),
            refused("full-access", "user", "danger-full-access/never/user"),
            refused("full-access", "auto-review", "danger-full-access/never/auto_review"),
        ],
        "unavailableReason": "version-unsupported",
        "remedy": { "kind": "update" },
        "discovery": live(),
    });
    assert_eq!(received, expected, "codex refused-build descriptor drifted");
}

#[test]
fn not_installed_matches_each_typescript_adapter() {
    for (target, login) in [
        (TargetId::Claude, "claude auth login"),
        (TargetId::Codex, "codex login"),
        (TargetId::Cursor, "cursor-agent login"),
        (TargetId::Antigravity, "agy acp --login"),
    ] {
        let received = describe(target, &sdk::Discovery::not_installed());
        let expected = json!({
            "targetId": target.as_str(),
            "installed": false,
            "discoveryState": "determined",
            "authState": "unknown",
            "loginCommand": login,
            "capabilities": no_capabilities(),
            "supportedConfigurations": [],
            "unavailableReason": "not-installed",
            "remedy": { "kind": "install" },
            "discovery": live(),
        });
        assert_eq!(
            received, expected,
            "{target:?} not-installed descriptor drifted"
        );
    }
}

#[test]
fn cursor_current_descriptor_refuses_auto_review_and_full_access() {
    let received = describe(TargetId::Cursor, &cursor_current());
    let no_auto =
        json!({ "unsupportedReasonKey": "externalAgents.unsupported.cursorNoAutoReview" });
    let expected = json!({
        "targetId": "cursor",
        "installed": true,
        "discoveryState": "determined",
        "version": "2026.08.04-aaa8809",
        "authState": "unknown",
        "loginCommand": "cursor-agent login",
        "capabilities": {
            "structuredStreaming": true, "reasoningStream": true, "interactiveApprovals": true,
            "resume": true, "modelCatalog": false, "images": true, "usageReporting": true,
            "cancellation": true, "steering": false, "sessionListing": true,
            "nativeReview": false, "accountUsage": false
        },
        "supportedConfigurations": [
            cell("read-only", "user", true, false),
            with(cell("read-only", "auto-review", false, true), no_auto.clone()),
            cell("default", "user", true, false),
            with(cell("default", "auto-review", false, true), no_auto.clone()),
            with(cell("full-access", "user", false, true), json!({
                "unsupportedReasonKey": "externalAgents.unsupported.cursorNoFullAccess"
            })),
            with(cell("full-access", "auto-review", false, true), no_auto),
        ],
        "discovery": live(),
    });
    assert_eq!(received, expected, "cursor current descriptor drifted");
}

#[test]
fn cursor_too_old_names_the_version_and_keeps_its_login_command() {
    let received = describe(TargetId::Cursor, &cursor_too_old());
    assert_eq!(received["unavailableReason"], "version-unsupported");
    assert_eq!(received["requiredVersion"], "2026.08.04");
    assert_eq!(received["loginCommand"], "cursor-agent login");
    assert_eq!(received["capabilities"], no_capabilities());
    for entry in received["supportedConfigurations"]
        .as_array()
        .expect("cells")
    {
        assert_eq!(
            entry["unsupportedReasonKey"], "externalAgents.unsupported.cursorVersionTooOld",
            "expected every cell refused for the version | received {entry}"
        );
    }
}

#[test]
fn cursor_missing_surface_does_not_blame_the_version() {
    let received = describe(TargetId::Cursor, &cursor_missing_surface());
    assert!(
        received.get("unavailableReason").is_none(),
        "expected no version claim"
    );
    assert!(
        received.get("requiredVersion").is_none(),
        "expected no floor named"
    );
    assert!(
        received.get("remedy").is_none(),
        "expected no update remedy"
    );
    for entry in received["supportedConfigurations"]
        .as_array()
        .expect("cells")
    {
        assert_eq!(entry["supported"], false);
        assert_eq!(
            entry["unsupportedReasonKey"], "externalAgents.unsupported.cursorAcpUnavailable",
            "expected every cell refused for the handshake | received {entry}"
        );
    }
}

#[test]
fn antigravity_current_descriptor_refuses_auto_review_and_full_access() {
    let received = describe(TargetId::Antigravity, &antigravity_current());
    let no_auto =
        json!({ "unsupportedReasonKey": "externalAgents.unsupported.antigravityNoAutoReview" });
    let expected = json!({
        "targetId": "antigravity",
        "installed": true,
        "discoveryState": "determined",
        "version": "1.5.25",
        "authState": "unknown",
        "loginCommand": "agy acp --login",
        "capabilities": received["capabilities"],
        "supportedConfigurations": [
            cell("read-only", "user", true, false),
            with(cell("read-only", "auto-review", false, true), no_auto.clone()),
            cell("default", "user", true, false),
            with(cell("default", "auto-review", false, true), no_auto.clone()),
            with(cell("full-access", "user", false, true), json!({
                "unsupportedReasonKey": "externalAgents.unsupported.antigravityNoFullAccess"
            })),
            with(cell("full-access", "auto-review", false, true), no_auto),
        ],
        "discovery": live(),
    });
    assert_eq!(received, expected, "antigravity current descriptor drifted");
    // A signed-out verdict is the vendor's to give at `session/new`, never this probe's.
    assert!(
        received.get("unavailableReason").is_none() && received.get("remedy").is_none(),
        "expected no sign-in verdict from discovery | received {received}"
    );
}

#[test]
fn antigravity_missing_surface_does_not_blame_the_version() {
    let received = describe(TargetId::Antigravity, &antigravity_missing_surface());
    for absent in ["unavailableReason", "requiredVersion", "remedy"] {
        assert!(
            received.get(absent).is_none(),
            "expected no {absent} on an Antigravity handshake failure | received {received}"
        );
    }
    for entry in received["supportedConfigurations"]
        .as_array()
        .expect("cells")
    {
        assert_eq!(
            (
                entry["supported"].as_bool(),
                entry["unsupportedReasonKey"].as_str()
            ),
            (
                Some(false),
                Some("externalAgents.unsupported.antigravityAcpUnavailable")
            ),
            "expected every cell refused for the handshake | received {entry}"
        );
    }
}

#[test]
fn antigravity_signed_in_account_is_labelled_google() {
    let discovery = sdk::Discovery {
        auth: sdk::AuthState::LoggedIn {
            mode: sdk::AuthMode::Subscription,
        },
        ..antigravity_current()
    };
    let received = describe(TargetId::Antigravity, &discovery);
    assert_eq!(
        received["account"]["label"], "Google",
        "expected the vendor label and no identity | received {}",
        received["account"]
    );
}

// ---------------------------------------------------------------------------
// The key table
// ---------------------------------------------------------------------------

fn reasons() -> [sdk::UnsupportedReason; 5] {
    [
        sdk::UnsupportedReason::NotOfferedByVendor,
        sdk::UnsupportedReason::RequiresAccountUpgrade,
        sdk::UnsupportedReason::RequiresNewerVersion,
        sdk::UnsupportedReason::UnattendedNotPermitted,
        sdk::UnsupportedReason::Other(String::from("anything")),
    ]
}

fn reason_name(reason: &sdk::UnsupportedReason) -> &'static str {
    match reason {
        sdk::UnsupportedReason::NotOfferedByVendor => "not-offered",
        sdk::UnsupportedReason::RequiresAccountUpgrade => "account-upgrade",
        sdk::UnsupportedReason::RequiresNewerVersion => "newer-version",
        sdk::UnsupportedReason::UnattendedNotPermitted => "unattended",
        _ => "other",
    }
}

/// Every cell of the table that carries a key. Everything else carries none.
const KEY_TABLE: &[(&str, &str, &str, &str, &str)] = &[
    (
        "claude",
        "read-only",
        "user",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "claude",
        "read-only",
        "auto-review",
        "not-offered",
        "claudeReadOnlyHasNoReviewer",
    ),
    (
        "claude",
        "read-only",
        "auto-review",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "claude",
        "default",
        "user",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "claude",
        "default",
        "auto-review",
        "not-offered",
        "claudeAutoUnverified",
    ),
    (
        "claude",
        "default",
        "auto-review",
        "account-upgrade",
        "claudeAutoNeedsSubscription",
    ),
    (
        "claude",
        "default",
        "auto-review",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "claude",
        "default",
        "auto-review",
        "unattended",
        "claudeAutoDisabledByPolicy",
    ),
    (
        "claude",
        "default",
        "auto-review",
        "other",
        "claudeAutoUnverified",
    ),
    (
        "claude",
        "full-access",
        "user",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "claude",
        "full-access",
        "auto-review",
        "not-offered",
        "claudeFullAccessHasNoReviewer",
    ),
    (
        "claude",
        "full-access",
        "auto-review",
        "newer-version",
        "claudeModeMissing",
    ),
    (
        "cursor",
        "read-only",
        "auto-review",
        "not-offered",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "read-only",
        "auto-review",
        "account-upgrade",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "read-only",
        "auto-review",
        "newer-version",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "read-only",
        "auto-review",
        "unattended",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "read-only",
        "auto-review",
        "other",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "default",
        "auto-review",
        "not-offered",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "default",
        "auto-review",
        "account-upgrade",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "default",
        "auto-review",
        "newer-version",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "default",
        "auto-review",
        "unattended",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "default",
        "auto-review",
        "other",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "full-access",
        "user",
        "not-offered",
        "cursorNoFullAccess",
    ),
    (
        "cursor",
        "full-access",
        "auto-review",
        "not-offered",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "full-access",
        "auto-review",
        "account-upgrade",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "full-access",
        "auto-review",
        "newer-version",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "full-access",
        "auto-review",
        "unattended",
        "cursorNoAutoReview",
    ),
    (
        "cursor",
        "full-access",
        "auto-review",
        "other",
        "cursorNoAutoReview",
    ),
    (
        "antigravity",
        "read-only",
        "auto-review",
        "not-offered",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "read-only",
        "auto-review",
        "account-upgrade",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "read-only",
        "auto-review",
        "newer-version",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "read-only",
        "auto-review",
        "unattended",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "read-only",
        "auto-review",
        "other",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "default",
        "auto-review",
        "not-offered",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "default",
        "auto-review",
        "account-upgrade",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "default",
        "auto-review",
        "newer-version",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "default",
        "auto-review",
        "unattended",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "default",
        "auto-review",
        "other",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "full-access",
        "user",
        "not-offered",
        "antigravityNoFullAccess",
    ),
    (
        "antigravity",
        "full-access",
        "auto-review",
        "not-offered",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "full-access",
        "auto-review",
        "account-upgrade",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "full-access",
        "auto-review",
        "newer-version",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "full-access",
        "auto-review",
        "unattended",
        "antigravityNoAutoReview",
    ),
    (
        "antigravity",
        "full-access",
        "auto-review",
        "other",
        "antigravityNoAutoReview",
    ),
];

fn wire_level(level: sdk::PermissionLevel) -> &'static str {
    match level {
        sdk::PermissionLevel::ReadOnly => "read-only",
        sdk::PermissionLevel::Default => "default",
        sdk::PermissionLevel::FullAccess => "full-access",
    }
}

fn wire_routing(routing: sdk::ApprovalRouting) -> &'static str {
    match routing {
        sdk::ApprovalRouting::User => "user",
        sdk::ApprovalRouting::AutoReview => "auto-review",
    }
}

#[test]
fn the_permission_key_table_is_pinned_cell_by_cell() {
    let mut mismatches = Vec::new();
    for target in TargetId::ALL {
        for level in sdk::PermissionLevel::ALL {
            for routing in sdk::ApprovalRouting::ALL {
                for reason in reasons() {
                    let facts = (
                        target.as_str(),
                        wire_level(level),
                        wire_routing(routing),
                        reason_name(&reason),
                    );
                    let expected = KEY_TABLE
                        .iter()
                        .find(|row| (row.0, row.1, row.2, row.3) == facts)
                        .map(|row| format!("externalAgents.unsupported.{}", row.4));
                    let received =
                        unsupported_reason_key(target, level, routing, &reason).map(str::to_owned);
                    if expected != received {
                        mismatches.push(format!(
                            "{facts:?}: expected {expected:?} | received {received:?}"
                        ));
                    }
                }
            }
        }
    }
    assert!(
        mismatches.is_empty(),
        "key table drifted:\n{}",
        mismatches.join("\n")
    );
}

#[test]
fn every_key_in_the_table_is_one_the_frontend_ships() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../apps/shared/src/i18n/en.ts"
    );
    let catalog = std::fs::read_to_string(path).unwrap_or_else(|error| {
        panic!("expected the English catalog at {path} | received {error}")
    });
    let gate_keys = [
        keys::CLAUDE_VERSION_TOO_OLD,
        keys::CODEX_VERSION_TOO_OLD,
        keys::CURSOR_VERSION_TOO_OLD,
        keys::CURSOR_ACP_UNAVAILABLE,
        keys::ANTIGRAVITY_VERSION_TOO_OLD,
        keys::ANTIGRAVITY_ACP_UNAVAILABLE,
    ];
    let leaves = KEY_TABLE.iter().map(|row| row.4).chain(
        gate_keys
            .iter()
            .map(|key| key.trim_start_matches("externalAgents.unsupported.")),
    );
    for leaf in leaves {
        assert!(
            catalog.contains(&format!("      {leaf}:")),
            "expected i18n key externalAgents.unsupported.{leaf} in {path}"
        );
    }
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

type Flip = fn(&mut sdk::Capabilities);

const WIRE_FLAGS: [(&str, Flip); 12] = [
    ("structuredStreaming", |c| c.structured_streaming = true),
    ("reasoningStream", |c| c.reasoning_stream = true),
    ("interactiveApprovals", |c| c.interactive_approvals = true),
    ("resume", |c| c.resume = true),
    ("modelCatalog", |c| c.model_catalog = true),
    ("images", |c| c.images = true),
    ("usageReporting", |c| c.usage_reporting = true),
    ("cancellation", |c| c.cancellation = true),
    ("steering", |c| c.steering = true),
    ("sessionListing", |c| c.session_listing = true),
    ("nativeReview", |c| c.native_review = true),
    ("accountUsage", |c| c.account_usage = true),
];

const SDK_ONLY_FLAGS: [(&str, Flip); 5] = [
    ("questions", |c| c.questions = true),
    ("configurationCatalog", |c| c.configuration_catalog = true),
    ("sessionConfiguration", |c| c.session_configuration = true),
    ("mcpPassthrough", |c| c.mcp_passthrough = true),
    ("configuration", |c| c.configuration = true),
];

fn true_flags(flags: wire::Capabilities) -> Vec<String> {
    let Value::Object(map) = serde_json::to_value(flags).expect("serializable") else {
        panic!("expected an object");
    };
    map.into_iter()
        .filter(|(_, value)| value == &Value::Bool(true))
        .map(|(key, _)| key)
        .collect()
}

#[test]
fn each_wire_flag_comes_from_its_own_sdk_field() {
    assert_eq!(
        true_flags(capabilities(&sdk::Capabilities::none())),
        Vec::<String>::new(),
        "expected nothing set from an empty table"
    );
    for (flag, flip) in WIRE_FLAGS {
        let mut table = sdk::Capabilities::none();
        flip(&mut table);
        assert_eq!(
            true_flags(capabilities(&table)),
            [flag],
            "expected only {flag} set after flipping its SDK field"
        );
    }
    for (field, flip) in SDK_ONLY_FLAGS {
        let mut table = sdk::Capabilities::none();
        flip(&mut table);
        assert_eq!(
            true_flags(capabilities(&table)),
            Vec::<String>::new(),
            "expected SDK-only field {field} to set no wire flag"
        );
    }
    assert_eq!(
        true_flags(capabilities(&sdk::Capabilities::all())).len(),
        12
    );
}

// ---------------------------------------------------------------------------
// Configuration and open
// ---------------------------------------------------------------------------

fn requested(model: Option<&str>, effort: Option<&str>) -> wire::Configuration {
    wire::Configuration {
        model: model.map(str::to_owned),
        effort: effort.map(str::to_owned),
        level: wire::PermissionLevel::Default,
        routing: wire::ApprovalRouting::AutoReview,
        workspace_roots: vec![String::from("/workspace")],
    }
}

#[test]
fn an_absent_model_or_effort_keeps_rather_than_clears() {
    let patch = configuration_patch(&requested(None, None));
    assert!(
        patch.model.is_keep(),
        "expected model Keep | received {:?}",
        patch.model
    );
    assert!(
        patch.effort.is_keep(),
        "expected effort Keep | received {:?}",
        patch.effort
    );
    assert!(!patch.asks_for_a_reset(), "expected no axis reset");
    assert_eq!(
        patch.level.set_value(),
        Some(&sdk::PermissionLevel::Default)
    );
    assert_eq!(
        patch.routing.set_value(),
        Some(&sdk::ApprovalRouting::AutoReview)
    );
}

#[test]
fn a_present_model_or_effort_is_set() {
    let patch = configuration_patch(&requested(Some("opus"), Some("high")));
    assert_eq!(patch.model.set_value().map(String::as_str), Some("opus"));
    assert_eq!(patch.effort.set_value().map(String::as_str), Some("high"));
    for (wire_level, sdk_level) in [
        (
            wire::PermissionLevel::ReadOnly,
            sdk::PermissionLevel::ReadOnly,
        ),
        (
            wire::PermissionLevel::FullAccess,
            sdk::PermissionLevel::FullAccess,
        ),
    ] {
        let patch = configuration_patch(&wire::Configuration {
            level: wire_level,
            routing: wire::ApprovalRouting::User,
            ..requested(None, None)
        });
        assert_eq!(patch.level.set_value(), Some(&sdk_level));
        assert_eq!(patch.routing.set_value(), Some(&sdk::ApprovalRouting::User));
    }
}

fn snapshot(accepted: sdk::Configuration) -> sdk::SessionSnapshot {
    sdk::SessionSnapshot::opening(
        sdk::SessionIds {
            session_id: sdk::SessionId::new("chat-1"),
            native_session_id: String::from("native-1"),
        },
        harness_for(TargetId::Codex, None)
            .descriptor()
            .identity
            .clone(),
        sdk::TransportSelection::new(None, sdk::TransportKind::Stdio),
        UNIX_EPOCH,
    )
    .with_capabilities(sdk::SessionCapabilities::new(sdk::Capabilities {
        resume: true,
        steering: true,
        ..sdk::Capabilities::none()
    }))
    .with_configuration(sdk::ConfigurationState::unknown().with_accepted(accepted))
}

#[test]
fn open_result_prefers_what_the_harness_accepted_per_axis() {
    let accepted = sdk::Configuration::unknown()
        .with_model("gpt-5.6-sol")
        .with_level(sdk::PermissionLevel::ReadOnly);
    let snapshot = snapshot(accepted)
        .resumed()
        .with_fallback_reason("none needed");
    let result = open_result(&requested(Some("asked"), Some("high")), &snapshot, None);
    let received = serde_json::to_value(result).expect("serializable");
    let expected = json!({
        "nativeSessionId": "native-1",
        "resumed": true,
        "fallbackReason": "none needed",
        "effectiveConfiguration": {
            "model": "gpt-5.6-sol",
            "effort": "high",
            "level": "read-only",
            "routing": "auto-review",
            "workspaceRoots": ["/workspace"]
        },
        "capabilities": with(no_capabilities(), json!({ "resume": true, "steering": true })),
    });
    assert_eq!(received, expected, "open result drifted");
}

#[test]
fn open_result_falls_back_to_the_request_when_nothing_was_accepted() {
    let snapshot = snapshot(sdk::Configuration::unknown());
    let result = open_result(&requested(None, None), &snapshot, None);
    assert_eq!(result.effective_configuration, requested(None, None));
    assert!(!result.resumed);
    assert_eq!(result.fallback_reason, None);
}

// ---------------------------------------------------------------------------
// Account limits and native sessions
// ---------------------------------------------------------------------------

fn codex_limits() -> sdk::AccountLimits {
    let mut limits = sdk::AccountLimits::unknown(UNIX_EPOCH);
    limits.windows = vec![
        sdk::RateLimitWindow {
            label: Some(String::from("primary")),
            used_percent: 42.5,
            window_duration_minutes: Some(300),
            resets_at: Some(UNIX_EPOCH + Duration::from_secs(1_790_000_000)),
        },
        sdk::RateLimitWindow {
            label: None,
            used_percent: 0.0,
            window_duration_minutes: None,
            resets_at: None,
        },
    ];
    limits.plan_type = Some(String::from("plus"));
    limits
}

#[test]
fn account_limits_carry_windows_plan_and_the_observation_time() {
    let observed = UNIX_EPOCH + Duration::from_millis(1_790_000_000_123);
    let received = serde_json::to_value(account_limits(TargetId::Codex, &codex_limits(), observed))
        .expect("serializable");
    let expected = json!({
        "targetId": "codex",
        "windows": [
            { "label": "primary", "usedPercent": 42.5, "windowDurationMins": 300,
              "resetsAtMs": 1_790_000_000_000_u64 },
            { "usedPercent": 0.0 }
        ],
        "planType": "plus",
        "observedAtMs": 1_790_000_000_123_u64,
    });
    assert_eq!(received, expected, "account limits drifted");
}

/// Credits, spend control and reset credits as `account/rateLimits/read`
/// reports them, times one second past a round epoch.
fn codex_limits_with_credits() -> sdk::AccountLimits {
    let at = |seconds: u64| Some(UNIX_EPOCH + Duration::from_secs(seconds));
    let mut limits = codex_limits();
    let mut credits = sdk::Credits::default();
    credits.has_credits = Some(true);
    credits.unlimited = Some(false);
    credits.balance = Some(String::from("12.50"));
    limits.credits = Some(credits);
    let mut spend = sdk::SpendControl::default();
    spend.limit = Some(String::from("$100"));
    spend.used = Some(String::from("$40"));
    spend.remaining_percent = Some(60.0);
    spend.resets_at = at(1_790_000_100);
    spend.reached = Some(false);
    limits.spend_control = Some(spend);
    let mut credit = sdk::ResetCredit::new("credit-1", "available");
    credit.reset_type = Some(String::from("weekly"));
    credit.granted_at = at(1_780_000_000);
    credit.expires_at = at(1_800_000_000);
    credit.title = Some(String::from("Weekly reset"));
    credit.description = Some(String::from("Resets the weekly window."));
    let mut resets = sdk::ResetCredits::new(3);
    resets.credits = Some(vec![credit]);
    limits.reset_credits = Some(resets);
    limits
}

#[test]
fn account_limits_carry_credits_spend_control_and_reset_credits_in_milliseconds() {
    let received = serde_json::to_value(account_limits(
        TargetId::Codex,
        &codex_limits_with_credits(),
        UNIX_EPOCH,
    ))
    .expect("serializable");
    let expected = json!({
        "hasCredits": true, "unlimited": false, "balance": "12.50",
    });
    assert_eq!(
        received["credits"], expected,
        "credits drifted | received {received}"
    );
    let expected = json!({
        "limit": "$100", "used": "$40", "remainingPercent": 60.0,
        "resetsAtMs": 1_790_000_100_000_u64, "reached": false,
    });
    assert_eq!(
        received["spendControl"], expected,
        "spend control drifted | received {received}"
    );
    let expected = json!({
        "availableCount": 3,
        "credits": [{
            "id": "credit-1", "resetType": "weekly", "status": "available",
            "grantedAtMs": 1_780_000_000_000_u64, "expiresAtMs": 1_800_000_000_000_u64,
            "title": "Weekly reset", "description": "Resets the weekly window.",
        }],
    });
    assert_eq!(
        received["resetCredits"], expected,
        "reset credits drifted | received {received}"
    );
}

#[test]
fn absent_quota_facts_stay_absent_and_a_bare_count_carries_no_rows() {
    let received =
        serde_json::to_value(account_limits(TargetId::Codex, &codex_limits(), UNIX_EPOCH))
            .expect("serializable");
    for field in ["credits", "spendControl", "resetCredits"] {
        assert!(
            received.get(field).is_none(),
            "expected {field} absent when the vendor reported none | received {received}"
        );
    }

    let mut limits = codex_limits();
    limits.credits = Some(sdk::Credits::default());
    limits.spend_control = Some(sdk::SpendControl::default());
    limits.reset_credits = Some(sdk::ResetCredits::new(2));
    let received = serde_json::to_value(account_limits(TargetId::Codex, &limits, UNIX_EPOCH))
        .expect("serializable");
    assert_eq!(received["credits"], json!({}), "received {received}");
    assert_eq!(received["spendControl"], json!({}), "received {received}");
    assert_eq!(
        received["resetCredits"],
        json!({ "availableCount": 2 }),
        "expected only the count when no rows were fetched | received {received}"
    );
}

#[test]
fn reset_credit_rows_drop_what_the_wire_refuses_and_cap_at_sixty_four() {
    let mut rows = vec![
        sdk::ResetCredit::new("", "available"),
        sdk::ResetCredit::new("no-status", ""),
    ];
    let mut blank = sdk::ResetCredit::new("blank-text", "available");
    blank.reset_type = Some(String::new());
    blank.title = Some(String::new());
    rows.push(blank);
    rows.extend((0..70).map(|index| sdk::ResetCredit::new(format!("credit-{index}"), "available")));
    let mut resets = sdk::ResetCredits::new(72);
    resets.credits = Some(rows);
    let mut limits = codex_limits();
    limits.reset_credits = Some(resets);
    let mut credits = sdk::Credits::default();
    credits.balance = Some(String::new());
    limits.credits = Some(credits);
    let mut spend = sdk::SpendControl::default();
    spend.limit = Some(String::new());
    spend.remaining_percent = Some(f64::NAN);
    limits.spend_control = Some(spend);

    let mapped = account_limits(TargetId::Codex, &limits, UNIX_EPOCH);
    let resets = mapped.reset_credits.as_ref().expect("reset credits");
    let rows = resets.credits.as_ref().expect("rows");
    assert_eq!(
        rows.len(),
        sdk::RESET_CREDIT_MAX_ITEMS,
        "expected the wire's 64-row cap | received {}",
        rows.len()
    );
    assert_eq!(
        resets.available_count, 72,
        "expected the count kept authoritative"
    );
    assert_eq!(
        rows[0].id, "blank-text",
        "expected rows without an id or status dropped"
    );
    assert_eq!(
        rows[0].reset_type, None,
        "expected an empty reset type absent"
    );
    assert_eq!(rows[0].title, None, "expected an empty title absent");
    let credits = mapped.credits.as_ref().expect("credits");
    assert_eq!(credits.balance, None, "expected an empty balance absent");
    let spend = mapped.spend_control.as_ref().expect("spend control");
    assert_eq!(spend.limit, None, "expected an empty limit absent");
    assert_eq!(
        spend.remaining_percent, None,
        "expected a non-finite percentage absent"
    );
    assert_valid(
        "external-agent.refresh-account-usage",
        &serde_json::to_value(wire::RefreshAccountUsageResult {
            limits: Some(mapped),
        })
        .expect("serializable"),
    );
}

/// What `CodexHarness::discover_with_account` reports for a ChatGPT sign-in
/// under the runtime's key built from `digest_key`.
fn codex_account(digest_key: &str, email: &str) -> CodexAccount {
    let key = crate::external_agents::isolation::account_fingerprint_key(digest_key.into())
        .expect("a key");
    let key = AccountFingerprintKey::new(key.bytes()).unwrap();
    CodexAccount::from_account_read(
        &json!({ "account": { "type": "chatgpt", "email": email, "planType": "plus" } }),
        &key,
    )
    .expect("a ChatGPT account")
}

#[test]
fn a_codex_account_carries_the_typescript_adapters_fingerprint_and_plan() {
    let account = codex_account("host-local-key", "user@example.com");
    let received = serde_json::to_value(descriptor(
        TargetId::Codex,
        &codex_signed_in(),
        Some(&account),
        PROBED_AT_MS,
    ))
    .expect("serializable");
    // The SDK's `the_fingerprint_matches_the_digest_the_typescript_adapter_stored`
    // vector: `createHmac('sha256', key).update('codex:' + email).digest('hex').slice(0, 32)`.
    assert_eq!(
        received["account"],
        json!({
            "label": "ChatGPT",
            "planType": "plus",
            "fingerprint": "bcd4e5c63495974573261faadb33d8be",
        }),
        "account drifted | received {received}"
    );
    assert!(
        !received.to_string().contains("user@example.com"),
        "expected no address on the wire | received {received}"
    );
    assert_valid(
        "external-agent.discover",
        &json!({ "descriptors": [received] }),
    );
}

#[test]
fn a_codex_account_read_without_a_host_key_keeps_its_plan_and_no_fingerprint() {
    let account = CodexAccount::from_account_read(
        &json!({ "account": { "type": "chatgpt", "email": "user@example.com", "planType": "plus" } }),
        plan_only_key(),
    )
    .expect("a ChatGPT account");
    let received = serde_json::to_value(descriptor(
        TargetId::Codex,
        &codex_signed_in(),
        Some(&plan_only(account)),
        PROBED_AT_MS,
    ))
    .expect("serializable");
    assert_eq!(
        received["account"],
        json!({ "label": "ChatGPT", "planType": "plus" }),
        "expected the plan without a fingerprint the host did not key | received {received}"
    );
}

#[test]
fn codex_account_facts_apply_only_to_a_signed_in_codex_account() {
    let account = codex_account("host-local-key", "user@example.com");
    let claude = serde_json::to_value(descriptor(
        TargetId::Claude,
        &claude_signed_in_subscription(),
        Some(&account),
        PROBED_AT_MS,
    ))
    .expect("serializable");
    assert!(
        claude["account"].get("fingerprint").is_none(),
        "expected Codex facts never on another target | received {claude}"
    );
    let signed_out = sdk::Discovery {
        auth: sdk::AuthState::LoggedOut {
            login_hint: String::from("codex login"),
        },
        ..codex_signed_in()
    };
    let codex = serde_json::to_value(descriptor(
        TargetId::Codex,
        &signed_out,
        Some(&account),
        PROBED_AT_MS,
    ))
    .expect("serializable");
    assert!(
        codex.get("account").is_none(),
        "expected no account on a signed-out descriptor | received {codex}"
    );
}

fn native_page(count: usize) -> sdk::SessionPage {
    sdk::SessionPage {
        sessions: (0..count)
            .map(|index| sdk::NativeSession {
                native_session_id: format!("native-{index}"),
                title: Some(format!("Session {index}")),
                preview: None,
                workspace_path: Some(String::from("/workspace")),
                updated_at: Some(UNIX_EPOCH + Duration::from_millis(1_000 + index as u64)),
            })
            .collect(),
        next_cursor: Some(String::from("cursor-2")),
        truncated: true,
    }
}

#[test]
fn native_sessions_convert_times_and_cap_at_fifty() {
    let received = native_sessions(TargetId::Codex, native_page(60));
    assert_eq!(
        received.sessions.len(),
        50,
        "expected the wire's 50-row cap"
    );
    assert_eq!(received.next_cursor.as_deref(), Some("cursor-2"));
    assert_eq!(
        serde_json::to_value(&received.sessions[0]).expect("serializable"),
        json!({
            "targetId": "codex", "nativeSessionId": "native-0", "title": "Session 0",
            "workspacePath": "/workspace", "updatedAtMs": 1_000
        })
    );
    let short = native_sessions(TargetId::Cursor, native_page(3));
    assert_eq!(
        short.sessions.len(),
        3,
        "expected a truncated page kept whole"
    );
}

/// One listed row with only the fields a vendor filled.
fn listed_row(title: Option<&str>, preview: Option<&str>) -> sdk::SessionPage {
    sdk::SessionPage {
        sessions: vec![sdk::NativeSession {
            native_session_id: String::from("native-row"),
            title: title.map(String::from),
            preview: preview.map(String::from),
            workspace_path: None,
            updated_at: None,
        }],
        next_cursor: None,
        truncated: false,
    }
}

/// A Codex thread with no name keeps its preview beside an absent title,
/// so the picker's `title ?? preview` heading shows the first message rather
/// than a blank row. The runtime must never invent a title from the preview:
/// the hub persists the title as the vendor's own name for the thread.
#[test]
fn an_unnamed_codex_thread_carries_its_preview_and_no_title() {
    let listed = native_sessions(
        TargetId::Codex,
        listed_row(None, Some("add a migration for the lease table")),
    );
    let received = serde_json::to_value(&listed.sessions).expect("serializable");
    assert_eq!(
        received,
        json!([{
            "targetId": "codex",
            "nativeSessionId": "native-row",
            "preview": "add a migration for the lease table",
        }]),
        "expected an absent title beside the preview | received {received}"
    );
    assert_valid(
        "external-agent.list-sessions",
        &serde_json::to_value(&listed).expect("serializable"),
    );
}

/// Cursor lists no title and no preview; the row must stay untitled rather
/// than gain a placeholder the vendor never wrote.
#[test]
fn an_untitled_cursor_row_stays_untitled() {
    let listed = native_sessions(TargetId::Cursor, listed_row(None, None));
    let received = serde_json::to_value(&listed.sessions).expect("serializable");
    assert_eq!(
        received,
        json!([{ "targetId": "cursor", "nativeSessionId": "native-row" }]),
        "expected neither a title nor a preview on an untitled row | received {received}"
    );
    assert_valid(
        "external-agent.list-sessions",
        &serde_json::to_value(&listed).expect("serializable"),
    );
}

// ---------------------------------------------------------------------------
// Errors and reasons
// ---------------------------------------------------------------------------

fn details(error: &RemoteError) -> Value {
    Value::Object(error.details.clone().unwrap_or_default())
}

#[test]
fn caller_errors_stay_argument_errors() {
    let cases = [
        sdk::Error::HostConfiguration {
            expected: "a registered harness id",
            received: String::from("acp:grok"),
        },
        sdk::Error::not_supported(sdk::Capability::Steering),
        sdk::Error::LimitExceeded {
            subject: "attachments",
            limit: 4,
            received: 5,
        },
    ];
    for error in cases {
        let remote = remote_error(&error);
        assert_eq!(remote.code, codes::INTERNAL);
        assert_eq!(details(&remote)["kind"], "tool_argument", "for {error:?}");
    }
    assert_eq!(
        details(&remote_error(&sdk::Error::not_supported(
            sdk::Capability::Steering
        )))["capability"],
        "steering"
    );
}

/// SDK 0.8 split a launched tree that would not stop (`Teardown`) from a failed start (`Launch`).
/// This runtime's launcher reported such a tree as `Launch` before, so the hub keeps seeing the
/// same code and kind for it, and the SDK's own sentence names the tree and the cause.
#[test]
fn a_teardown_failure_keeps_the_launch_failed_wire_kind() {
    let teardown = sdk::Error::Teardown {
        pid: Some(4242),
        message: String::from("a live process after 5s"),
    };
    let remote = remote_error(&teardown);
    assert_eq!(
        (remote.code.as_str(), details(&remote)["kind"].as_str()),
        (codes::UNAVAILABLE, Some("external_agent_launch_failed")),
        "expected (code, kind) of a teardown failure | received {remote:?}"
    );
    assert!(
        remote.message.contains("4242") && remote.message.contains("a live process after 5s"),
        "expected the SDK's own sentence naming the tree and the cause | received {:?}",
        remote.message
    );
    let failure = super::super::failure::facts(teardown);
    assert_eq!(
        failure.cause,
        crate::external_agents::failure::FailureCause::Other
    );
}

/// SDK 0.9 reports "the program does not exist" as `ProgramNotFound`, apart from `Launch`. The hub
/// already presents the kind the runtime's executable resolver answers for a missing CLI, so the
/// launcher's own finding reaches it the same way, and the message names the program the SDK
/// redacts rather than a path.
#[test]
fn a_missing_program_gets_the_not_installed_wire_kind() {
    let remote = remote_error(&sdk::Error::program_not_found(
        "/home/someone/.local/bin/codex",
    ));
    assert_eq!(
        (remote.code.as_str(), details(&remote)["kind"].as_str()),
        (codes::INTERNAL, Some("external_agent_not_installed")),
        "expected (code, kind) of a missing program | received {remote:?}"
    );
    assert_eq!(
        remote.message, "expected to launch codex, received no such program",
        "expected the SDK's redacted sentence | received {:?}",
        remote.message
    );
    let annotated = remote_error(
        &sdk::Error::program_not_found("claude").with_dispatch(sdk::Dispatch::NotSubmitted),
    );
    assert_eq!(
        (
            details(&annotated)["kind"].as_str(),
            details(&annotated)["dispatch"].as_str()
        ),
        (Some("external_agent_not_installed"), Some("not-submitted")),
        "expected the kind and the dispatch fact of an annotated missing program"
    );
}

#[test]
fn vendor_launch_and_timeout_failures_get_their_own_codes() {
    let cases = [
        (
            sdk::Error::Launch {
                program: String::from("/home/someone/.local/bin/codex"),
                message: String::from("no such file"),
            },
            codes::UNAVAILABLE,
            Some("external_agent_launch_failed"),
        ),
        (
            sdk::Error::Timeout {
                operation: String::from("thread/start"),
                after: Duration::from_secs(5),
            },
            codes::TIMEOUT,
            None,
        ),
        (
            sdk::Error::Cancelled {
                reason: sdk::CancelReason::ConsentRevoked,
            },
            codes::CANCELLED,
            None,
        ),
        (
            sdk::Error::VersionGate {
                found: String::from("0.1"),
                minimum: String::from("0.153.4"),
            },
            codes::UNAVAILABLE,
            Some("external_agent_version_unsupported"),
        ),
        (
            sdk::Error::AuthRequired {
                login_hint: String::from("codex login"),
            },
            codes::UNAVAILABLE,
            Some("external_agent_signed_out"),
        ),
        (
            sdk::Error::Protocol {
                expected: String::from("a thread id"),
                received: String::from("garbage"),
            },
            codes::INTERNAL,
            Some("external_agent_protocol"),
        ),
    ];
    for (error, code, kind) in cases {
        let remote = remote_error(&error);
        assert_eq!(remote.code, code, "for {error:?}");
        assert_eq!(
            details(&remote).get("kind").and_then(Value::as_str),
            kind,
            "for {error:?}"
        );
    }
    let timeout = remote_error(&sdk::Error::Timeout {
        operation: String::from("thread/start"),
        after: Duration::from_secs(5),
    });
    assert_eq!(details(&timeout)["timeoutMs"], 5_000);
    let cancelled = remote_error(&sdk::Error::Cancelled {
        reason: sdk::CancelReason::ConsentRevoked,
    });
    assert_eq!(details(&cancelled)["reason"], "consent-revoked");
}

/// The hub names the build an outdated agent needs from this detail, never from the message, so
/// the detail is pinned to the SDK's own minimum.
#[test]
fn a_version_gate_carries_the_sdks_minimum_as_a_structured_detail() {
    let remote = remote_error(&sdk::Error::VersionGate {
        found: String::from("0.1"),
        minimum: String::from("0.153.4"),
    });
    assert_eq!(
        (
            details(&remote)["kind"].clone(),
            details(&remote)["requiredVersion"].clone()
        ),
        (
            serde_json::json!("external_agent_version_unsupported"),
            serde_json::json!("0.153.4")
        ),
        "expected (kind, requiredVersion) | received {:?}",
        remote.details
    );
}

/// The refusal names both builds when the found one is a version token, from the typed fields and
/// not from the SDK's redacted sentence.
#[test]
fn a_version_gate_names_the_found_version_in_its_message_and_details() {
    let remote = remote_error(&sdk::Error::VersionGate {
        found: String::from("0.150.0"),
        minimum: String::from("0.154.0"),
    });
    assert_eq!(
        (
            remote.message.clone(),
            details(&remote).get("foundVersion").cloned()
        ),
        (
            String::from("expected version 0.154.0 or newer, received 0.150.0"),
            Some(serde_json::json!("0.150.0"))
        ),
        "expected (message, foundVersion) | received {:?}",
        (&remote.message, &remote.details)
    );
}

/// What the CLI printed when no version could be parsed is vendor text: it is never echoed, and
/// the SDK's own redacted sentence stays.
#[test]
fn a_version_gate_never_echoes_a_found_value_that_is_not_a_version_token() {
    let hostile = [
        "claude-code/9.9.9 (banner-secret)",
        "token=sk-live-0123456789",
        "",
        "   ",
        "no digits here",
        "1.0.0\nsecond line",
        &"9".repeat(65),
    ];
    for found in hostile {
        let remote = remote_error(&sdk::Error::VersionGate {
            found: found.to_owned(),
            minimum: String::from("2.1.211"),
        });
        let rendered = format!("{} {}", remote.message, details(&remote));
        assert!(
            !rendered.contains("banner-secret")
                && !rendered.contains("sk-live")
                && details(&remote).get("foundVersion").is_none()
                && remote.message.starts_with(
                    "expected version 2.1.211 or newer, received a vendor-reported version"
                ),
            "expected the SDK sentence and no foundVersion for {found:?} | received {rendered}"
        );
    }
}

#[test]
fn vendor_errors_never_copy_the_vendor_message() {
    let secret = "sk-live-0123456789 token=abc";
    let vendor = sdk::VendorError::new(sdk::ErrorCode::from_static("rate-limited"), secret)
        .with_vendor_code("429", true);
    let remote = remote_error(&sdk::Error::Vendor(vendor));
    let rendered = format!("{} {}", remote.message, details(&remote));
    assert!(
        !rendered.contains("sk-live"),
        "expected no credential text | received {rendered}"
    );
    assert_eq!(details(&remote)["vendorCode"], "rate-limited");
    assert_eq!(details(&remote)["retryable"], true);
    assert_eq!(details(&remote)["kind"], "external_agent_vendor");
}

#[test]
fn the_dispatch_travels_only_when_an_operation_recorded_it() {
    for (dispatch, name) in [
        (sdk::Dispatch::NotSubmitted, "not-submitted"),
        (sdk::Dispatch::Accepted, "accepted"),
        (sdk::Dispatch::AcceptanceUnknown, "acceptance-unknown"),
    ] {
        let error = sdk::Error::Link {
            peer: String::from("codex"),
            message: String::from("closed"),
        }
        .with_dispatch(dispatch);
        let remote = remote_error(&error);
        assert_eq!(details(&remote)["dispatch"], name, "for {dispatch:?}");
        assert_eq!(details(&remote)["kind"], "external_agent_link_lost");
    }
    let bare = remote_error(&sdk::Error::Busy);
    assert!(
        details(&bare).get("dispatch").is_none(),
        "expected no dispatch fabricated for a bare error"
    );
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

fn assert_valid(method: &str, result: &Value) {
    if let Err(error) =
        mangostudio_runtime_core::serve::runtime_contract().check_result(method, result)
    {
        panic!("expected a valid {method} result | received {error}: {result}");
    }
}

#[test]
fn every_mapped_result_validates_against_the_catalog() {
    let fixtures = [
        (TargetId::Claude, claude_signed_in_subscription()),
        (TargetId::Claude, claude_missing_surface()),
        (TargetId::Claude, sdk::Discovery::not_installed()),
        (TargetId::Codex, codex_signed_in()),
        (TargetId::Codex, codex_too_old()),
        (TargetId::Cursor, cursor_current()),
        (TargetId::Cursor, cursor_too_old()),
        (TargetId::Cursor, cursor_missing_surface()),
        (TargetId::Antigravity, antigravity_current()),
        (TargetId::Antigravity, antigravity_missing_surface()),
    ];
    for (target, discovery) in &fixtures {
        let result = wire::DiscoverResult {
            descriptors: vec![descriptor(*target, discovery, None, PROBED_AT_MS)],
        };
        assert_valid(
            "external-agent.discover",
            &serde_json::to_value(result).expect("serializable"),
        );
    }
    for target in TargetId::ALL {
        let result = wire::DiscoverResult {
            descriptors: vec![launch_refused(target, PROBED_AT_MS)],
        };
        assert_valid(
            "external-agent.discover",
            &serde_json::to_value(result).expect("serializable"),
        );
    }

    let limits = account_limits(
        TargetId::Codex,
        &codex_limits_with_credits(),
        SystemTime::UNIX_EPOCH,
    );
    let open = open_result(
        &requested(Some("gpt-5.6-sol"), None),
        &snapshot(sdk::Configuration::unknown()),
        Some(limits.clone()),
    );
    assert_valid(
        "external-agent.open",
        &serde_json::to_value(open).expect("serializable"),
    );
    assert_valid(
        "external-agent.refresh-account-usage",
        &serde_json::to_value(wire::RefreshAccountUsageResult {
            limits: Some(limits),
        })
        .expect("serializable"),
    );
    assert_valid(
        "external-agent.list-sessions",
        &serde_json::to_value(native_sessions(TargetId::Codex, native_page(60)))
            .expect("serializable"),
    );
}
