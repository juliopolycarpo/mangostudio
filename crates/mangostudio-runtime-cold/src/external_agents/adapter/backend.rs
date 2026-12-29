//! Concrete harness factory and host/cancellation adaptation.
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use mango_agent_acp::SessionModeIds;
use mango_agent_acp::deadlines::Deadlines as AcpDeadlines;
use mango_agent_claude::deadlines::Deadlines as ClaudeDeadlines;
use mango_agent_codex::account::{AccountFingerprintKey, CodexAccount};
use mango_agent_codex::deadlines::Deadlines as CodexDeadlines;
use mango_external_agents::{
    CancelToken, EnvSource, Harness, HostContext, Limits, ProcessLauncher,
};
use tokio_util::sync::CancellationToken;

use super::super::port::{self, AccountKey, AgentBackend, AgentResult, Host};
use super::super::supervisor::PortFuture;
use super::super::wire::{self, TargetId};
use super::{failure, map, session};
use mangostudio_runtime_core::diagnostics::{DiagnosticSink, StderrDiagnostics, diagnostic_line};

// Four 2MiB UTF-8 Text resources can expand to 48MiB of JSON. The shared runtime
// prompt allows another 6MiB when every unit needs six-byte escaping. 55MiB also
// covers bounded metadata/native IDs and leaves more than 512KiB for small controls.
// Incoming messages/events, line limits, attachment caps and deadlines stay in Limits.
// The SDK reads this number as the bound of ONE outgoing ACP frame and lets the queue
// (the frame being written included) hold twice it, so one ACP session can hold up to
// 110MiB of outgoing frames, not 55MiB.
const ACP_OUTBOUND_BUFFER_BYTES: usize = 55 * 1024 * 1024;

#[cfg(test)]
#[path = "prompt_budget_tests.rs"]
mod prompt_budget_tests;

#[cfg(test)]
#[path = "close_budget_tests.rs"]
mod close_budget_tests;

#[cfg(test)]
#[path = "hub_retry_window_tests.rs"]
mod hub_retry_window_tests;

#[cfg(test)]
#[path = "hub_sign_in_tests.rs"]
mod hub_sign_in_tests;

/// The longest a `target` session's `close` can take under `limits`, counted from the call to
/// `close`.
///
/// Each harness crate computes its own figure from the same `Limits` the harness runs with
/// (`Deadlines::from_limits(limits).close_worst_case()`), so a change to what a close waits on
/// moves this bound with the SDK instead of leaving a hand-copied formula behind. At the default
/// limits that is 29 s for an ACP target (Cursor, Antigravity), 36 s for Codex and 24 s for Claude.
///
/// It is the right number for the supervisor's timer because that timer starts at the call:
/// `finish_close` (a requested or revoked close, and a registration refused after the open
/// finished) and the late-open cleanup both wrap `session.close(..)` directly, and nothing awaits
/// a turn before it. It is not the longer figures the old hand formulas used (34 s for an ACP
/// agent's exit, 41 s for a Codex inbound overflow): those are measured from the event, and a
/// `close` called inside that window is still bounded by this number from its own call. The
/// cleanup allowance (`cleanup_timeout`, added by the supervisor) stays on top because the adapter
/// settles a failed close's cleanup handle inside the same timed span; it spends only
/// `failure::close_settle_bound` of it, so the supervisor's timer ends strictly after the adapter's.
///
/// The launcher is the runtime's own, not the SDK's `TokioLauncher`, and the SDK's Claude figure
/// holds for any launcher. Sums saturate in the SDK, so a limit near `Duration::MAX` stays a bound
/// rather than a panic.
///
/// ```ignore
/// let bound = close_budget(&Limits::default(), TargetId::Cursor); // 29 s
/// ```
pub(super) fn close_budget(limits: &Limits, target: TargetId) -> Duration {
    match target {
        TargetId::Cursor | TargetId::Antigravity => {
            AcpDeadlines::from_limits(limits).close_worst_case()
        }
        TargetId::Codex => CodexDeadlines::from_limits(limits).close_worst_case(),
        TargetId::Claude => ClaudeDeadlines::from_limits(limits).close_worst_case(),
    }
}

pub(crate) struct TargetDiscovery {
    pub(crate) discovery: mango_external_agents::Discovery,
    pub(crate) account: Option<CodexAccount>,
}

