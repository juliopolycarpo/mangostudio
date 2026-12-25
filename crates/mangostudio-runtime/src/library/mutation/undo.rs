//! `library.undo`'s engine — restore is undo; there is no separate restore
//! method. Propagation and removal sets share it: every entry that carries a
//! backup is restored, every entry that does not (a path the apply created) is removed.
//!
//! The manifest is untrusted input: a JSON file under a caller-supplied
//! root. Every destination is re-contained in the registry location it
//! names, resolved from this host's own environment. One that has been
//! redirected since apply is left alone as `destination-moved`. A `backupPath`
//! outside the physical backup root is skipped as `backup-missing`. A
//! destination that changed since apply is left alone as
//! `changed-since-apply`, and so is one that another copy has come to share
//! since: it may be the only content that copy has.
//!
//! An entry that cannot be undone never stops the others: the user gets back
//! everything that can come back, and the report says why the rest did not.

use serde::Serialize;

use super::backup_store::{BackupEntry, BackupManifest, BackupStore, StoreError};
use super::disk::ResourceHasher;
use super::interrupt::Interrupt;
use super::paths::{
    ResourceKind, assert_expected_resource_entry, fs_path, is_path_prefix, node_join, node_resolve,
    require_writable_location, resolve_planned_resource_path, resolve_through_existing_ancestor,
};
use crate::library::shared_copies::LibraryCopies;
use crate::probing::detection::path_env::PathEnv;
use crate::probing::locations::LocationLayout;

/// `PropagationUndoEntry`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UndoEntry {
    pub location_id: String,
    pub destination_path: String,
}

impl UndoEntry {
    fn skipped(self, why: LeftAlone) -> UndoSkipped {
        UndoSkipped {
            location_id: self.location_id,
            destination_path: self.destination_path,
            reason: why.reason,
            reason_paths: why.paths,
            detail: why.detail,
        }
    }
}

/// `PropagationUndoSkipped`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UndoSkipped {
    pub location_id: String,
    pub destination_path: String,
    pub reason: &'static str,
    /// The other paths the reason is about.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reason_paths: Vec<String>,
    /// The error behind `undo-failed`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Why one entry stays as it is.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LeftAlone {
    reason: &'static str,
    paths: Vec<String>,
    detail: Option<String>,
}

impl LeftAlone {
    const fn because(reason: &'static str) -> Self {
        Self::about(reason, Vec::new())
    }

    const fn about(reason: &'static str, paths: Vec<String>) -> Self {
        Self {
            reason,
            paths,
            detail: None,
        }
    }

    /// Nothing the user did explains it, so the error itself has to.
    fn failed(error: impl std::fmt::Display) -> Self {
        Self {
            detail: Some(error.to_string()),
            ..Self::because("undo-failed")
        }
    }
}

/// What undoing one entry did.
enum Undone {
    Restored,
    Removed,
    /// A link, which waits until every copy it could lead to is back.
    Link,
}

/// `LibraryUndoResult`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UndoResult {
    pub backup_id: String,
    pub restored: Vec<UndoEntry>,
    pub removed: Vec<UndoEntry>,
    pub skipped: Vec<UndoSkipped>,
}

/// Why an undo produced no report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UndoError {
    /// `LibraryBackupMissingError`: the set is gone, was never there, or its
    /// id could not name one.
    Missing(String),
    /// Stopped at a boundary between entries. Entries already handled stay
    /// handled — the partial report says which — and the rest are untouched.
    Interrupted(Interrupt, UndoResult),
    /// The manifest exists but cannot be read.
    Failed(String),
}

