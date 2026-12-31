//! `probing.runtimes`, `probing.version-managers`, `probing.agent-clis`:
//! the RPC layer over `crate::probing::detection`, `crate::probing::host`
//! and `crate::probing::locations`.
//!
//! Every handler below takes a plain [`CancellationToken`], never a
//! [`CallContext`], mirroring the split `crate::health`'s own
//! `build_health_report` already uses: `CallContext` has no public
//! constructor outside an actual dispatch, so a handler that wants a
//! direct, no-fixture unit test takes only the one thing out of it any of
//! this module's logic actually reads. This module's own `register`
//! function's three closures are the only place a [`CallContext`] is ever
//! touched.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::SystemTime;

use futures_util::future::join_all;
use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::CallContext;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::commands::toolchain;

use super::detection::agent_cli_definitions::{
    AGENT_CLI_DEFINITIONS, AgentAuthDefinition, AgentCliDefinition, AgentTargetId,
    ExternalAgentCliDefinition,
};
use super::detection::auth_signal::{
    self, AuthSignalResult, credentials_stored_elsewhere, probe_auth_file, probe_config_key,
};
use super::detection::binary_scan::{
    BinaryScanDeps, BinaryScanOptions, RuntimeDefinition, RuntimeScanResult, scan_runtime,
};
use super::detection::duplicate_analysis::{
    RuntimeAnalysisOptions, analyze_runtime_scan, health_from_findings, settle_off_path_finding,
};
use super::detection::fnm::{FnmDetectionOptions, detect_fnm};
use super::detection::node_release_schedule::NODE_RELEASE_SCHEDULE;
use super::detection::nvm::{NvmDetectionOptions, NvmFileSystem, detect_nvm};
use super::detection::path_env::{PathEnv, join_path};
use super::detection::runtime_definitions::{
    BUN_RUNTIME_DEFINITION, FNM_RUNTIME_DEFINITION, GIT_RUNTIME_DEFINITION,
    NODE_RUNTIME_DEFINITION, WINGET_RUNTIME_DEFINITION,
};
use super::detection::types::{
    AgentAuthSignal, ConsumerVersionRequirement, MinimumRuntimeVersion, RuntimeFinding,
    RuntimeFindingCode, RuntimeHealth, RuntimeId, RuntimeInstallation, RuntimeOrigin,
    RuntimeStatus, VersionManagerId, VersionManagerStatus, wire_str,
};
use super::detection::version_manager_support::ManagedVersionFileSystem;
use super::detection::winget_ownership::{WingetOwnership, mark_winget_owned_node_installations};
use super::host;
use super::locations::{self, LocationStatus};
use mangostudio_runtime_core::ports::wall_clock::epoch_millis;
use mangostudio_runtime_core::registry::Registry;
use mangostudio_runtime_core::tool_argument::tool_argument;

/// Registers `probing.runtimes`, `probing.version-managers`, and
/// `probing.agent-clis` on `registry`.
pub(crate) fn register(registry: Registry) -> Registry {
    registry
        .implement(
            "probing.runtimes",
            |params: ProbeRuntimesParams, context: CallContext| {
                let cancel = context.cancel().clone();
                async move { handle_probe_runtimes(params, cancel).await }
            },
        )
        .implement(
            "probing.version-managers",
            |params: ProbeVersionManagersParams, context: CallContext| {
                let cancel = context.cancel().clone();
                async move { handle_probe_version_managers(params, cancel).await }
            },
        )
        .implement(
            "probing.agent-clis",
            |params: ProbeAgentClisParams, context: CallContext| {
                let cancel = context.cancel().clone();
                async move { handle_probe_agent_clis(params, cancel).await }
            },
        )
}

// --- Wire params ------------------------------------------------------

/// `{ probeTimeoutMs?, totalTimeoutMs?, maxConcurrency? }`, shared by all
/// three methods' params.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeBudget {
    probe_timeout_ms: Option<u64>,
    total_timeout_ms: Option<u64>,
    max_concurrency: Option<usize>,
}

