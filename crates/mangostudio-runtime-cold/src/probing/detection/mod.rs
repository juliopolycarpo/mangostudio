//! Runtime, version-manager and agent-CLI detection: a pure port of
//! `apps/shared/src/environments/detection/`, one submodule per source
//! file over there (`agent_cli_definitions` mirrors
//! `agent-cli-definitions.ts`, and so on).
//!
//! # Why traits, not direct filesystem/subprocess calls
//!
//! Every detector over there takes its filesystem and subprocess access as
//! injected parameters specifically so the algorithm itself can be tested
//! without touching a real disk — this crate keeps that shape, as a Rust
//! trait per TypeScript "deps" interface: [`binary_scan::BinaryScanDeps`],
//! [`version_manager_support::ManagedVersionFileSystem`],
//! [`nvm::NvmFileSystem`], [`auth_signal::AuthSignalFs`]. Each module's own
//! tests still exercise these traits against named fakes; the real,
//! host-backed implementations live in [`crate::probing::host`].
//!
//! # Why `Arc<dyn Trait>`, not a borrowed reference
//!
//! Every port trait in this module is `Send + Sync + 'static`, and callers
//! hand it in behind an [`std::sync::Arc`] — the same shape this crate's
//! other ports ([`mangostudio_runtime_core::ports::authorization::Authorization`],
//! [`mangostudio_runtime_core::ports::audit::Audit`]) already use. Detectors
//! fan out by polling futures together on the calling task: the blocking work
//! runs on the blocking pool or in a child process, never in the detector.

use std::future::Future;
use std::pin::Pin;

/// A boxed, pinned, `Send` future — the same shape
/// [`mangostudio_runtime_core::ports::authorization::Authorization`] and
/// [`mango_protocol::contract::Guard`] already return, spelled out once here
/// because every trait in this module needs it.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub mod agent_cli_definitions;
pub mod auth_signal;
pub mod binary_scan;
pub mod duplicate_analysis;
pub mod fnm;
pub mod lts_policy;
pub mod node_release_schedule;
pub mod nvm;
pub mod path_env;
pub mod runtime_definitions;
pub mod types;
pub mod version_manager_support;
pub mod winget_ownership;