/// `executeLibraryUndo`.
///
/// # Example
///
/// ```ignore
/// let report = execute_undo("2026-09-23T10-15-44.087Z-0011223344556677", &store, &hasher, &env, &|| None)?;
/// ```
pub(crate) fn execute_undo(
    backup_id: &str,
    store: &BackupStore,
    hasher: &dyn ResourceHasher,
    env: &PathEnv,
    interrupted: &dyn Fn() -> Option<Interrupt>,
) -> Result<UndoResult, UndoError> {
    let manifest = match store.read_manifest(backup_id) {
        Ok(manifest) => manifest,
        Err(StoreError::InvalidId(_)) => None,
        Err(error) => return Err(UndoError::Failed(error.to_string())),
    };
    let Some(manifest) = manifest else {
        return Err(UndoError::Missing(format!(
            "No library backup \"{backup_id}\" is retained. Backups are bounded by count and size."
        )));
    };
    let mut report = UndoResult {
        backup_id: backup_id.to_string(),
        restored: Vec::new(),
        removed: Vec::new(),
        skipped: Vec::new(),
    };
    let copies = LibraryCopies::read(env);
    let mut links = Vec::new();
    for entry in manifest.entries.iter().rev() {
        if let Some(interrupt) = interrupted() {
            return Err(UndoError::Interrupted(interrupt, report));
        }
        let location = UndoEntry {
            location_id: entry.location_id.clone(),
            destination_path: entry.destination_path.clone(),
        };
        match undo_entry(entry, &manifest, store, hasher, env, &copies) {
            Ok(Undone::Restored) => report.restored.push(location),
            Ok(Undone::Removed) => report.removed.push(location),
            Ok(Undone::Link) => links.push((entry, location)),
            Err(why) => report.skipped.push(location.skipped(why)),
        }
    }
    // After the content, and one at a time: a link can lead to a restored copy
    // or to another link of this set.
    while !links.is_empty() {
        if let Some(interrupt) = interrupted() {
            return Err(UndoError::Interrupted(interrupt, report));
        }
        let restored = links.iter().position(|(entry, _)| {
            let target = entry.link_target.as_deref().unwrap_or_default();
            store.restore_link(entry, target).unwrap_or_else(|error| {
                eprintln!(
                    "[library] Could not restore the link \"{}\": {error}",
                    entry.resolved_path
                );
                false
            })
        });
        let Some(restored) = restored else { break };
        report.restored.push(links.remove(restored).1);
    }
    for (_, location) in links {
        let left = location.skipped(LeftAlone::because("link-not-restored"));
        report.skipped.push(left);
    }
    Ok(report)
}

/// Undoes one entry, apart from creating a link, or says why it stays.
fn undo_entry(
    entry: &BackupEntry,
    manifest: &BackupManifest,
    store: &BackupStore,
    hasher: &dyn ResourceHasher,
    env: &PathEnv,
    copies: &LibraryCopies,
) -> Result<Undone, LeftAlone> {
    // Checked first: resolving the destination would follow a new link.
    if entry.link_target.is_some() && std::fs::symlink_metadata(&entry.resolved_path).is_ok() {
        return Err(LeftAlone::because("changed-since-apply"));
    }
    let destination = resolve_contained_destination(entry, env)?;
    assert_expected_resource_entry(&destination, entry.kind)
        .map_err(|error| LeftAlone::failed(error.message))?;
    if entry.link_target.is_some() {
        return Ok(Undone::Link);
    }
    match hasher.hash_at(&destination, entry.kind) {
        Ok(hash) if hash != entry.written_content_hash => {
            return Err(LeftAlone::because("changed-since-apply"));
        }
        Ok(_) => refuse_sharing(entry, manifest, copies)?,
        Err(error) => {
            let present = store.fs.exists(&fs_path(&destination));
            if present.map_err(LeftAlone::failed)? {
                return Err(LeftAlone::failed(error));
            }
        }
    }
    let Some(backup_path) = &entry.backup_path else {
        let removed = store.fs.remove_all(&fs_path(&destination));
        return removed.map(|()| Undone::Removed).map_err(LeftAlone::failed);
    };
    let entry = BackupEntry {
        backup_path: Some(find_backup(backup_path, &manifest.backup_id, store)?),
        resolved_path: destination,
        ..entry.clone()
    };
    store
        .restore_entry(&entry)
        .map(|()| Undone::Restored)
        .map_err(LeftAlone::failed)
}

