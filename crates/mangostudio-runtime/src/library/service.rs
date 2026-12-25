//! The five `library.*` read handlers and their registration.
//!
//! Every handler re-reads consent before touching the filesystem (the
//! registry's guard already refused a denied call; this keeps a mid-call
//! consent change honest, as the filesystem methods do), resolves this
//! host's own [`PathEnv`] through the one seam
//! [`crate::probing::host::build_runtime_path_env`], and runs its blocking
//! work on the library's bounded workers.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::CallContext;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::cache::{LibraryCache, cancelled, check_cancelled};
use super::discovery::{LocationSettings, ScanDeps, resolve_scan_targets, scan_library};
use super::fs::{LibraryFs, NativeLibraryFs};
use super::in_time::{READ_LIMIT, read_in_time};
use super::read::{library_location_root, read_library_content};
use super::settings_sources::read_settings_sources;
use super::shared_copies::{LibraryCopies, LibrarySharing};
use super::tree::{TreeError, read_library_tree};
use super::types::{ReadResult, ReadTreeResult, ScanResult};
use super::workers::run_library_blocking;
use crate::blocking::run_blocking;
use crate::consent::source::ConsentSource;
use crate::ports::wall_clock::epoch_millis;
use crate::probing::detection::path_env::PathEnv;
use crate::probing::host::{RealLocationFsProbe, build_runtime_path_env};
use crate::probing::locations::{
    LOCATION_DEFINITIONS, LocationFsProbe, LocationStatus, describe_location,
};
use crate::registry::Registry;
use crate::tool_argument::tool_argument;

/// `RuntimeLibraryPathEnvParams`: variables merged over this host's own
/// environment. `workspaceRoot` is accepted and unused — no registered
/// location is workspace-scoped yet, exactly as in TypeScript.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PathEnvParams {
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    #[serde(default)]
    #[allow(dead_code)]
    pub workspace_root: Option<String>,
}

/// `RuntimeLibraryScanParams`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanParams {
    pub location_settings: LocationSettings,
    #[serde(default)]
    pub force: Option<bool>,
    #[serde(default)]
    pub kinds: Option<Vec<String>>,
    #[serde(default)]
    pub location_path_overrides: Option<HashMap<String, String>>,
    #[serde(default)]
    pub sharing: Option<bool>,
    #[serde(default)]
    pub path_env: Option<PathEnvParams>,
}

/// `RuntimeLibraryScanResult`.
#[derive(Debug, Serialize)]
pub(crate) struct ScanAnswer {
    #[serde(flatten)]
    pub scan: ScanResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sharing: Option<LibrarySharing>,
}

/// `RuntimeLibraryReadParams`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadParams {
    pub path: String,
    pub location_id: String,
    #[serde(default)]
    pub path_env: Option<PathEnvParams>,
    #[serde(default)]
    pub max_bytes: Option<f64>,
    #[serde(default)]
    pub truncate_oversize: Option<bool>,
}

/// `RuntimeLibraryReadTreeParams`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadTreeParams {
    pub path: String,
    pub location_id: String,
    #[serde(default)]
    pub path_env: Option<PathEnvParams>,
}

/// `RuntimeLibraryLocationsParams` and `RuntimeLibrarySettingsSourcesParams`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PathEnvOnlyParams {
    #[serde(default)]
    pub path_env: Option<PathEnvParams>,
}

/// Builds a [`PathEnv`] from the request's `pathEnv.env` overrides.
pub(crate) type PathEnvFactory =
    Arc<dyn Fn(Option<&HashMap<String, String>>) -> PathEnv + Send + Sync>;

/// The handlers' shared state; see the module docs.
pub(crate) struct LibraryService {
    pub consent: Arc<ConsentSource>,
    pub path_env: PathEnvFactory,
    pub scan: ScanDeps,
}

fn unresolved(location_id: &str) -> String {
    format!("Library location \"{location_id}\" does not resolve on this machine.")
}