pub(crate) trait SdkHarnessFactory: Send + Sync {
    fn harness(&self, target: TargetId, executable: Option<PathBuf>) -> Arc<dyn Harness>;
    /// The same harness for an agent that lists none of the modes [`map::session_modes`] names.
    fn modeless_harness(&self, target: TargetId, executable: Option<PathBuf>) -> Arc<dyn Harness> {
        self.harness(target, executable)
    }
    fn discover<'a>(
        &'a self,
        target: TargetId,
        executable: Option<PathBuf>,
        host: &'a HostContext,
        key: Option<&'a AccountFingerprintKey>,
    ) -> PortFuture<'a, mango_external_agents::Result<TargetDiscovery>>;
}

pub(crate) struct ProductHarnesses;
impl SdkHarnessFactory for ProductHarnesses {
    fn harness(&self, target: TargetId, executable: Option<PathBuf>) -> Arc<dyn Harness> {
        map::harness_for(target, executable)
    }
    fn modeless_harness(&self, target: TargetId, executable: Option<PathBuf>) -> Arc<dyn Harness> {
        match target {
            TargetId::Cursor | TargetId::Antigravity => Arc::new(map::acp_harness(
                target,
                executable,
                SessionModeIds::UNKNOWN,
            )),
            TargetId::Claude | TargetId::Codex => self.harness(target, executable),
        }
    }
    fn discover<'a>(
        &'a self,
        target: TargetId,
        executable: Option<PathBuf>,
        host: &'a HostContext,
        key: Option<&'a AccountFingerprintKey>,
    ) -> PortFuture<'a, mango_external_agents::Result<TargetDiscovery>> {
        Box::pin(async move {
            if target != TargetId::Codex {
                return Ok(TargetDiscovery {
                    discovery: map::harness_for(target, executable).discover(host).await?,
                    account: None,
                });
            }
            let found = map::codex_harness(executable)
                .discover_with_account(host, key.unwrap_or_else(|| map::plan_only_key()))
                .await?;
            Ok(TargetDiscovery {
                discovery: found.discovery,
                account: match key {
                    Some(_) => found.account,
                    None => found.account.map(map::plan_only),
                },
            })
        })
    }
}

pub(crate) struct Backend {
    launcher: Arc<dyn ProcessLauncher>,
    harnesses: Arc<dyn SdkHarnessFactory>,
    limits: Limits,
    cleanup_timeout: Duration,
    diagnostics: Arc<dyn DiagnosticSink>,
}
impl Backend {
    pub(crate) fn new(
        launcher: Arc<dyn ProcessLauncher>,
        harnesses: Arc<dyn SdkHarnessFactory>,
        limits: Limits,
        cleanup_timeout: Duration,
    ) -> Self {
        Self {
            launcher,
            harnesses,
            limits,
            cleanup_timeout,
            diagnostics: Arc::new(StderrDiagnostics),
        }
    }
    /// Sends the operator diagnostics to `diagnostics` instead of stderr.
    #[cfg(test)]
    pub(crate) fn with_diagnostics(mut self, diagnostics: Arc<dyn DiagnosticSink>) -> Self {
        self.diagnostics = diagnostics;
        self
    }
    /// Builds the SDK host with its own cancel token, returning the product token to link it to.
    ///
    /// ```ignore
    /// let (cancel, sdk_cancel, host) = self.linked_host(host)?;
    /// ```
    fn linked_host(
        &self,
        host: Host,
    ) -> AgentResult<(CancellationToken, CancelToken, HostContext)> {
        let cancel = host.cancel.clone();
        let sdk_cancel = CancelToken::new();
        let context = self
            .host(host, sdk_cancel.clone())
            .map_err(failure::facts)?;
        Ok((cancel, sdk_cancel, context))
    }
    fn host(&self, host: Host, cancel: CancelToken) -> mango_external_agents::Result<HostContext> {
        HostContext::builder()
            .launcher(Arc::clone(&self.launcher))
            .cwd(host.cwd)
            .environment(EnvSource::from_pairs(host.environment))
            .client_info("mangostudio-runtime", host.runtime_version)
            .cancel(cancel)
            .limits(self.limits)
            .outbound_buffer_bytes(ACP_OUTBOUND_BUFFER_BYTES)
            .build()
    }
}

/// Links cancellation while an operation is polled, then lets the SDK settle the same future.
/// This adds no task, queue or retained watcher to a successfully opened session.
async fn cancellable<T>(
    cancel: CancellationToken,
    sdk_cancel: CancelToken,
    work: impl Future<Output = T>,
) -> T {
    let mut work = std::pin::pin!(work);
    tokio::select! {
        biased;
        () = cancel.cancelled() => { sdk_cancel.cancel(); work.await }
        result = &mut work => result,
    }
}

