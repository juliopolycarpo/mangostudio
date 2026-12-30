//! Private SDK integration. Concrete harnesses, handles, conversions and launcher glue stay here.
mod failure;
mod launcher;
mod map;
mod map_events;
mod session;

#[cfg(test)]
mod abandoned_start_tests;
#[cfg(test)]
mod acp_turn_tests;
#[cfg(test)]
mod activity_overflow_tests;
mod backend;
#[cfg(test)]
mod claude_stop_tests;
#[cfg(test)]
mod cursor_mode_tests;
#[cfg(test)]
mod environment_tests;
#[cfg(test)]
mod launch_error_kind_tests;
#[cfg(all(test, unix))]
mod launch_failure_tests;
#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod redaction_tests;
#[cfg(test)]
mod relay_tests;
#[cfg(test)]
mod resume_mode_tests;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod version_answering_tests;
use super::port::AgentBackend;
use mango_external_agents::Limits;
use mangostudio_runtime_core::subprocess::LaunchCheck;
use std::sync::Arc;
use std::time::Duration;

/// Constructs the SDK implementation around MangoStudio's guarded launcher.
///
/// ```ignore
/// let backend = production_backend(consent_check, CLEANUP_TIMEOUT);
/// ```
pub(super) fn production_backend(
    check: Arc<dyn LaunchCheck>,
    cleanup_timeout: Duration,
) -> Arc<dyn AgentBackend> {
    let limits = Limits::default();
    Arc::new(backend::Backend::new(
        Arc::new(launcher::GuardedProcessLauncher::new(check, &limits)),
        Arc::new(backend::ProductHarnesses),
        limits,
        cleanup_timeout,
    ))
}

#[cfg(test)]
pub(super) use backend::{Backend, SdkHarnessFactory, TargetDiscovery};

#[cfg(test)]
pub(super) fn sdk_remote_error(
    error: &mango_external_agents::Error,
) -> mango_protocol::error::RemoteError {
    map::remote_error(error)
}