/// Describes every registered location, in registry order. One that does not
/// answer in time is there but unreadable, so nothing is written to it.
pub(crate) fn describe_locations(
    limit: Duration,
    env: &PathEnv,
    probe: Arc<dyn LocationFsProbe>,
) -> Vec<LocationStatus> {
    let reads = LOCATION_DEFINITIONS.iter().map(|location| {
        let (env, probe) = (env.clone(), Arc::clone(&probe));
        let path = (location.resolve_path)(&env).unwrap_or_default();
        (path, move || {
            describe_location(location, &env, probe.as_ref())
        })
    });
    let described = LOCATION_DEFINITIONS.iter().zip(read_in_time(limit, reads));
    described
        .map(|(location, status)| {
            status.unwrap_or_else(|| LocationStatus {
                id: location.id,
                kind: location.kind,
                scope: location.scope,
                path: (location.resolve_path)(env),
                access: location.access,
                exists: true,
                readable: false,
                writable: false,
                target_ids: location.read_by.to_vec(),
                entry_count: None,
            })
        })
        .collect()
}

impl LibraryService {
    /// The production service: this machine's filesystem, clock, stderr
    /// diagnostics, and the process-wide memo every session shares.
    pub(crate) fn native(consent: ConsentSource) -> Self {
        static CACHE: OnceLock<Arc<LibraryCache>> = OnceLock::new();
        let fs: Arc<dyn LibraryFs> = Arc::new(NativeLibraryFs);
        Self {
            consent: Arc::new(consent),
            path_env: Arc::new(build_runtime_path_env),
            scan: ScanDeps {
                cache: Arc::clone(CACHE.get_or_init(|| Arc::new(LibraryCache::default()))),
                fs,
                platform: crate::health::node_platform().to_string(),
                now_ms: Arc::new(|| epoch_millis(std::time::SystemTime::now())),
                warn: Arc::new(|message: &str| eprintln!("{message}")),
            },
        }
    }

    fn env(&self, params: Option<&PathEnvParams>) -> PathEnv {
        (self.path_env)(params.and_then(|params| params.env.as_ref()))
    }

    /// `library.scan`.
    pub(crate) async fn scan(
        &self,
        params: ScanParams,
        cancel: CancellationToken,
    ) -> Result<ScanResult, RemoteError> {
        check_cancelled(&cancel)?;
        // The shared pool rather than a library permit: a consent re-read
        // must never queue behind other scans' walks.
        let consent = Arc::clone(&self.consent);
        run_blocking(move || consent.require_declared("library.scan")).await?;
        let env = self.env(params.path_env.as_ref());
        let targets = resolve_scan_targets(
            &params.location_settings,
            &env,
            params.kinds.as_deref(),
            params.location_path_overrides.as_ref(),
        );
        scan_library(&self.scan, targets, params.force == Some(true), &cancel).await
    }

    /// `library.scan` with the sharing report when the hub asks for it. The
    /// report looks at switched-off locations too, which must not hold up a
    /// scan that only shows the library.
    pub(crate) async fn scan_and_sharing(
        &self,
        params: ScanParams,
        cancel: CancellationToken,
    ) -> Result<ScanAnswer, RemoteError> {
        let env = (params.sharing == Some(true)).then(|| self.env(params.path_env.as_ref()));
        let scan = self.scan(params, cancel.clone()).await?;
        check_cancelled(&cancel)?;
        let sharing = match env {
            Some(env) => {
                Some(run_library_blocking(move || LibraryCopies::read(&env).report()).await)
            }
            None => None,
        };
        Ok(ScanAnswer { scan, sharing })
    }

    /// `library.read`.
    pub(crate) async fn read(
        &self,
        params: ReadParams,
        cancel: CancellationToken,
    ) -> Result<ReadResult, RemoteError> {
        check_cancelled(&cancel)?;
        let env = self.env(params.path_env.as_ref());
        let consent = Arc::clone(&self.consent);
        run_library_blocking(move || {
            consent.require_declared("library.read")?;
            let Some(root) = library_location_root(&params.location_id, &env) else {
                return Ok(ReadResult::denied(unresolved(&params.location_id)));
            };
            let truncate = params.truncate_oversize == Some(true);
            read_library_content(&params.path, &root, params.max_bytes, truncate)
                .map_err(|error| tool_argument(error.0))
        })
        .await
    }