/// The physical path of a backed-up copy, which has to be inside its own set.
fn find_backup(
    backup_path: &str,
    backup_id: &str,
    store: &BackupStore,
) -> Result<String, LeftAlone> {
    let platform = store.platform.as_str();
    let root = node_resolve(platform, &store.root);
    let set = node_join(platform, &[&root, backup_id]);
    let missing = || LeftAlone::because("backup-missing");
    if !is_path_prefix(platform, &set, &node_resolve(platform, backup_path)) {
        return Err(missing());
    }
    let physical_set = resolve_through_existing_ancestor(&root)
        .map(|root| node_join(platform, &[&root, backup_id]))
        .ok_or_else(missing)?;
    let physical = resolve_through_existing_ancestor(backup_path)
        .filter(|path| *path != physical_set && is_path_prefix(platform, &physical_set, path))
        .ok_or_else(missing)?;
    let present = store.fs.exists(&fs_path(&physical));
    if present.map_err(LeftAlone::failed)? {
        Ok(physical)
    } else {
        Err(missing())
    }
}

/// Refuses when undoing would, or could, change or delete a copy that neither
/// the set nor its record of shared files knows, and names those copies.
fn refuse_sharing(
    entry: &BackupEntry,
    manifest: &BackupManifest,
    copies: &LibraryCopies,
) -> Result<(), LeftAlone> {
    let unreadable = copies.unreadable_beside(&entry.location_id);
    if !unreadable.is_empty() {
        let paths = unreadable.into_iter().map(str::to_string).collect();
        return Err(LeftAlone::about("location-unreadable", paths));
    }
    let Some(copy) = copies.find(&entry.location_id, &entry.slug) else {
        // The file is there, so what else uses it is unknown.
        return Err(LeftAlone::because("changed-since-apply"));
    };
    let recorded = manifest.shared_with.as_deref().unwrap_or_default();
    let unknown = copies.changed_with(copy).into_iter().filter(|other| {
        !recorded.contains(&other.id.name())
            && !manifest
                .entries
                .iter()
                .any(|entry| other.id.is(&entry.location_id, &entry.slug))
    });
    let paths: Vec<String> = unknown.map(|other| other.path.clone()).collect();
    if paths.is_empty() {
        return Ok(());
    }
    Err(LeftAlone::about("shared-copy", paths))
}

/// Check the recorded destination against its current physical path. The
/// root itself is a valid destination for a single-file location.
fn resolve_contained_destination(entry: &BackupEntry, env: &PathEnv) -> Result<String, LeftAlone> {
    let location = require_writable_location(&entry.location_id, entry.kind)
        .map_err(|error| LeftAlone::failed(error.message))?;
    let Some(root) = (location.resolve_path)(env) else {
        return Err(LeftAlone::failed(format!(
            "Library backup entry names location \"{}\", which does not resolve on this machine.",
            entry.location_id
        )));
    };
    let platform = &env.platform;
    let root_kind = if location.layout == LocationLayout::SingleFile {
        ResourceKind::File
    } else {
        ResourceKind::Directory
    };
    let resolve = |path: &str, kind| {
        resolve_planned_resource_path(path, kind)
            .ok_or_else(|| LeftAlone::failed(format!("Cannot tell where \"{path}\" leads.")))
    };
    let resolved_root = resolve(&root, root_kind)?;
    let physical = resolve(&entry.resolved_path, entry.kind)?;
    let recorded = node_resolve(platform, &entry.resolved_path);
    if physical != recorded || !is_path_prefix(platform, &resolved_root, &physical) {
        return Err(LeftAlone::about("destination-moved", vec![physical]));
    }
    if (physical == resolved_root) != (location.layout == LocationLayout::SingleFile) {
        return Err(LeftAlone::failed(format!(
            r#"Library backup destination "{physical}" is not a resource in location "{}"."#,
            entry.location_id
        )));
    }
    Ok(physical)
}

#[cfg(test)]
#[path = "undo_tests.rs"]
mod tests;