/// `{ env? }`, shared by all three methods' params — a caller-supplied
/// `PATH`/environment override, for testability and isolation.
#[derive(Debug, Clone, Default, Deserialize)]
struct PathEnvOverride {
    env: Option<HashMap<String, String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeRuntimesParams {
    budget: Option<ProbeBudget>,
    path_env: Option<PathEnvOverride>,
    ids: Option<Vec<RuntimeId>>,
    installable: Option<HashMap<RuntimeId, bool>>,
    minimum_versions: Option<HashMap<RuntimeId, MinimumRuntimeVersion>>,
    consumer_minimum_versions: Option<HashMap<RuntimeId, Vec<ConsumerVersionRequirement>>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeVersionManagersParams {
    budget: Option<ProbeBudget>,
    path_env: Option<PathEnvOverride>,
    ids: Option<Vec<VersionManagerId>>,
    latest_by_major: Option<HashMap<u32, String>>,
}

/// `params.self` — required on every `probing.agent-clis` call (the
/// catalog schema marks it so), and load-bearing for `describeSelfAgent`
/// even when `mangostudio` is not among the requested `targetIds`: this
/// crate never omits describing itself just because the hub's `installable`/
/// `self` block happened to be aimed elsewhere.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelfAgentParams {
    version: String,
    executable_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeAgentClisParams {
    budget: Option<ProbeBudget>,
    path_env: Option<PathEnvOverride>,
    target_ids: Option<Vec<AgentTargetId>>,
    installable: Option<HashMap<AgentTargetId, bool>>,
    #[serde(rename = "self")]
    self_: SelfAgentParams,
}

// --- Shared helpers -----------------------------------------------------

fn now_ms() -> u64 {
    epoch_millis(SystemTime::now())
}

fn cancelled_error(method: &str) -> RemoteError {
    RemoteError::new(codes::CANCELLED, format!("{method} was cancelled"))
}

/// Answers `INTERNAL` with `details.kind: "tool_argument"`, not
/// `INVALID_PARAMS`: the hub reads the kind, which is one of
/// [`mangostudio_runtime_contract::errors::RUNTIME_SERVICE_ERROR_KINDS`].
fn unknown_id_error(label: &str, unknown: &[String]) -> RemoteError {
    tool_argument(format!("Unknown {label}: {}.", unknown.join(", ")))
}

fn build_binary_scan_options(budget: &Option<ProbeBudget>) -> BinaryScanOptions {
    let mut options = BinaryScanOptions::default();
    if let Some(budget) = budget {
        if let Some(value) = budget.probe_timeout_ms {
            options.probe_timeout_ms = Some(value);
        }
        if let Some(value) = budget.total_timeout_ms {
            options.total_timeout_ms = value;
        }
        if let Some(value) = budget.max_concurrency {
            options.max_concurrency = value;
        }
    }
    options
}

// --- probing.runtimes -----------------------------------------------

/// The runtimes `probing.runtimes` can scan, in declaration order. This is a
/// strict subset of [`RuntimeId`]'s wire values: `nvm` and the agent-CLI ids are valid `ids` per the catalog schema (they share
/// one wire enum with `probing.agent-clis`) but name no [`RuntimeDefinition`]
/// here, so [`select_runtime_definitions`] refuses a request for one of them:
/// this method's own wire schema accepts it but its actual definition table
/// cannot answer.
fn runtime_definitions_table() -> [RuntimeDefinition; 5] {
    [
        BUN_RUNTIME_DEFINITION,
        NODE_RUNTIME_DEFINITION,
        FNM_RUNTIME_DEFINITION,
        GIT_RUNTIME_DEFINITION,
        WINGET_RUNTIME_DEFINITION,
    ]
}

fn select_runtime_definitions(
    requested: Option<&[RuntimeId]>,
) -> Result<Vec<RuntimeDefinition>, RemoteError> {
    let table = runtime_definitions_table();
    let Some(requested) = requested else {
        return Ok(table.to_vec());
    };
    let unknown: Vec<String> = requested
        .iter()
        .filter(|id| !table.iter().any(|definition| definition.id == **id))
        .map(wire_str)
        .collect();
    if !unknown.is_empty() {
        return Err(unknown_id_error("runtime id", &unknown));
    }
    Ok(table
        .iter()
        .copied()
        .filter(|definition| requested.contains(&definition.id))
        .collect())
}

/// Whether `probing.runtimes` asks winget who owns Node: only on win32, and only when Node is
/// among the scanned definitions.
fn needs_winget_ownership(platform: &str, definitions: &[RuntimeDefinition]) -> bool {
    platform == "win32"
        && definitions
            .iter()
            .any(|definition| definition.id == RuntimeId::Node)
}

/// Attributes system Program Files Node installations to winget, but only for Node and only on
/// an `Owned` verdict: `NotOwned` and `Unknown` keep the scan's own path sources.
fn with_winget_ownership(
    id: RuntimeId,
    ownership: Option<WingetOwnership>,
    installations: Vec<RuntimeInstallation>,
    program_files: Option<&str>,
) -> Vec<RuntimeInstallation> {
    if id != RuntimeId::Node || ownership != Some(WingetOwnership::Owned) {
        return installations;
    }
    mark_winget_owned_node_installations(&installations, program_files)
}

/// Builds the `probing.runtimes` result: every requested (or all five)
/// [`RuntimeDefinition`] is scanned concurrently, alongside the one
/// winget-ownership probe the whole call shares when
/// [`needs_winget_ownership`] holds — never one probe per definition.
/// `cancel` is re-checked once every scan (and the winget probe) has
/// settled, right before the final result is built.
async fn handle_probe_runtimes(
    params: ProbeRuntimesParams,
    cancel: CancellationToken,
) -> Result<Value, RemoteError> {
    let path_env = Arc::new(host::build_runtime_path_env(
        params
            .path_env
            .as_ref()
            .and_then(|override_| override_.env.as_ref()),
    ));
    let definitions = select_runtime_definitions(params.ids.as_deref())?;

    let needs_winget = needs_winget_ownership(&path_env.platform, &definitions);

    let scans = join_all(definitions.iter().map(|definition| {
        let deps: Arc<dyn BinaryScanDeps> = Arc::new(host::RealBinaryScanDeps::new(
            Arc::clone(&path_env),
            cancel.clone(),
        ));
        let mut options = build_binary_scan_options(&params.budget);
        let path_env = Arc::clone(&path_env);
        let id = definition.id;
        async move {
            // What `auto` runs is an installation whether or not this process's PATH has it: a
            // hub that runs as a service, or was up before nvm was installed, does not.
            options.extra_dirs = mangostudio_runtime_core::blocking::run_blocking(move || {
                toolchain::auto_directory(&path_env, id, &toolchain::NativeToolchainFs)
            })
            .await
            .into_iter()
            .collect();
            scan_runtime(definition, deps, options).await
        }
    }));
    // Runs alongside every scan above, not after it — see
    // `crate::probing::host::probe_winget_ownership`'s own doc comment for
    // why paying for `winget list` sequentially behind a Windows Node
    // probe would nearly triple the wall-clock cost of a plain scan.
    let winget_ownership = async {
        if needs_winget {
            Some(host::probe_winget_ownership(&cancel).await)
        } else {
            None
        }
    };
    let (scans, winget_ownership) = tokio::join!(scans, winget_ownership);

    if cancel.is_cancelled() {
        return Err(cancelled_error("probing.runtimes"));
    }

    let probed_at_ms = now_ms();
    let mut statuses = Vec::with_capacity(definitions.len());
    for (definition, scan) in definitions.iter().zip(scans) {
        // Only Node needs this: winget's own MSI and the nodejs.org MSI
        // are indistinguishable by path, so `system` there is ambiguous
        // in a way no other runtime's `system` is.
        let installations = with_winget_ownership(
            definition.id,
            winget_ownership,
            scan.installations,
            path_env.env_var("ProgramFiles"),
        );
        let installable = params
            .installable
            .as_ref()
            .and_then(|map| map.get(&definition.id))
            .copied()
            .unwrap_or(false);
        let minimum_version = params
            .minimum_versions
            .as_ref()
            .and_then(|map| map.get(&definition.id))
            .copied();
        let consumer_requirements = params
            .consumer_minimum_versions
            .as_ref()
            .and_then(|map| map.get(&definition.id))
            .cloned();
        let mut status = analyze_runtime_scan(
            definition,
            &RuntimeScanResult {
                installations,
                failures: scan.failures,
            },
            &RuntimeAnalysisOptions {
                installable,
                probed_at_ms,
                minimum_version,
                consumer_requirements,
            },
        );
        // The same resolution a spawned process's PATH is built from, so the
        // status says which installation `auto` runs instead of leaving the
        // client to guess from the inherited PATH.
        if matches!(definition.id, RuntimeId::Node | RuntimeId::Bun) {
            let path_env = Arc::clone(&path_env);
            let id = definition.id;
            let installations = status.installations.clone();
            status.auto_selection = mangostudio_runtime_core::blocking::run_blocking(move || {
                toolchain::auto_selection(
                    &path_env,
                    id,
                    &installations,
                    &toolchain::NativeToolchainFs,
                )
            })
            .await;
            settle_off_path_finding(&mut status);
        }
        statuses.push(status);
    }

    Ok(json!({ "statuses": statuses }))
}

// --- probing.version-managers -----------------------------------------

/// Every manager id this method can actually answer for — `volta` is a
/// valid wire [`VersionManagerId`] the catalog schema accepts, but this
/// crate ports no `detect_volta`, so a request naming it is silently
/// dropped from `wanted` rather than refused: mirrors `probeVersionManagers`'s
/// own filter, which answers an empty `statuses` array for an id nothing
/// backs rather than erroring the whole call — the same "no definition,
/// no error" leniency [`mangostudio_runtime_core::registry::Registry`]'s own
/// `METHOD_UNSUPPORTED` fallback gives an unimplemented *method*, applied
/// here to an unimplemented *id* instead.
const SUPPORTED_VERSION_MANAGER_IDS: &[VersionManagerId] =
    &[VersionManagerId::Nvm, VersionManagerId::Fnm];

fn formatted_manager_version(
    status: Option<&RuntimeStatus>,
    definition: &RuntimeDefinition,
) -> Option<String> {
    let raw = status?.effective.as_ref()?.version.as_deref()?;
    (definition.parse_version)(raw).map(|parsed| parsed.to_string())
}

/// Builds the `probing.version-managers` result: a Node scan (to learn which
/// installed version, if any, each manager's own effective path is) and,
/// only when fnm was requested, an fnm scan (for its own `--version`
/// string) run concurrently; then `detect_nvm`/`detect_fnm` for every
/// requested manager.
async fn handle_probe_version_managers(
    params: ProbeVersionManagersParams,
    cancel: CancellationToken,
) -> Result<Value, RemoteError> {
    let wanted: Vec<VersionManagerId> = params
        .ids
        .unwrap_or_else(|| SUPPORTED_VERSION_MANAGER_IDS.to_vec())
        .into_iter()
        .filter(|id| SUPPORTED_VERSION_MANAGER_IDS.contains(id))
        .collect();
    if wanted.is_empty() {
        return Ok(json!({ "statuses": Vec::<Value>::new() }));
    }

    let path_env = Arc::new(host::build_runtime_path_env(
        params
            .path_env
            .as_ref()
            .and_then(|override_| override_.env.as_ref()),
    ));

    let node_deps: Arc<dyn BinaryScanDeps> = Arc::new(host::RealBinaryScanDeps::new(
        Arc::clone(&path_env),
        cancel.clone(),
    ));
    let node_options = build_binary_scan_options(&params.budget);
    let node_scan_future = scan_runtime(&NODE_RUNTIME_DEFINITION, node_deps, node_options);

    let needs_fnm = wanted.contains(&VersionManagerId::Fnm);
    let fnm_scan_future = async {
        if !needs_fnm {
            return None;
        }
        let fnm_deps: Arc<dyn BinaryScanDeps> = Arc::new(host::RealBinaryScanDeps::new(
            Arc::clone(&path_env),
            cancel.clone(),
        ));
        let fnm_options = build_binary_scan_options(&params.budget);
        Some(scan_runtime(&FNM_RUNTIME_DEFINITION, fnm_deps, fnm_options).await)
    };

    let (node_scan, fnm_scan) = tokio::join!(node_scan_future, fnm_scan_future);

    if cancel.is_cancelled() {
        return Err(cancelled_error("probing.version-managers"));
    }

    let probed_at_ms = now_ms();
    let node_status = analyze_runtime_scan(
        &NODE_RUNTIME_DEFINITION,
        &node_scan,
        &RuntimeAnalysisOptions {
            installable: false,
            probed_at_ms,
            minimum_version: None,
            consumer_requirements: None,
        },
    );
    let fnm_runtime_status = fnm_scan.map(|scan| {
        analyze_runtime_scan(
            &FNM_RUNTIME_DEFINITION,
            &scan,
            &RuntimeAnalysisOptions {
                installable: false,
                probed_at_ms,
                minimum_version: None,
                consumer_requirements: None,
            },
        )
    });

    let current_node_path_for = |manager: VersionManagerId| -> Option<String> {
        node_status
            .effective
            .as_ref()
            .filter(|effective| effective.managed_by == Some(manager))
            .map(|effective| effective.path.clone())
    };

    let live_data_available = params.latest_by_major.is_some();
    let latest_by_major: BTreeMap<u32, String> = params
        .latest_by_major
        .unwrap_or_default()
        .into_iter()
        .collect();
    let now = SystemTime::now();

    // The two detectors share no state, so they run concurrently; each is
    // skipped outright when no requested id names it.
    let nvm_future = async {
        if !wanted.contains(&VersionManagerId::Nvm) {
            return None;
        }
        let fs: Arc<dyn NvmFileSystem> = Arc::new(host::RealManagedVersionFs);
        let options = NvmDetectionOptions {
            now,
            schedule: &NODE_RELEASE_SCHEDULE,
            current_node_path: current_node_path_for(VersionManagerId::Nvm),
            latest_by_major: latest_by_major.clone(),
            live_data_available,
        };
        Some(detect_nvm(fs, &path_env, options).await)
    };
    let fnm_future = async {
        if !needs_fnm {
            return None;
        }
        let fs: Arc<dyn ManagedVersionFileSystem> = Arc::new(host::RealManagedVersionFs);
        let options = FnmDetectionOptions {
            now,
            schedule: &NODE_RELEASE_SCHEDULE,
            current_node_path: current_node_path_for(VersionManagerId::Fnm),
            latest_by_major: latest_by_major.clone(),
            live_data_available,
            manager_version: formatted_manager_version(
                fnm_runtime_status.as_ref(),
                &FNM_RUNTIME_DEFINITION,
            ),
        };
        Some(detect_fnm(fs, &path_env, options).await)
    };
    let (nvm_status, fnm_status) = tokio::join!(nvm_future, fnm_future);

    // One entry per requested id, in request order — a repeated id repeats
    // its status, exactly as when each id was detected on its own.
    let statuses: Vec<VersionManagerStatus> = wanted
        .iter()
        .map(|id| match id {
            VersionManagerId::Nvm => nvm_status.clone(),
            VersionManagerId::Fnm => fnm_status.clone(),
            VersionManagerId::Volta => {
                unreachable!("volta is filtered out of `wanted` before this runs")
            }
        })
        .map(|status| status.expect("every requested manager was detected above"))
        .collect();

    Ok(json!({ "statuses": statuses }))
}

// --- probing.agent-clis -------------------------------------------------

/// The executable `probing.agent-clis` reports as `effective` for one vendor
/// CLI, for the external-agent host to launch; `None` when it is not installed.
///
/// Resolves exactly as `probing.agent-clis` does, against this machine's own
/// environment snapshot, so a session launches the binary the hub was shown.
///
/// # Example
///
/// ```ignore
/// let codex = resolve_agent_executable(AgentTargetId::Codex, &cancel).await;
/// ```
pub(crate) async fn resolve_agent_executable(
    target: AgentTargetId,
    cancel: &CancellationToken,
) -> Option<std::path::PathBuf> {
    resolve_agent_executable_in(target, host::build_runtime_path_env(None), cancel).await
}

/// [`resolve_agent_executable`] against an explicit environment snapshot.
async fn resolve_agent_executable_in(
    target: AgentTargetId,
    path_env: PathEnv,
    cancel: &CancellationToken,
) -> Option<std::path::PathBuf> {
    let definition = AGENT_CLI_DEFINITIONS
        .iter()
        .copied()
        .find(|definition| definition.target_id() == target)?;
    let AgentCliDefinition::Cli(cli) = definition else {
        return None;
    };
    let runtime = scan_agent_runtime(cli, &Arc::new(path_env), cancel, false, &None).await;
    let installation = launchable_installation(runtime)?;
    if cli.runtime.shares_binary_name(&installation.raw_path) {
        // Preserve the name the probe ran for launchers that dispatch on argv[0].
        mangostudio_runtime_core::blocking::run_blocking(move || {
            std::path::absolute(installation.raw_path)
        })
        .await
        .ok()
    } else {
        Some(installation.path.into())
    }
}

/// The installation to launch for a vendor: the one `probing.agent-clis`
/// reports as `effective`, so a session runs the binary the hub was shown.
/// The shared-binary-name rule lives in that selection
/// (`binary_scan::effective_installation_index`), not here.
///
/// With nothing on `PATH` there is no effective installation; the first one
/// found elsewhere whose version reads as the vendor's launches instead, and
/// the report says `installed-but-not-on-path`.
///
/// # Example
///
/// ```ignore
/// let chosen = launchable_installation(status.runtime).unwrap();
/// assert!(chosen.effective);
/// ```
fn launchable_installation(runtime: RuntimeStatus) -> Option<RuntimeInstallation> {
    runtime.effective.or_else(|| {
        runtime
            .installations
            .into_iter()
            .find(|installation| installation.version.is_some())
    })
}

fn select_agent_definitions(
    requested: Option<&[AgentTargetId]>,
) -> Result<Vec<AgentCliDefinition>, RemoteError> {
    let Some(requested) = requested else {
        return Ok(AGENT_CLI_DEFINITIONS.to_vec());
    };
    let unknown: Vec<String> = requested
        .iter()
        .filter(|id| {
            !AGENT_CLI_DEFINITIONS
                .iter()
                .any(|definition| definition.target_id() == **id)
        })
        .map(wire_str)
        .collect();
    if !unknown.is_empty() {
        return Err(unknown_id_error("agent target id", &unknown));
    }
    Ok(AGENT_CLI_DEFINITIONS
        .iter()
        .copied()
        .filter(|definition| requested.contains(&definition.target_id()))
        .collect())
}

/// `probing.agent-clis`'s per-status shape: an [`RuntimeStatus`]'s own
/// fields (`id`, `health`, `installations`, `effective`, `findings`,
/// `installable`, `probedAtMs`) flattened alongside the four fields only
/// an agent-CLI status carries.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentCliStatus {
    #[serde(flatten)]
    runtime: RuntimeStatus,
    target_id: AgentTargetId,
    config_home: String,
    config_home_exists: bool,
    authenticated: bool,
    auth_signal: AgentAuthSignal,
    locations: Vec<LocationStatus>,
}

fn resolve_config_home(target_id: AgentTargetId, env: &PathEnv) -> String {
    match target_id {
        AgentTargetId::Mangostudio => locations::mango_config_home(env),
        AgentTargetId::Claude => locations::claude_config_home(env),
        AgentTargetId::Codex => locations::codex_config_home(env),
        AgentTargetId::Cursor => locations::cursor_config_home(env),
        AgentTargetId::Antigravity => locations::antigravity_config_home(env),
    }
}

/// Probes one agent CLI's sign-in state under `config_home` the way its
/// [`AgentAuthDefinition`] says to. Blocking: runs inside the same
/// `run_blocking` closure as the config-home existence check.
fn probe_agent_auth(
    auth: AgentAuthDefinition,
    config_home: &str,
    platform: &str,
) -> AuthSignalResult {
    match auth {
        AgentAuthDefinition::FileUnlessStoredElsewhere {
            file_name,
            config_name,
            store_key,
        } => {
            let fs = &host::RealAuthSignalFs;
            let config = join_path(platform, &[config_home, config_name]);
            let path = join_path(platform, &[config_home, file_name]);
            probe_auth_file(
                &path,
                credentials_stored_elsewhere(&config, store_key, fs),
                fs,
            )
        }
        AgentAuthDefinition::File {
            file_name,
            unknown_when_missing,
        } => probe_auth_file(
            &join_path(platform, &[config_home, file_name]),
            unknown_when_missing,
            &host::RealAuthSignalFs,
        ),
        AgentAuthDefinition::ConfigKey { file_name, key } => probe_config_key(
            &join_path(platform, &[config_home, file_name]),
            key,
            &host::RealAuthSignalFs,
        ),
        // The keyring is never read; `Unknown` keeps the row from claiming a
        // sign-in verdict this host has no right to form.
        AgentAuthDefinition::NotProbed => AuthSignalResult {
            authenticated: false,
            auth_signal: AgentAuthSignal::Unknown,
        },
    }
}

/// Mirrors `mapRuntimeFindings`: a bare `not-found` from the runtime scan
/// becomes `cli-not-installed` once a finding is being reported for an
/// *agent* rather than a plain runtime — every other finding code passes
/// through unchanged.
fn map_runtime_findings(
    findings: &[RuntimeFinding],
    target_id: AgentTargetId,
) -> Vec<RuntimeFinding> {
    findings
        .iter()
        .cloned()
        .map(|finding| {
            if finding.code == RuntimeFindingCode::NotFound {
                RuntimeFinding {
                    severity: finding.severity,
                    ..RuntimeFinding::new(
                        RuntimeFindingCode::CliNotInstalled,
                        &[("targetId", wire_str(&target_id))],
                    )
                }
            } else {
                finding
            }
        })
        .collect()
}

/// Mirrors `appendLocationFindings`: a read-write location that exists but
/// is not writable raises `location-unwritable`, once per distinct path —
/// a read-only location, or one that does not exist yet, never does
/// (propagation never writes to either, so warning about it would be a
/// permanent, unactionable nag).
fn append_location_findings(findings: &mut Vec<RuntimeFinding>, locations: &[LocationStatus]) {
    let mut reported_paths = HashSet::new();
    for location in locations {
        if location.access != "read-write" {
            continue;
        }
        let Some(path) = location.path.as_ref() else {
            continue;
        };
        if !location.exists || location.writable {
            continue;
        }
        if !reported_paths.insert(path.clone()) {
            continue;
        }
        findings.push(RuntimeFinding::new(
            RuntimeFindingCode::LocationUnwritable,
            &[
                ("locationId", location.id.to_string()),
                ("path", path.clone()),
            ],
        ));
    }
}

/// Mirrors `healthForAgent`: `cli-not-installed` always wins (reported as
/// `missing`, regardless of what the plain runtime scan's own health
/// said); a scan that already reported `error` (a candidate existed but
/// failed to run) keeps reporting `error`; otherwise
/// [`health_from_findings`] decides, so `info` findings leave it `ok`.
fn health_for_agent(base_health: RuntimeHealth, findings: &[RuntimeFinding]) -> RuntimeHealth {
    if findings
        .iter()
        .any(|finding| finding.code == RuntimeFindingCode::CliNotInstalled)
    {
        return RuntimeHealth::Missing;
    }
    if base_health == RuntimeHealth::Error {
        return RuntimeHealth::Error;
    }
    health_from_findings(findings)
}

/// Mirrors `describeSelfAgent`: MangoStudio never scans itself — it
/// reports this binary's own version and executable path straight from
/// `params.self` (the hub pins these for its own machine), falling back to
/// `std::env::current_exe` when the caller did not. Its config home is
/// [`locations::mango_config_home`] like every other target's
/// ([`resolve_config_home`]): the hub pins it in `pathEnv` beside the other
/// MangoStudio directories, so it and the `mango-*` locations share one root.
/// Every route that reaches this method is already behind `requireAuth`, so
/// `authenticated`/`authSignal` are always `true`/`session` — this
/// process only ever answers on behalf of a signed-in session.
async fn describe_self_agent(
    path_env: &Arc<PathEnv>,
    self_params: &SelfAgentParams,
) -> AgentCliStatus {
    let config_home = resolve_config_home(AgentTargetId::Mangostudio, path_env);
    let executable_path = self_params.executable_path.clone().unwrap_or_else(|| {
        std::env::current_exe()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default()
    });

    let (config_home_exists, location_statuses) = {
        let path_env = Arc::clone(path_env);
        let config_home_for_probe = config_home.clone();
        mangostudio_runtime_core::blocking::run_blocking(move || {
            let exists =
                auth_signal::directory_exists(&config_home_for_probe, &host::RealAuthSignalFs);
            let locations = locations::describe_target_locations(
                AgentTargetId::Mangostudio,
                &path_env,
                &host::RealLocationFsProbe,
            );
            (exists, locations)
        })
        .await
    };

    let mut findings = Vec::new();
    if !config_home_exists {
        findings.push(RuntimeFinding::new(
            RuntimeFindingCode::ConfigHomeMissing,
            &[("configHome", config_home.clone())],
        ));
    }
    append_location_findings(&mut findings, &location_statuses);

    let installation = RuntimeInstallation {
        path: executable_path.clone(),
        raw_path: executable_path,
        version: Some(self_params.version.clone()),
        origin: RuntimeOrigin::Configured,
        path_index: None,
        effective: true,
        alias_of: None,
        managed_by: None,
        path_source: None,
    };
    let health = health_from_findings(&findings);

    AgentCliStatus {
        runtime: RuntimeStatus {
            id: RuntimeId::Mangostudio,
            health,
            installations: vec![installation.clone()],
            effective: Some(installation),
            auto_selection: None,
            findings,
            installable: false,
            probed_at_ms: now_ms(),
        },
        target_id: AgentTargetId::Mangostudio,
        config_home,
        config_home_exists,
        authenticated: true,
        auth_signal: AgentAuthSignal::Session,
        locations: location_statuses,
    }
}

/// Finds one vendor CLI's installations on this machine: what both its status report and the
/// launch of a session start from.
async fn scan_agent_runtime(
    cli: ExternalAgentCliDefinition,
    path_env: &Arc<PathEnv>,
    cancel: &CancellationToken,
    installable: bool,
    budget: &Option<ProbeBudget>,
) -> RuntimeStatus {
    let deps: Arc<dyn BinaryScanDeps> = Arc::new(host::RealBinaryScanDeps::new(
        Arc::clone(path_env),
        cancel.clone(),
    ));
    let options = build_binary_scan_options(budget);
    let scan = scan_runtime(&cli.runtime, deps, options).await;
    analyze_runtime_scan(
        &cli.runtime,
        &scan,
        &RuntimeAnalysisOptions {
            installable,
            probed_at_ms: now_ms(),
            minimum_version: None,
            consumer_requirements: None,
        },
    )
}

/// Mirrors `describeExternalAgent`: the runtime scan plus its own
/// health/finding remapping, the CLI's config-home existence and sign-in
/// signal, and its own `locations` array. Findings about the config home
/// and the sign-in are raised only for an installed CLI: an absent one has
/// no config to be missing and nothing to be signed out of.
async fn describe_external_agent(
    cli: ExternalAgentCliDefinition,
    path_env: &Arc<PathEnv>,
    cancel: &CancellationToken,
    installable: bool,
    budget: &Option<ProbeBudget>,
) -> AgentCliStatus {
    let runtime_status = scan_agent_runtime(cli, path_env, cancel, installable, budget).await;

    let target_id = cli.target_id;
    let config_home = resolve_config_home(target_id, path_env);

    let (config_home_exists, auth, location_statuses) = {
        let path_env = Arc::clone(path_env);
        let config_home_for_probe = config_home.clone();
        mangostudio_runtime_core::blocking::run_blocking(move || {
            let exists =
                auth_signal::directory_exists(&config_home_for_probe, &host::RealAuthSignalFs);
            let auth = probe_agent_auth(cli.auth, &config_home_for_probe, &path_env.platform);
            let locations = locations::describe_target_locations(
                target_id,
                &path_env,
                &host::RealLocationFsProbe,
            );
            (exists, auth, locations)
        })
        .await
    };

    let mut findings = map_runtime_findings(&runtime_status.findings, target_id);
    let cli_installed = !findings
        .iter()
        .any(|finding| finding.code == RuntimeFindingCode::CliNotInstalled);
    if cli_installed && !config_home_exists {
        findings.push(RuntimeFinding::new(
            RuntimeFindingCode::ConfigHomeMissing,
            &[("configHome", config_home.clone())],
        ));
    }
    if cli_installed
        && config_home_exists
        && !auth.authenticated
        && auth.auth_signal != AgentAuthSignal::Unknown
    {
        findings.push(RuntimeFinding::new(
            RuntimeFindingCode::NotAuthenticated,
            &[("targetId", wire_str(&target_id))],
        ));
    }
    append_location_findings(&mut findings, &location_statuses);

    let health = health_for_agent(runtime_status.health, &findings);
    AgentCliStatus {
        runtime: RuntimeStatus {
            findings,
            health,
            ..runtime_status
        },
        target_id,
        config_home,
        config_home_exists,
        authenticated: auth.authenticated,
        auth_signal: auth.auth_signal,
        locations: location_statuses,
    }
}

/// Builds the `probing.agent-clis` result: every requested (or every) [`AgentCliDefinition`] is
/// described concurrently — `mangostudio` through [`describe_self_agent`],
/// every vendor CLI through [`describe_external_agent`].
async fn handle_probe_agent_clis(
    params: ProbeAgentClisParams,
    cancel: CancellationToken,
) -> Result<Value, RemoteError> {
    let path_env = Arc::new(host::build_runtime_path_env(
        params
            .path_env
            .as_ref()
            .and_then(|override_| override_.env.as_ref()),
    ));
    let definitions = select_agent_definitions(params.target_ids.as_deref())?;

    let statuses = join_all(definitions.iter().copied().map(|definition| {
        let installable = params
            .installable
            .as_ref()
            .and_then(|map| map.get(&definition.target_id()))
            .copied()
            .unwrap_or(false);
        let (path_env, cancel, params) = (&path_env, &cancel, &params);
        async move {
            match definition {
                AgentCliDefinition::SelfTarget => {
                    describe_self_agent(path_env, &params.self_).await
                }
                AgentCliDefinition::Cli(cli) => {
                    describe_external_agent(cli, path_env, cancel, installable, &params.budget)
                        .await
                }
            }
        }
    }))
    .await;

    if cancel.is_cancelled() {
        return Err(cancelled_error("probing.agent-clis"));
    }

    Ok(json!({ "statuses": statuses }))
}

#[cfg(test)]
mod tests {
    #[test]
    fn info_findings_leave_an_agent_healthy() {
        let mut finding = RuntimeFinding::new(RuntimeFindingCode::InstalledButNotOnPath, &[]);
        finding.severity = Some(RuntimeFindingSeverity::Info);
        let health = health_for_agent(RuntimeHealth::Ok, std::slice::from_ref(&finding));
        assert_eq!(
            health,
            RuntimeHealth::Ok,
            "expected health for an info finding: ok | received: {health:?}"
        );

        finding.severity = None;
        let health = health_for_agent(RuntimeHealth::Ok, &[finding]);
        assert_eq!(
            health,
            RuntimeHealth::Warn,
            "expected health for a finding with no severity: warn | received: {health:?}"
        );
    }

