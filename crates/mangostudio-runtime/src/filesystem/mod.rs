//! Filesystem operations and their byte-preserving helpers.

mod access;
mod capability;
pub mod freshness;
mod grep_prefilter;
mod io;
mod params;
mod patch;
mod patch_apply;
mod policy;
mod search;
mod service;
mod snapshot;
mod stage;
mod text;
#[cfg(windows)]
mod windows_access_list;

pub(crate) use io::open_read;
pub(crate) use service::register;
pub(crate) use stage::{create_fresh_private_dir, create_private_dir, open_new_private};

/// Why [`open_contained_file`] refused a path.
#[derive(Debug)]
pub(crate) enum ContainedOpenError {
    /// The path, or the object its opened handle actually names, resolves
    /// outside the containment root — including a symlink swapped in
    /// between the caller's check and this open.
    Outside,
    /// The path could not be opened for another reason (missing,
    /// permission, not openable); the message names it.
    Unopenable(String),
}

/// Opens `path` for reading exactly once and returns the handle only when
/// the handle's final host path lies inside `containment_root`.
///
/// This is the filesystem methods' own contained-open primitive (policy
/// check, non-blocking open, final-handle-path check) exposed for another
/// method group: `library.*` reads user agent homes through it so a path
/// swapped between its containment check and the read cannot escape, which
/// a realpath-then-open sequence cannot promise.
///
/// # Example
///
/// ```ignore
/// let file = open_contained_file(Path::new("/home/u/.claude"), Path::new("/home/u/.claude/CLAUDE.md"))?;
/// ```
pub(crate) fn open_contained_file(
    containment_root: &std::path::Path,
    path: &std::path::Path,
) -> Result<std::fs::File, ContainedOpenError> {
    let policy = policy::PathPolicy {
        allowed_roots: Vec::new(),
        denied_roots: Vec::new(),
        containment_root: Some(containment_root.to_path_buf()),
    };
    let classify = |error: mango_protocol::RemoteError| {
        // A missing file carries the same `path_access` kind as an escape.
        if io::is_not_found(&error) {
            return ContainedOpenError::Unopenable(error.message);
        }
        if io::detail_str(&error, "kind") == Some("path_access") {
            ContainedOpenError::Outside
        } else {
            ContainedOpenError::Unopenable(error.message)
        }
    };
    let compiled = policy.compile().map_err(classify)?;
    capability::open_existing_file(&compiled, path).map_err(classify)
}