#[async_trait::async_trait]
impl AgentBackend for Backend {
    fn close_budget(&self, target: TargetId) -> Duration {
        close_budget(&self.limits, target)
    }
    async fn discover(
        &self,
        target: TargetId,
        executable: Option<PathBuf>,
        host: Host,
        key: Option<&AccountKey>,
    ) -> AgentResult<wire::Descriptor> {
        let (cancel, sdk_cancel, host) = self.linked_host(host)?;
        let key = key
            .map(|key| AccountFingerprintKey::new(key.bytes()).expect("the owned key is nonempty"));
        cancellable(cancel, sdk_cancel, async {
            let found = self
                .harnesses
                .discover(target, executable, &host, key.as_ref())
                .await;
            let probed_at_ms = mangostudio_runtime_core::ports::wall_clock::epoch_millis(
                std::time::SystemTime::now(),
            );
            let found = match found {
                Ok(found) => found,
                // The SDK's version probes read only `ProgramNotFound` as "not installed" and
                // return every other launch failure. A CLI that exists but would not start is a
                // refused launch. The wire carries a fixed code for it, never the OS error, which
                // goes to the operator.
                Err(error) => {
                    let Some(os_error) = failure::refused_launch(&error) else {
                        return Err(failure::settle(error, self.cleanup_timeout).await);
                    };
                    self.diagnostics.write_line(&diagnostic_line(
                        "external_agent_launch_refused",
                        &serde_json::json!({
                            "level": "warn",
                            "target": target.as_str(),
                            "osError": os_error,
                        }),
                    ));
                    return Ok(map::launch_refused(target, probed_at_ms));
                }
            };
            Ok(map::descriptor(
                target,
                &found.discovery,
                found.account.as_ref(),
                probed_at_ms,
            ))
        })
        .await
    }
    async fn open(
        &self,
        target: TargetId,
        executable: PathBuf,
        host: Host,
        params: &wire::OpenParams,
    ) -> AgentResult<Box<dyn port::AgentSession>> {
        let (cancel, sdk_cancel, host) = self.linked_host(host)?;
        let harness = self.harnesses.harness(target, Some(executable.clone()));
        let mut request = mango_external_agents::OpenSession::new(params.session_id.clone())
            .with_configuration(map::configuration_patch(&params.configuration));
        if let Some(native) = &params.resume_ref {
            request = request.resuming(
                native.clone(),
                match params.resume_mode {
                    wire::ResumeMode::Strict => mango_external_agents::ResumeMode::Strict,
                    wire::ResumeMode::Fallback => mango_external_agents::ResumeMode::Fallback,
                },
            );
        }
        cancellable(cancel, sdk_cancel, async {
            let mut modes = map::session_modes(target);
            let mut opened = harness.open_session(&host, request.clone()).await;
            // The default level only needs its mode to leave read-only again. An agent that lists
            // no such mode was never put in read-only by the runtime, so it opens without one, and
            // the session refuses read-only turns. Read-only itself has no such way out.
            if params.configuration.level == wire::PermissionLevel::Default
                && opened.as_ref().is_err_and(map::lacks_the_mode)
            {
                modes = SessionModeIds::UNKNOWN;
                opened = self
                    .harnesses
                    .modeless_harness(target, Some(executable))
                    .open_session(&host, request)
                    .await;
            }
            let inner = failure::settled(opened, self.cleanup_timeout).await?;
            Ok(Box::new(session::SessionAdapter::new(
                inner,
                target,
                modes,
                self.cleanup_timeout,
            )) as Box<dyn port::AgentSession>)
        })
        .await
    }
    fn lists_one_workspace(&self, target: TargetId) -> bool {
        match target {
            // The SDK's ACP and Codex harnesses keep only the rows whose `cwd` is the host's
            // workspace; Codex also asks `thread/list` for that directory alone.
            TargetId::Cursor | TargetId::Antigravity | TargetId::Codex => true,
            TargetId::Claude => false,
        }
    }
    async fn list_sessions(
        &self,
        target: TargetId,
        executable: Option<PathBuf>,
        host: Host,
        query: port::SessionQuery,
    ) -> AgentResult<wire::ListSessionsResult> {
        let (cancel, sdk_cancel, host) = self.linked_host(host)?;
        let harness = self.harnesses.harness(target, executable);
        let query = mango_external_agents::SessionQuery {
            cursor: query.cursor,
            limit: query.limit,
            workspace_path: query.workspace_path,
        };
        cancellable(cancel, sdk_cancel, async {
            let page = failure::settled(
                harness.list_sessions(&host, query).await,
                self.cleanup_timeout,
            )
            .await?;
            Ok(map::native_sessions(target, page))
        })
        .await
    }
}
