//! The write half of the `library.*` method group: `library.apply`,
//! `library.remove`, `library.undo`, `library.backups` and `library.gc`.
//! This is the only write engine; the hub keeps the backup-id check and
//! finds staged removals left behind
//! (`apps/shared/src/library/machine/tree-removal.ts`).
//!
//! Restore is `library.undo`; there is no other restore method. The backup
//! store's on-disk layout and manifest format are shared with older
//! installs' TypeScript runtime in both directions (see [`backup_store`]);
//! the ownership and cancellation rules are in [`service`].

mod apply;
mod backup_store;
mod disk;
#[cfg(test)]
pub(crate) mod fakes;
mod hashing;
mod interrupt;
pub(crate) mod paths;
mod removal;
mod service;
#[cfg(test)]
mod ts_backup_compat_tests;
mod undo;
mod writer;

pub(crate) use service::{MutationService, register};