    /// `library.read-tree`.
    pub(crate) async fn read_tree(
        &self,
        params: ReadTreeParams,
        cancel: CancellationToken,
    ) -> Result<ReadTreeResult, RemoteError> {
        check_cancelled(&cancel)?;
        let env = self.env(params.path_env.as_ref());
        let consent = Arc::clone(&self.consent);
        let fs = Arc::clone(&self.scan.fs);
        let platform = self.scan.platform.clone();
        let walk_cancel = cancel.clone();
        let outcome = run_library_blocking(move || {
            consent
                .require_declared("library.read-tree")
                .map_err(TreeError::Refused)?;
            let Some(root) = library_location_root(&params.location_id, &env) else {
                return Err(TreeError::Denied(unresolved(&params.location_id)));
            };
            read_library_tree(fs.as_ref(), &params.path, &root, &platform, &walk_cancel)
        })
        .await;
        match outcome {
            Ok(result) => {
                check_cancelled(&cancel)?;
                Ok(result)
            }
            Err(TreeError::Denied(reason)) => Ok(ReadTreeResult::denied(reason)),
            Err(TreeError::Cancelled) => Err(cancelled()),
            Err(TreeError::Failed(message)) => Err(RemoteError::new(codes::INTERNAL, message)),
            Err(TreeError::Refused(error)) => Err(error),
        }
    }

    /// `library.locations`: every registered location, described on this
    /// machine, in registry order.
    pub(crate) async fn locations(
        &self,
        params: PathEnvOnlyParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        check_cancelled(&cancel)?;
        let env = self.env(params.path_env.as_ref());
        let consent = Arc::clone(&self.consent);
        let locations = run_library_blocking(move || {
            consent.require_declared("library.locations")?;
            let probe = Arc::new(RealLocationFsProbe);
            Ok::<_, RemoteError>(describe_locations(READ_LIMIT, &env, probe))
        })
        .await?;
        Ok(json!({ "locations": locations }))
    }

    /// `library.settings-sources`.
    pub(crate) async fn settings_sources(
        &self,
        params: PathEnvOnlyParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        check_cancelled(&cancel)?;
        let env = self.env(params.path_env.as_ref());
        let consent = Arc::clone(&self.consent);
        let sources = run_library_blocking(move || {
            consent.require_declared("library.settings-sources")?;
            Ok::<_, RemoteError>(read_settings_sources(&env))
        })
        .await?;
        serde_json::to_value(sources).map_err(|error| {
            RemoteError::new(
                codes::INTERNAL,
                format!("Cannot encode settings sources: {error}."),
            )
        })
    }
}

/// Registers all ten `library.*` methods: the five reads here and the
/// write lane in [`super::mutation`], sharing one consent source and one
/// path seam.
pub(crate) fn register(registry: Registry, consent: ConsentSource) -> Registry {
    let reads = Arc::new(LibraryService::native(consent));
    let writes = Arc::new(super::mutation::MutationService::native(
        Arc::clone(&reads.consent),
        Arc::clone(&reads.path_env),
    ));
    super::mutation::register(register_service(registry, reads), writes)
}

pub(crate) fn register_service(registry: Registry, service: Arc<LibraryService>) -> Registry {
    let scan = Arc::clone(&service);
    let read = Arc::clone(&service);
    let tree = Arc::clone(&service);
    let locations = Arc::clone(&service);
    registry
        .implement(
            "library.scan",
            move |params: ScanParams, context: CallContext| {
                let service = Arc::clone(&scan);
                async move {
                    service
                        .scan_and_sharing(params, context.cancel().clone())
                        .await
                }
            },
        )
        .implement(
            "library.read",
            move |params: ReadParams, context: CallContext| {
                let service = Arc::clone(&read);
                async move { service.read(params, context.cancel().clone()).await }
            },
        )
        .implement(
            "library.read-tree",
            move |params: ReadTreeParams, context: CallContext| {
                let service = Arc::clone(&tree);
                async move { service.read_tree(params, context.cancel().clone()).await }
            },
        )
        .implement(
            "library.locations",
            move |params: PathEnvOnlyParams, context: CallContext| {
                let service = Arc::clone(&locations);
                async move { service.locations(params, context.cancel().clone()).await }
            },
        )
        .implement(
            "library.settings-sources",
            move |params: PathEnvOnlyParams, context: CallContext| {
                let service = Arc::clone(&service);
                async move {
                    service
                        .settings_sources(params, context.cancel().clone())
                        .await
                }
            },
        )
}