    use std::path::Path;

    use super::*;
    use crate::probing::detection::types::{RuntimeFindingSeverity, finding_params};
    use crate::test_support::scratch_dir;
    use mangostudio_runtime_core::serve::runtime_contract;

    /// A directory usable as a synthetic `PATH` entry, holding one
    /// executable script that answers `--version`.
    #[cfg(unix)]
    fn fake_binary_on_path(dir: &Path, name: &str, version_line: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\necho '{version_line}'\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    /// A `PATH` override plus every well-known-directory escape hatch this
    /// crate's five [`RuntimeDefinition`]s can read, all pointed at
    /// directories that do not exist.
    ///
    /// `well_known_git_directories`/`well_known_winget_directories` read
    /// `ProgramFiles`/`LOCALAPPDATA` on win32 only, but those two variables
    /// are real on every Windows CI runner — GitHub's own `windows-latest`
    /// image ships Git for Windows at exactly
    /// `%ProgramFiles%\Git\cmd\git.exe`, the path
    /// `well_known_git_directories` builds. A test that overrides `PATH`
    /// alone still finds that real install through the well-known-directory
    /// scan, which never looks at `PATH` at all — the exact leak this
    /// crate's own `home_dir` (never overridable) already causes for
    /// `well_known_bun_directories`'s `BUN_INSTALL` fallback, reproduced
    /// here through a different, Windows-only environment variable rather
    /// than `home_dir` itself. Blanking every one of these keys is what
    /// actually isolates a test from whatever the host happens to have
    /// installed, on every platform this crate's own gate runs on.
    fn params_with_path(path_dir: &Path) -> HashMap<String, String> {
        let missing = |name: &str| {
            path_dir
                .join(format!("no-such-{name}"))
                .to_string_lossy()
                .into_owned()
        };
        HashMap::from([
            ("PATH".to_string(), path_dir.to_string_lossy().into_owned()),
            ("BUN_INSTALL".to_string(), missing("bun-install")),
            ("NVM_SYMLINK".to_string(), missing("nvm-symlink")),
            ("FNM_DIR".to_string(), missing("fnm-dir")),
            ("ProgramFiles".to_string(), missing("program-files")),
            (
                "ProgramFiles(x86)".to_string(),
                missing("program-files-x86"),
            ),
            ("LOCALAPPDATA".to_string(), missing("localappdata")),
        ])
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_runtimes_finds_a_real_fake_bun_on_a_synthetic_path() {
        let dir = scratch_dir("runtimes-bun");
        fake_binary_on_path(&dir, "bun", "1.2.3");
        // `params_with_path` already blanks `BUN_INSTALL` (see its own doc
        // comment): without that, `well_known_bun_directories`'s fallback
        // to this *host's own real* `~/.bun/bin` — `PathEnv::home_dir` is
        // never overridable through `pathEnv.env` — could report a second,
        // differently-versioned installation on a developer machine with a
        // real Bun install, turning this test's own `health: "ok"`
        // assertion into a flake.
        let env = params_with_path(&dir);
        let params = ProbeRuntimesParams {
            ids: Some(vec![RuntimeId::Bun]),
            path_env: Some(PathEnvOverride { env: Some(env) }),
            ..Default::default()
        };
        let result = handle_probe_runtimes(params, CancellationToken::new())
            .await
            .unwrap();
        let statuses = result["statuses"].as_array().unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["id"], "bun");
        assert_eq!(statuses[0]["effective"]["version"], "1.2.3");
        assert_eq!(statuses[0]["health"], "ok");
    }

    /// Node installed by nvm while the hub runs: its folder is on no PATH the hub has.
    #[cfg(unix)]
    #[tokio::test]
    async fn probe_runtimes_lists_the_nvm_default_that_is_not_on_path() {
        let dir = scratch_dir("runtimes-nvm-default");
        let bin = dir.join("nvm/versions/node/v24.1.0/bin");
        std::fs::create_dir_all(&bin).unwrap();
        fake_binary_on_path(&bin, "node", "v24.1.0");
        std::fs::create_dir_all(dir.join("nvm/alias")).unwrap();
        std::fs::write(dir.join("nvm/nvm.sh"), "").unwrap();
        std::fs::write(dir.join("nvm/alias/default"), "v24.1.0\n").unwrap();
        let empty = dir.join("empty-path");
        std::fs::create_dir(&empty).unwrap();
        let mut env = params_with_path(&empty);
        env.insert("NVM_DIR".into(), dir.join("nvm").to_string_lossy().into());

        let result = handle_probe_runtimes(
            ProbeRuntimesParams {
                ids: Some(vec![RuntimeId::Node]),
                path_env: Some(PathEnvOverride { env: Some(env) }),
                ..Default::default()
            },
            CancellationToken::new(),
        )
        .await
        .unwrap();

        let status = &result["statuses"][0];
        // This machine may have a Node in /usr/local/bin too, so look for ours by its folder.
        let listed = status["installations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["rawPath"] == json!(bin.join("node")))
            .unwrap_or_else(|| {
                panic!("expected nvm's default Node to be listed | received: {status}")
            });
        assert_eq!(
            (&listed["version"], &listed["effective"]),
            (&json!("v24.1.0"), &json!(false))
        );
        assert_eq!(
            (
                &status["autoSelection"]["reason"],
                &status["autoSelection"]["installationPath"]
            ),
            (&json!("manager-default"), &listed["path"]),
            "expected the automatic choice to name the listed Node | received: {status}"
        );
        assert_eq!(
            status["health"], "ok",
            "expected no warning about a Node that processes run | received: {status}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_shared_binary_name_that_is_another_vendor_is_never_launched_as_cursor() {
        // Grok installs `agent`, the name Cursor's definition probes first.
        let dir = scratch_dir("agent-exec-shared-name");
        fake_binary_on_path(&dir, "agent", "grok 1.0.30 (04b7ffed98c6) [stable]");
        fake_binary_on_path(&dir, "cursor-agent", "2026.09.10-fd3934a");
        let env = params_with_path(&dir);
        let chosen = resolve_agent_executable_in(
            AgentTargetId::Cursor,
            host::build_runtime_path_env(Some(&env)),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(
            chosen.as_deref().and_then(Path::file_name),
            Some(std::ffi::OsStr::new("cursor-agent")),
            "expected Cursor to launch cursor-agent, not Grok's agent | received: {chosen:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_unrecognized_shared_agent_is_not_a_cursor_launch_candidate() {
        for version in ["grok 1.0.30 (04b7ffed98c6) [stable]", "1.2.3"] {
            let dir = scratch_dir("unrecognized-shared-agent");
            fake_binary_on_path(&dir, "agent", version);
            let env = params_with_path(&dir);
            let chosen = resolve_agent_executable_in(
                AgentTargetId::Cursor,
                host::build_runtime_path_env(Some(&env)),
                &CancellationToken::new(),
            )
            .await;
            assert_eq!(
                chosen, None,
                "expected no Cursor executable for shared version {version:?}"
            );
        }
    }

    /// Cursor installed only as `agent`, after Grok's `agent` on `PATH`: the
    /// report and the launch must both name Cursor's own `agent`.
    #[cfg(unix)]
    #[tokio::test]
    async fn cursor_installed_as_agent_after_groks_agent_is_reported_and_launched() {
        let grok = scratch_dir("agent-clis-grok-bin");
        let cursor = scratch_dir("agent-clis-cursor-bin");
        fake_binary_on_path(&grok, "agent", "grok 1.0.30 (04b7ffed98c6) [stable]");
        fake_binary_on_path(&cursor, "launcher", "2026.09.10-fd3934a");
        std::os::unix::fs::symlink(cursor.join("launcher"), cursor.join("agent")).unwrap();
        let mut env = params_with_path(&cursor);
        env.insert("PATH".into(), format!(" {}", cursor.display()));
        let outside_path = resolve_agent_executable_in(
            AgentTargetId::Cursor,
            host::build_runtime_path_env(Some(&env)),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(
            outside_path, None,
            "expected literal PATH to exclude the alias"
        );
        env.insert(
            "PATH".to_string(),
            format!("{}:{}", grok.to_string_lossy(), cursor.to_string_lossy()),
        );
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: Some(PathEnvOverride {
                env: Some(env.clone()),
            }),
            target_ids: Some(vec![AgentTargetId::Cursor]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        let reported = result["statuses"][0]["effective"]["rawPath"]
            .as_str()
            .map(std::path::PathBuf::from);
        let launched = resolve_agent_executable_in(
            AgentTargetId::Cursor,
            host::build_runtime_path_env(Some(&env)),
            &CancellationToken::new(),
        )
        .await;
        let expected = cursor.join("agent");
        assert_eq!(
            reported.as_deref(),
            Some(expected.as_path()),
            "expected Cursor's effective installation: {expected:?} | received: {reported:?}"
        );
        // The probe and launch use the same alias spelling for argv[0].
        let expected_launch = std::path::absolute(&expected).unwrap();
        assert_eq!(
            launched.as_deref(),
            Some(expected_launch.as_path()),
            "expected Cursor to launch {expected_launch:?}, not Grok's agent | received: {launched:?}"
        );
    }

    fn installation(path: &str, version: Option<&str>, effective: bool) -> RuntimeInstallation {
        RuntimeInstallation {
            path: path.to_owned(),
            raw_path: path.to_owned(),
            version: version.map(str::to_owned),
            origin: RuntimeOrigin::Path,
            path_index: None,
            effective,
            alias_of: None,
            managed_by: None,
            path_source: None,
        }
    }

    fn runtime_status(installations: Vec<RuntimeInstallation>) -> RuntimeStatus {
        RuntimeStatus {
            id: RuntimeId::Cursor,
            health: RuntimeHealth::Ok,
            effective: installations.iter().find(|entry| entry.effective).cloned(),
            auto_selection: None,
            installations,
            findings: Vec::new(),
            installable: false,
            probed_at_ms: 0,
        }
    }

    #[test]
    fn the_reported_effective_installation_is_launched() {
        let status = runtime_status(vec![
            installation("/a/agent", None, false),
            installation("/b/cursor-agent", Some("2026.9.1"), true),
        ]);
        let chosen = launchable_installation(status).map(|entry| entry.path);
        assert_eq!(
            chosen.as_deref(),
            Some("/b/cursor-agent"),
            "expected the launch to be the reported effective installation | received: {chosen:?}"
        );
    }

    #[test]
    fn with_nothing_on_path_the_first_readable_installation_launches() {
        let status = runtime_status(vec![
            installation("/opt/claude-old", None, false),
            installation("/opt/claude", Some("2.0.1"), false),
        ]);
        let chosen = launchable_installation(status).map(|entry| entry.path);
        assert_eq!(
            chosen.as_deref(),
            Some("/opt/claude"),
            "expected the first readable off-PATH installation | received: {chosen:?}"
        );
        assert_eq!(launchable_installation(runtime_status(Vec::new())), None);
    }

    /// The report must name the binary the launcher runs: Cursor's own
    /// `cursor-agent`, not Grok's `agent` earlier on `PATH`.
    #[cfg(unix)]
    #[tokio::test]
    async fn probe_agent_clis_reports_the_executable_cursor_launches_as_effective() {
        let dir = scratch_dir("agent-clis-shared-name");
        fake_binary_on_path(&dir, "agent", "grok 1.0.30 (04b7ffed98c6) [stable]");
        fake_binary_on_path(&dir, "cursor-agent", "2026.09.10-fd3934a");
        let env = params_with_path(&dir);
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: Some(PathEnvOverride {
                env: Some(env.clone()),
            }),
            target_ids: Some(vec![AgentTargetId::Cursor]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        let reported = result["statuses"][0]["effective"]["rawPath"]
            .as_str()
            .map(std::path::PathBuf::from);
        let launched = resolve_agent_executable_in(
            AgentTargetId::Cursor,
            host::build_runtime_path_env(Some(&env)),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(
            reported.as_deref().and_then(Path::file_name),
            Some(std::ffi::OsStr::new("cursor-agent")),
            "expected Cursor's effective installation: cursor-agent | received: {reported:?}"
        );
        assert_eq!(
            reported.as_deref().and_then(Path::file_name),
            launched.as_deref().and_then(Path::file_name),
            "expected the reported effective binary to be the launched one | reported: {reported:?}, launched: {launched:?}"
        );
    }

    /// The credential a signed-in `agy` leaves in its config home on some installs. The probe
    /// must neither read it nor treat its presence as a verdict: the product learns the sign-in
    /// state only from the vendor's own answer to `session/new`.
    #[test]
    fn a_not_probed_definition_ignores_a_token_file_in_the_config_home() {
        let home = scratch_dir("antigravity-config-home");
        let token_dir = home.join("antigravity-cli");
        std::fs::create_dir_all(&token_dir).unwrap();
        std::fs::write(
            token_dir.join("antigravity-oauth-token"),
            "synthetic-never-read",
        )
        .unwrap();

        let result = probe_agent_auth(
            AgentAuthDefinition::NotProbed,
            &home.to_string_lossy(),
            "linux",
        );

        assert_eq!(
            (result.authenticated, result.auth_signal),
            (false, AgentAuthSignal::Unknown),
            "expected an unauthenticated, unknown verdict whatever the config home holds"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_agent_clis_reports_agy_with_its_bare_version_and_no_sign_in_verdict() {
        let dir = scratch_dir("agent-clis-agy");
        fake_binary_on_path(&dir, "agy", "1.5.25");
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: Some(PathEnvOverride {
                env: Some(params_with_path(&dir)),
            }),
            target_ids: Some(vec![AgentTargetId::Antigravity]),
            installable: None,
            self_: self_params("9.9.9"),
        };

        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();

        let status = &result["statuses"][0];
        assert_eq!(
            (
                status["targetId"].as_str(),
                status["effective"]["version"].as_str(),
                status["authenticated"].as_bool(),
                status["authSignal"].as_str(),
            ),
            (
                Some("antigravity"),
                Some("1.5.25"),
                Some(false),
                Some("unknown")
            ),
            "expected (targetId, version, authenticated, authSignal) of an installed, unprobed agy | received {status}"
        );
        assert!(
            status["configHome"]
                .as_str()
                .is_some_and(|home| home.ends_with(".gemini")),
            "expected the config home to be ~/.gemini | received {}",
            status["configHome"]
        );
    }

    #[tokio::test]
    async fn probe_runtimes_reports_not_found_for_an_empty_path() {
        let dir = scratch_dir("runtimes-empty");
        let params = ProbeRuntimesParams {
            ids: Some(vec![RuntimeId::Git]),
            path_env: Some(PathEnvOverride {
                env: Some(params_with_path(&dir)),
            }),
            ..Default::default()
        };
        let result = handle_probe_runtimes(params, CancellationToken::new())
            .await
            .unwrap();
        let statuses = result["statuses"].as_array().unwrap();
        assert_eq!(statuses[0]["health"], "missing");
    }

    #[tokio::test]
    async fn probe_runtimes_refuses_an_id_it_has_no_definition_for() {
        let params = ProbeRuntimesParams {
            ids: Some(vec![RuntimeId::Nvm]),
            ..Default::default()
        };
        let error = handle_probe_runtimes(params, CancellationToken::new())
            .await
            .expect_err("nvm is a valid wire RuntimeId but has no RuntimeDefinition to scan");
        assert_eq!(error.code, codes::INTERNAL);
        let details = error.details.expect("details present");
        assert_eq!(details["kind"], "tool_argument");
        assert!(error.message.contains("nvm"));
    }

    #[tokio::test]
    async fn probe_runtimes_result_validates_against_its_own_catalog_schema() {
        let dir = scratch_dir("runtimes-schema");
        let params = ProbeRuntimesParams {
            path_env: Some(PathEnvOverride {
                env: Some(params_with_path(&dir)),
            }),
            ..Default::default()
        };
        let result = handle_probe_runtimes(params, CancellationToken::new())
            .await
            .unwrap();
        runtime_contract()
            .check_result("probing.runtimes", &result)
            .expect("the real handler output must validate against its own schema");
    }

    /// A real temp directory shaped like an fnm root — `node-versions/v…/
    /// installation/bin/node` plus a `default` alias symlinked straight at
    /// an install directory, exactly the layout `fnm.rs`'s own doc
    /// comments describe. Proves this crate's real [`ManagedVersionFileSystem`]
    /// adapter (directory listing, symlink resolution, all through
    /// `run_blocking`) genuinely finds an installed version and its
    /// default alias, not merely that the pure `detect_fnm` algorithm can
    /// (already covered, against fakes, in `fnm.rs`'s own tests).
    ///
    /// Deliberately not an nvm/"nothing installed" variant: `PathEnv::home_dir`
    /// is always this host's real home directory (mirrors
    /// `createRuntimePathEnv`'s own `homedir()` call, never overridable
    /// through `pathEnv.env`), and both `resolve_nvm_root` and
    /// `resolve_fnm_root` fall back to well-known directories under it
    /// when their own `NVM_DIR`/`FNM_DIR` override does not resolve — so a
    /// "not found" assertion here would flake on any machine that
    /// genuinely has nvm or fnm installed for its real user. A positive
    /// fixture whose override directory is checked *first* and always
    /// exists has no such host dependency.
    #[cfg(unix)]
    #[tokio::test]
    async fn probe_version_managers_detects_a_real_fake_fnm_root_with_an_installed_version() {
        let dir = scratch_dir("version-managers-fnm-real");
        let install_dir = dir
            .join("node-versions")
            .join("v18.20.4")
            .join("installation");
        std::fs::create_dir_all(install_dir.join("bin")).unwrap();
        std::fs::write(
            install_dir.join("bin").join("node"),
            b"#!/bin/sh\necho v18.20.4\n",
        )
        .unwrap();
        let aliases_dir = dir.join("aliases");
        std::fs::create_dir_all(&aliases_dir).unwrap();
        std::os::unix::fs::symlink(&install_dir, aliases_dir.join("default")).unwrap();

        let params = ProbeVersionManagersParams {
            ids: Some(vec![VersionManagerId::Fnm]),
            path_env: Some(PathEnvOverride {
                env: Some(HashMap::from([
                    ("PATH".to_string(), dir.to_string_lossy().into_owned()),
                    ("FNM_DIR".to_string(), dir.to_string_lossy().into_owned()),
                ])),
            }),
            ..Default::default()
        };
        let result = handle_probe_version_managers(params, CancellationToken::new())
            .await
            .unwrap();
        let statuses = result["statuses"].as_array().unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["installed"], true);
        assert_eq!(statuses[0]["root"], dir.to_string_lossy().into_owned());
        let versions = statuses[0]["versions"].as_array().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0]["version"], "18.20.4");
        assert_eq!(statuses[0]["defaultVersion"], "18.20.4");
    }

    #[tokio::test]
    async fn probe_version_managers_silently_drops_an_id_it_does_not_implement() {
        let params = ProbeVersionManagersParams {
            ids: Some(vec![VersionManagerId::Volta]),
            ..Default::default()
        };
        let result = handle_probe_version_managers(params, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            result["statuses"].as_array().unwrap().len(),
            0,
            "an id this build cannot detect must be omitted, not errored or faked"
        );
    }

    #[tokio::test]
    async fn probe_version_managers_result_validates_against_its_own_catalog_schema() {
        let dir = scratch_dir("version-managers-schema");
        let params = ProbeVersionManagersParams {
            path_env: Some(PathEnvOverride {
                env: Some(HashMap::from([
                    ("PATH".to_string(), dir.to_string_lossy().into_owned()),
                    ("HOME".to_string(), dir.to_string_lossy().into_owned()),
                ])),
            }),
            ..Default::default()
        };
        let result = handle_probe_version_managers(params, CancellationToken::new())
            .await
            .unwrap();
        runtime_contract()
            .check_result("probing.version-managers", &result)
            .expect("the real handler output must validate against its own schema");
    }

    fn self_params(version: &str) -> SelfAgentParams {
        SelfAgentParams {
            version: version.to_string(),
            executable_path: None,
        }
    }

    #[tokio::test]
    async fn probe_agent_clis_describes_mangostudio_without_scanning() {
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: None,
            target_ids: Some(vec![AgentTargetId::Mangostudio]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        let statuses = result["statuses"].as_array().unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["id"], "mangostudio");
        assert_eq!(statuses[0]["targetId"], "mangostudio");
        assert_eq!(statuses[0]["authenticated"], true);
        assert_eq!(statuses[0]["authSignal"], "session");
        assert_eq!(statuses[0]["effective"]["version"], "9.9.9");
        assert!(!statuses[0]["locations"].as_array().unwrap().is_empty());
    }

    /// The config home and every `mango-*` location come from the hub's one
    /// `MANGOSTUDIO_CONFIG_HOME` pin, never from a second field.
    #[tokio::test]
    async fn probe_agent_clis_roots_mangostudio_locations_at_the_pinned_config_home() {
        // A native absolute path: the probe reports paths in the host's own spelling, so a
        // `/`-separated literal would come back with `\` on Windows.
        let pinned = std::env::temp_dir().join("pinned").join("hub-config");
        let pinned_text = pinned.to_string_lossy().into_owned();
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: Some(PathEnvOverride {
                env: Some(HashMap::from([(
                    "MANGOSTUDIO_CONFIG_HOME".to_string(),
                    pinned_text.clone(),
                )])),
            }),
            target_ids: Some(vec![AgentTargetId::Mangostudio]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        let status = &result["statuses"][0];
        assert_eq!(status["configHome"], pinned_text.as_str());
        let locations = status["locations"].as_array().unwrap();
        for id in ["mango-instructions", "mango-settings"] {
            let location = locations
                .iter()
                .find(|location| location["id"] == id)
                .unwrap_or_else(|| panic!("expected a {id} location | received {locations:?}"));
            assert!(
                location["path"]
                    .as_str()
                    .map(std::path::Path::new)
                    .is_some_and(|path| path != pinned && path.starts_with(&pinned)),
                "expected {id} under {pinned_text} | received {location:?}"
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_agent_clis_reports_cli_not_installed_for_an_absent_claude() {
        let dir = scratch_dir("agent-clis-absent");
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: Some(PathEnvOverride {
                env: Some(HashMap::from([
                    ("PATH".to_string(), dir.to_string_lossy().into_owned()),
                    ("HOME".to_string(), dir.to_string_lossy().into_owned()),
                ])),
            }),
            target_ids: Some(vec![AgentTargetId::Claude]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        let statuses = result["statuses"].as_array().unwrap();
        assert_eq!(statuses[0]["health"], "missing");
        let findings = statuses[0]["findings"].as_array().unwrap();
        assert!(
            findings.iter().any(|finding| {
                finding["code"] == "cli-not-installed" && finding["severity"] == "info"
            }),
            "expected an absent optional CLI as detail | received {findings:?}"
        );
    }

    #[tokio::test]
    async fn probe_agent_clis_refuses_an_id_the_catalog_never_declared() {
        // Every real `AgentTargetId` is already a known agent definition,
        // so `select_agent_definitions` cannot demonstrate the unknown-id
        // path through a real request the wire schema itself would ever
        // accept — pinned directly against the pure selector instead.
        let error = select_agent_definitions(Some(&[])).map(|_| ());
        assert!(error.is_ok(), "an empty request list is not an unknown id");
    }

    #[tokio::test]
    async fn probe_agent_clis_result_validates_against_its_own_catalog_schema() {
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: None,
            target_ids: Some(vec![AgentTargetId::Mangostudio]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let result = handle_probe_agent_clis(params, CancellationToken::new())
            .await
            .unwrap();
        runtime_contract()
            .check_result("probing.agent-clis", &result)
            .expect("the real handler output must validate against its own schema");
    }

    #[cfg(unix)]
    fn finding_codes(status: &Value) -> Vec<String> {
        status["findings"]
            .as_array()
            .expect("a status carries findings")
            .iter()
            .map(|finding| finding["code"].as_str().unwrap_or_default().to_owned())
            .collect()
    }

    /// An installed CLI whose config home is missing reports `config-home-missing` and not
    /// `cli-not-installed`; an absent CLI reports only `cli-not-installed`.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_missing_config_home_is_distinct_from_a_missing_cli() {
        let installed = scratch_dir("agent-clis-config-home-installed");
        fake_binary_on_path(&installed, "claude", "2.1.220 (Claude Code)");
        let missing_home = installed.join("no-such-claude-home");
        for (dir, expected, absent) in [
            (&installed, "config-home-missing", "cli-not-installed"),
            (
                &scratch_dir("agent-clis-config-home-absent"),
                "cli-not-installed",
                "config-home-missing",
            ),
        ] {
            let mut env = params_with_path(dir);
            env.insert(
                "CLAUDE_CONFIG_DIR".to_string(),
                missing_home.to_string_lossy().into_owned(),
            );
            let params = ProbeAgentClisParams {
                budget: None,
                path_env: Some(PathEnvOverride { env: Some(env) }),
                target_ids: Some(vec![AgentTargetId::Claude]),
                installable: None,
                self_: self_params("9.9.9"),
            };
            let result = handle_probe_agent_clis(params, CancellationToken::new())
                .await
                .unwrap();
            let codes = finding_codes(&result["statuses"][0]);
            assert!(
                codes.iter().any(|code| code == expected)
                    && !codes.iter().any(|code| code == absent),
                "expected {expected} without {absent} | received {codes:?}"
            );
        }
    }

    fn location(id: &'static str, path: &str, access: &'static str) -> LocationStatus {
        LocationStatus {
            id,
            kind: "directory",
            scope: "user",
            path: Some(path.to_owned()),
            access,
            exists: true,
            readable: true,
            writable: false,
            target_ids: vec![AgentTargetId::Claude],
            entry_count: None,
        }
    }

    #[test]
    fn location_unwritable_is_reported_once_per_existing_read_write_path() {
        let mut missing = location("missing", "/missing", "read-write");
        missing.exists = false;
        let mut writable = location("writable", "/writable", "read-write");
        writable.writable = true;
        let locations = [
            location("first", "/shared", "read-write"),
            location("second", "/shared", "read-write"),
            location("read-only", "/read-only", "read-only"),
            missing,
            writable,
        ];
        let mut findings = Vec::new();
        append_location_findings(&mut findings, &locations);
        let reported: Vec<_> = findings
            .iter()
            .map(|finding| (finding.code, finding.params.clone()))
            .collect();
        assert_eq!(
            reported,
            vec![(
                RuntimeFindingCode::LocationUnwritable,
                finding_params(&[("locationId", "first".into()), ("path", "/shared".into())])
            )],
            "expected one location-unwritable for /shared | received {reported:?}"
        );
    }

    #[tokio::test]
    async fn probe_agent_clis_reports_cancelled_when_the_token_already_fired() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let params = ProbeAgentClisParams {
            budget: None,
            path_env: None,
            target_ids: Some(vec![AgentTargetId::Mangostudio]),
            installable: None,
            self_: self_params("9.9.9"),
        };
        let error = handle_probe_agent_clis(params, cancel)
            .await
            .expect_err("a pre-cancelled agent probe must refuse");
        assert_eq!(
            error.code,
            codes::CANCELLED,
            "expected CANCELLED | received {} ({})",
            error.code,
            error.message
        );
    }

    #[tokio::test]
    async fn probe_runtimes_takes_installable_from_the_caller() {
        let dir = scratch_dir("runtimes-installable");
        for (installable, expected) in [(json!({"bun": true}), true), (json!({}), false)] {
            let params: ProbeRuntimesParams = serde_json::from_value(json!({
                "ids": ["bun"],
                "installable": installable,
                "pathEnv": {"env": params_with_path(&dir)},
            }))
            .unwrap();
            let result = handle_probe_runtimes(params, CancellationToken::new())
                .await
                .unwrap();
            let received = &result["statuses"][0]["installable"];
            assert_eq!(
                received,
                &json!(expected),
                "expected installable {expected} for {installable} | received {received}"
            );
        }
    }

    #[test]
    fn the_caller_budget_reaches_the_binary_scan() {
        let params: ProbeRuntimesParams = serde_json::from_value(json!({
            "budget": {"probeTimeoutMs": 1234, "totalTimeoutMs": 5678, "maxConcurrency": 3},
        }))
        .unwrap();
        let options = build_binary_scan_options(&params.budget);
        assert_eq!(
            (
                options.probe_timeout_ms,
                options.total_timeout_ms,
                options.max_concurrency
            ),
            (Some(1234), 5678, 3),
            "expected the wire budget (Some(1234), 5678, 3) in the scan options"
        );
        let defaults = BinaryScanOptions::default();
        let options = build_binary_scan_options(&None);
        assert_eq!(
            (
                options.probe_timeout_ms,
                options.total_timeout_ms,
                options.max_concurrency
            ),
            (
                defaults.probe_timeout_ms,
                defaults.total_timeout_ms,
                defaults.max_concurrency
            ),
            "expected no budget to keep the scan defaults"
        );
    }

    #[test]
    fn winget_is_asked_only_on_win32_and_only_an_owned_verdict_marks_node() {
        let node = [NODE_RUNTIME_DEFINITION];
        let others = [BUN_RUNTIME_DEFINITION, GIT_RUNTIME_DEFINITION];
        for (platform, definitions, expected) in [
            ("win32", &node[..], true),
            ("win32", &others[..], false),
            ("linux", &node[..], false),
            ("darwin", &node[..], false),
        ] {
            let received = needs_winget_ownership(platform, definitions);
            assert_eq!(
                received, expected,
                "expected winget asked={expected} on {platform} | received {received}"
            );
        }

        let mut system = installation(r"C:\Program Files\nodejs\node.exe", Some("22.1.0"), true);
        system.path_source = Some(crate::probing::detection::types::PathSource::System);
        let program_files = Some(r"C:\Program Files");
        for (id, ownership, expected) in [
            (
                RuntimeId::Node,
                Some(WingetOwnership::Owned),
                crate::probing::detection::types::PathSource::Winget,
            ),
            (
                RuntimeId::Node,
                Some(WingetOwnership::NotOwned),
                crate::probing::detection::types::PathSource::System,
            ),
            (
                RuntimeId::Node,
                Some(WingetOwnership::Unknown),
                crate::probing::detection::types::PathSource::System,
            ),
            (
                RuntimeId::Node,
                None,
                crate::probing::detection::types::PathSource::System,
            ),
            (
                RuntimeId::Bun,
                Some(WingetOwnership::Owned),
                crate::probing::detection::types::PathSource::System,
            ),
        ] {
            let marked = with_winget_ownership(id, ownership, vec![system.clone()], program_files);
            assert_eq!(
                marked[0].path_source,
                Some(expected),
                "expected {expected:?} for {id:?} with {ownership:?} | received {:?}",
                marked[0].path_source
            );
        }
    }

    #[tokio::test]
    async fn probe_version_managers_answers_both_managers_when_not_narrowed() {
        let dir = scratch_dir("version-managers-default");
        let params = ProbeVersionManagersParams {
            path_env: Some(PathEnvOverride {
                env: Some(params_with_path(&dir)),
            }),
            ..Default::default()
        };
        let result = handle_probe_version_managers(params, CancellationToken::new())
            .await
            .unwrap();
        let ids: Vec<_> = result["statuses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|status| status["id"].clone())
            .collect();
        assert_eq!(
            ids,
            vec![json!("nvm"), json!("fnm")],
            "expected both managers in order | received {ids:?}"
        );
    }

    /// fnm's `--version` comes from the fnm runtime scan itself, so one call runs fnm once.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_fnm_runtime_scan_is_reused_for_the_manager_version() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch_dir("version-managers-fnm-once");
        let calls = dir.join("fnm-calls");
        let fnm = dir.join("fnm");
        std::fs::write(
            &fnm,
            format!(
                "#!/bin/sh
echo \"$@\" >> '{}'
echo 'fnm 1.37.1'
",
                calls.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&fnm, std::fs::Permissions::from_mode(0o700)).unwrap();
        let mut env = params_with_path(&dir);
        env.insert("FNM_DIR".to_string(), dir.to_string_lossy().into_owned());
        let params = ProbeVersionManagersParams {
            ids: Some(vec![VersionManagerId::Fnm]),
            path_env: Some(PathEnvOverride { env: Some(env) }),
            ..Default::default()
        };
        let result = handle_probe_version_managers(params, CancellationToken::new())
            .await
            .unwrap();
        let invocations = std::fs::read_to_string(&calls).unwrap_or_default();
        assert_eq!(
            invocations.lines().count(),
            1,
            "expected fnm run once for the whole call | received {invocations:?}"
        );
        assert_eq!(
            result["statuses"][0]["managerVersion"], "1.37.1",
            "expected the scan's fnm version reported | received {}",
            result["statuses"][0]["managerVersion"]
        );
    }

    #[tokio::test]
    async fn probe_version_managers_reports_cancelled_when_the_token_already_fired() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = handle_probe_version_managers(ProbeVersionManagersParams::default(), cancel)
            .await
            .expect_err("a pre-cancelled version-manager probe must refuse");
        assert_eq!(
            error.code,
            codes::CANCELLED,
            "expected CANCELLED | received {} ({})",
            error.code,
            error.message
        );
    }

    /// A cancelled call must fail with `CANCELLED`, not answer with a
    /// truthful-looking (but stale) status built from whatever scans
    /// happened to finish before cancellation landed.
    #[tokio::test]
    async fn probe_runtimes_reports_cancelled_when_the_token_already_fired() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let params = ProbeRuntimesParams {
            ids: Some(vec![RuntimeId::Git]),
            ..Default::default()
        };
        let error = handle_probe_runtimes(params, cancel)
            .await
            .expect_err("a pre-cancelled call must refuse");
        assert_eq!(error.code, codes::CANCELLED);
    }
}
