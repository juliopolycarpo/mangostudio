//! Object-bound access for paths controlled by a filesystem policy.
//!
//! A string-path check alone cannot authorize a later ambient open: an
//! ancestor can change between those operations. This module checks the
//! requested path, opens it once, then checks the opened object's final host
//! path before giving that object to an operation.

use std::borrow::Cow;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use cap_fs_ext::DirExt as _;
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use mango_protocol::error::RemoteError;

use super::io::{detail_flag, io_error, not_directory_parent_error, open_read, path_error};
use super::policy::{CompiledPolicy, absolute};
use crate::workspace::lexically_normalize;

/// A directory that has been opened and checked against the final policy.
pub(super) struct BoundDir {
    anchor: AnchoredDir,
    /// The directory handle's final host path, read once when it was bound.
    final_path: PathBuf,
}

impl BoundDir {
    /// The host path this directory resolved to when it was bound and checked
    /// against the policy. Its non-symlink children live at `final_path/name`,
    /// so a walk can authorize them without resolving each path again.
    pub(super) fn final_path(&self) -> &Path {
        &self.final_path
    }

    /// Re-opens this directory from the filesystem root before running a
    /// relative operation.
    ///
    /// # Example
    ///
    /// ```ignore
    /// directory.with_dir(|dir| dir.entries().map_err(io_error))?;
    /// ```
    pub(super) fn with_dir<T>(
        &self,
        operation: impl FnOnce(&Dir) -> Result<T, RemoteError>,
    ) -> Result<T, RemoteError> {
        let dir = self.anchor.open_directory()?;
        operation(&dir)
    }
}

/// A verified directory capability and a single relative filename.
///
/// Mutations must use `dir` and `leaf` together. Reconstructing an ambient
/// path from either value would discard the authority this type preserves.
pub(super) struct VerifiedParent {
    leaf: OsString,
    anchor: AnchoredDir,
}

impl VerifiedParent {
    fn leaf(&self) -> &Path {
        Path::new(&self.leaf)
    }

    /// Re-opens this parent from the filesystem root before mutating its
    /// verified leaf.
    ///
    /// # Example
    ///
    /// ```ignore
    /// parent.with_parent(|dir, leaf| dir.remove_file(leaf).map_err(io_error))?;
    /// ```
    pub(super) fn with_parent<T>(
        &self,
        operation: impl FnOnce(&Dir, &Path) -> Result<T, RemoteError>,
    ) -> Result<T, RemoteError> {
        let dir = self.anchor.open_directory()?;
        operation(&dir, self.leaf())
    }
}

/// A cross-parent operation failed either while restoring the policy-bound
/// capabilities or in the filesystem operation itself.
pub(super) enum ParentOperationError {
    Access(RemoteError),
    Io(std::io::Error),
}

/// Re-opens two verified parents from their respective anchors for one
/// cross-directory operation.
pub(super) fn with_parents<T>(
    first: &VerifiedParent,
    second: &VerifiedParent,
    operation: impl FnOnce(&Dir, &Path, &Dir, &Path) -> std::io::Result<T>,
) -> Result<T, ParentOperationError> {
    let first_dir = first
        .anchor
        .open_directory()
        .map_err(ParentOperationError::Access)?;
    let second_dir = second
        .anchor
        .open_directory()
        .map_err(ParentOperationError::Access)?;
    operation(&first_dir, first.leaf(), &second_dir, second.leaf())
        .map_err(ParentOperationError::Io)
}

/// An immutable path below a filesystem-root capability.
///
/// A mutation does not retain the checked descendant as its authority: it may
/// be renamed after the check, and a write through the stale handle would land
/// at its new, unchecked location. Every use therefore starts at the
/// filesystem/volume `root` and walks `relative` with no-follow directory
/// opens, so the operation always targets the namespace location that was
/// checked.
///
/// This is not the only safe shape. A read-only walk may keep descendant
/// handles for its whole run (see [`open_checked_child`]), because it never
/// trusts a held handle's earlier check: every child is opened through the
/// held parent and its own final path is checked against the policy before
/// anything is listed or read. A parent renamed out of the policy mid-walk
/// then fails that check for each of its children, rather than being read.
struct AnchoredDir {
    root: Dir,
    relative: Vec<OsString>,
    requested: PathBuf,
}

impl AnchoredDir {
    fn open_directory(&self) -> Result<Dir, RemoteError> {
        let mut directory = self.root.try_clone().map_err(handle_error)?;
        for component in &self.relative {
            directory = directory
                .open_dir_nofollow(component)
                .map_err(|error| anchored_open_error(&self.requested, error))?;
        }
        Ok(directory)
    }
}

fn anchored_open_error(path: &Path, error: std::io::Error) -> RemoteError {
    if is_vanished_or_replaced_directory(&error) {
        return path_error(format!(
            "Cannot reopen \"{}\" through its policy-bound directory: {error}",
            path.display()
        ))
        .with_detail("anchorReopen", true);
    }
    open_error(path, error)
}

/// Opens an existing file once and rejects it when its handle resolves outside
/// the policy roots.
///
/// # Example
///
/// ```ignore
/// let mut file = open_existing_file(&policy, requested)?;
/// std::io::Read::read_to_end(&mut file, &mut bytes)?;
/// ```
pub(super) fn open_existing_file(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<File, RemoteError> {
    open_existing_file_with_hook(policy, path, || {})
}

/// Opens a directory once and returns a relative directory capability only
/// after checking the directory handle's final host path.
///
/// # Example
///
/// ```ignore
/// let directory = open_directory(&policy, requested)?;
/// directory.with_dir(|dir| dir.entries().map_err(io_error))?;
/// ```
pub(super) fn open_directory(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<BoundDir, RemoteError> {
    open_directory_with_hook(policy, path, || {})
}

/// Opens and checks an optional directory, returning `None` when the target or
/// one of its parents does not exist or is not a directory.
///
/// # Example
///
/// ```ignore
/// if let Some(directory) = open_directory_if_present(&policy, requested)? {
///     directory.with_dir(|dir| dir.entries().map_err(io_error))?;
/// }
/// ```
pub(super) fn open_directory_if_present(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<Option<BoundDir>, RemoteError> {
    policy.check(path)?;
    match Dir::open_ambient_dir(path, ambient_authority()) {
        Ok(dir) => bind_opened_directory(policy, path, dir).map(Some),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(open_error(path, error)),
    }
}

/// Returns a checked parent directory and relative leaf for mutations. When
/// `create_missing` is true, it creates missing parents only through a
/// verified existing ancestor, with no-follow component opens.
///
/// # Example
///
/// ```ignore
/// let destination = verified_parent(&policy, requested, true)?;
/// destination.with_parent(|dir, leaf| dir.open_with(leaf, options).map_err(io_error))?;
/// ```
pub(super) fn verified_parent(
    policy: &CompiledPolicy,
    path: &Path,
    create_missing: bool,
) -> Result<VerifiedParent, RemoteError> {
    verified_parent_with_hook(policy, path, create_missing, || {})
}

/// Returns a checked parent capability when every parent component currently
/// exists, without creating anything. A missing parent is reported as `None`.
///
/// # Example
///
/// ```ignore
/// if let Some(parent) = verified_parent_if_present(&policy, requested)? {
///     parent.with_parent(|dir, leaf| dir.symlink_metadata(leaf).map_err(io_error))?;
/// }
/// ```
pub(super) fn verified_parent_if_present(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<Option<VerifiedParent>, RemoteError> {
    policy.check(path)?;
    let target = absolute_normalized(&with_host_name_rules(policy, path)?)?;
    let (ancestor, missing, leaf) = existing_parent_and_missing(&target)?;
    let opened = Dir::open_ambient_dir(&ancestor, ambient_authority())
        .map_err(|error| open_error(&ancestor, error))?;
    bind_verified_parent(policy, path, opened, &missing, leaf, false)
}

/// [`open_existing_file`], with a step between the policy check and the open
/// so a test can swap the path there.
fn open_existing_file_with_hook(
    policy: &CompiledPolicy,
    path: &Path,
    after_resolution: impl FnOnce(),
) -> Result<File, RemoteError> {
    policy.check(path)?;
    after_resolution();
    let file = open_read(path).map_err(|error| open_error(path, error))?;
    check_file_handle(policy, path, &file)?;
    Ok(file)
}

fn open_directory_with_hook(
    policy: &CompiledPolicy,
    path: &Path,
    after_resolution: impl FnOnce(),
) -> Result<BoundDir, RemoteError> {
    policy.check(path)?;
    after_resolution();
    let dir = Dir::open_ambient_dir(path, ambient_authority())
        .map_err(|error| open_error(path, error))?;
    bind_opened_directory(policy, path, dir)
}

fn verified_parent_with_hook(
    policy: &CompiledPolicy,
    path: &Path,
    create_missing: bool,
    after_resolution: impl FnOnce(),
) -> Result<VerifiedParent, RemoteError> {
    policy.check(path)?;
    let target = absolute_normalized(&with_host_name_rules(policy, path)?)?;
    let (ancestor, missing, leaf) = existing_parent_and_missing(&target)?;
    after_resolution();

    let opened = Dir::open_ambient_dir(&ancestor, ambient_authority())
        .map_err(|error| open_error(&ancestor, error))?;
    bind_verified_parent(policy, path, opened, &missing, leaf, create_missing)?.ok_or_else(|| {
        path_error(format!(
            "Filesystem object not found: \"{}\"",
            path.display()
        ))
    })
}

/// Checks an already-open directory handle and returns its relative capability.
fn bind_opened_directory(
    policy: &CompiledPolicy,
    requested: &Path,
    dir: Dir,
) -> Result<BoundDir, RemoteError> {
    let final_path = directory_final_path(&dir)?;
    let anchor = bind_authorization_anchor(policy, requested, &final_path, &final_path)?;
    Ok(BoundDir { anchor, final_path })
}

/// A subdirectory opened below a directory capability and checked against the
/// policy, ready to be listed.
pub(super) struct CheckedChild {
    pub(super) dir: Dir,
    /// The handle's final host path, which the policy admitted.
    pub(super) final_path: PathBuf,
}

/// Opens the subdirectory `name` of `parent` without following a symlink and
/// checks the opened handle's final path against the policy.
///
/// The check reads the path off the handle that is then used, so no later
/// resolution can swap the directory between the check and the listing. That
/// costs one open and one readlink, where [`open_directory`] binds a handle to
/// the filesystem root for later re-opens. A walk lists each directory right
/// after this call, so it has no use for the re-open.
///
/// Returns `None` when `name` is gone, is no longer a directory, or became a
/// symlink since the parent was listed: such a child is skipped.
///
/// A child whose handle resolves outside the policy is an error carrying the
/// `outsidePolicy` detail, which [`is_outside_policy_error`] recognizes. That
/// happens when `parent` itself was renamed out of the policy after the caller
/// opened it. A caller that holds `parent` across a walk may treat it like a
/// skipped child; any other caller keeps the error.
///
/// # Example
///
/// ```ignore
/// if let Some(child) = open_checked_child(&policy, &requested.join(&name), &parent, &name)? {
///     child.dir.entries().map_err(io_error)?;
/// }
/// ```
pub(super) fn open_checked_child(
    policy: &CompiledPolicy,
    requested: &Path,
    parent: &Dir,
    name: &OsStr,
) -> Result<Option<CheckedChild>, RemoteError> {
    let dir = match parent.open_dir_nofollow(name) {
        Ok(dir) => dir,
        Err(error) if is_vanished_or_replaced_directory(&error) => return Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(io_error(error).with_detail("unreadable", true));
        }
        Err(error) => return Err(io_error(error)),
    };
    let final_path = directory_final_path(&dir)?;
    policy
        .check_final_handle_path(requested, &final_path)
        .map_err(|error| error.with_detail("outsidePolicy", true))?;
    Ok(Some(CheckedChild { dir, final_path }))
}

/// Whether `error` came from [`open_checked_child`] refusing a directory that
/// resolves outside the policy, as opposed to failing to read its path.
pub(super) fn is_outside_policy_error(error: &RemoteError) -> bool {
    detail_flag(error, "outsidePolicy") == Some(true)
}

/// Whether [`open_checked_child`] failed because this process may not open the
/// directory.
pub(super) fn is_unreadable_error(error: &RemoteError) -> bool {
    detail_flag(error, "unreadable") == Some(true)
}

/// Whether a no-follow directory open failed because the name is gone, is not
/// a directory, or is a symlink or reparse point the open refused to follow.
///
/// cap-std reports a refused symlink as `ELOOP` or `ENOTDIR` on Unix. On
/// Windows it stops at a symlink or junction with
/// `ERROR_STOPPED_ON_SYMLINK`, which std maps to
/// [`std::io::ErrorKind::Uncategorized`]: the error kind alone cannot name it.
fn is_vanished_or_replaced_directory(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::NotFound
            | std::io::ErrorKind::NotADirectory
            | std::io::ErrorKind::TooManyLinks
    ) || is_refused_symlink(error)
}

#[cfg(windows)]
fn is_refused_symlink(error: &std::io::Error) -> bool {
    use windows_sys::Win32::Foundation::ERROR_STOPPED_ON_SYMLINK;

    error.raw_os_error() == Some(ERROR_STOPPED_ON_SYMLINK.cast_signed())
}

#[cfg(not(windows))]
fn is_refused_symlink(_error: &std::io::Error) -> bool {
    false
}

fn bind_verified_parent(
    policy: &CompiledPolicy,
    requested: &Path,
    ancestor: Dir,
    missing: &[OsString],
    leaf: OsString,
    create_missing: bool,
) -> Result<Option<VerifiedParent>, RemoteError> {
    let mut parent_target = directory_final_path(&ancestor)?;
    parent_target.extend(missing);
    let mut final_target = parent_target.clone();
    final_target.push(&leaf);
    let anchor = bind_authorization_anchor(policy, requested, &final_target, &parent_target)?;
    let Some(dir) = open_or_create_anchored_directory(&anchor, create_missing)? else {
        return Ok(None);
    };
    drop(dir);
    Ok(Some(VerifiedParent { leaf, anchor }))
}

fn open_or_create_anchored_directory(
    anchor: &AnchoredDir,
    create_missing: bool,
) -> Result<Option<Dir>, RemoteError> {
    let mut dir = anchor.root.try_clone().map_err(handle_error)?;
    for component in &anchor.relative {
        if create_missing {
            dir = open_or_create_child(dir, component, true, &anchor.requested)?;
            continue;
        }
        match dir.open_dir_nofollow(component) {
            Ok(child) => dir = child,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(open_error(&anchor.requested, error)),
        }
    }
    Ok(Some(dir))
}

fn bind_authorization_anchor(
    policy: &CompiledPolicy,
    requested: &Path,
    final_target: &Path,
    directory_target: &Path,
) -> Result<AnchoredDir, RemoteError> {
    // Every binding caller relies on this check before any anchor is opened.
    policy.check_final_handle_path(requested, final_target)?;
    // A configured policy root can itself be renamed after binding. Only the
    // filesystem/volume root is immutable for the lifetime of a capability;
    // the private relative path then confines each later operation to the
    // original checked namespace location.
    let root = filesystem_root(directory_target).ok_or_else(|| {
        path_error(format!(
            "Cannot bind \"{}\": its final path has no filesystem root.",
            requested.display()
        ))
    })?;
    let anchor = Dir::open_ambient_dir(&root, ambient_authority())
        .map_err(|error| open_error(requested, error))?;
    let anchor_final = directory_final_path(&anchor)?;
    if !paths_equal(&anchor_final, &root) {
        return Err(path_error(format!(
            "Cannot bind \"{}\": its filesystem root changed while it was being opened.",
            requested.display()
        )));
    }
    let Some(relative) = relative_components(&anchor_final, directory_target) else {
        return Err(path_error(format!(
            "Cannot bind \"{}\" to its filesystem root.",
            requested.display()
        )));
    };
    Ok(AnchoredDir {
        root: anchor,
        relative,
        requested: requested.to_path_buf(),
    })
}

fn paths_equal(left: &Path, right: &Path) -> bool {
    super::policy::is_prefix(left, right) && super::policy::is_prefix(right, left)
}

fn relative_components(anchor: &Path, target: &Path) -> Option<Vec<OsString>> {
    if !super::policy::is_prefix(anchor, target) {
        return None;
    }
    let component_count = anchor.components().count();
    target
        .components()
        .skip(component_count)
        .map(|component| match component {
            std::path::Component::Normal(component) => Some(component.to_os_string()),
            _ => None,
        })
        .collect()
}

fn filesystem_root(path: &Path) -> Option<PathBuf> {
    let mut root = PathBuf::new();
    for component in path.components() {
        root.push(component.as_os_str());
        if matches!(component, std::path::Component::RootDir) {
            return Some(root);
        }
    }
    None
}

fn directory_final_path(dir: &Dir) -> Result<PathBuf, RemoteError> {
    // Reads the path off the directory's own handle. Duplicating it first, as
    // this once did, costs a `fcntl(F_DUPFD_CLOEXEC)` per directory that took
    // about 70 us each in the runtime process and dominated a restricted walk.
    final_path_from_handle(dir).map_err(handle_error)
}

/// Renames a direct child of `dir` over another name in it.
///
/// On Windows cap-std builds both paths from the directory handle, as this
/// does, but cuts `\\?\UNC\server\share` down to the relative `UNC\server\share`
/// and so fails on every network drive.
#[cfg(not(windows))]
pub(super) fn rename_child(dir: &Dir, from: &Path, to: &Path) -> std::io::Result<()> {
    dir.rename(from, dir, to)
}

/// See the Unix version.
#[cfg(windows)]
pub(super) fn rename_child(dir: &Dir, from: &Path, to: &Path) -> std::io::Result<()> {
    let parent = final_path_from_handle(dir)?;
    fs::rename(parent.join(from), parent.join(to))
}

/// Gives a direct child of `from_dir` a second name, as a direct child of
/// `to_dir`, refusing a taken one. Windows paths are handled as in
/// [`rename_child`].
#[cfg(not(windows))]
pub(super) fn link_child(
    from_dir: &Dir,
    from: &Path,
    to_dir: &Dir,
    to: &Path,
) -> std::io::Result<()> {
    from_dir.hard_link(from, to_dir, to)
}

/// See the Unix version.
#[cfg(windows)]
pub(super) fn link_child(
    from_dir: &Dir,
    from: &Path,
    to_dir: &Dir,
    to: &Path,
) -> std::io::Result<()> {
    let from_parent = final_path_from_handle(from_dir)?;
    let to_parent = final_path_from_handle(to_dir)?;
    fs::hard_link(from_parent.join(from), to_parent.join(to))
}

/// Removes a file that is a direct child of `dir`, with the Windows path
/// handling of [`rename_child`].
#[cfg(not(windows))]
pub(super) fn remove_child(dir: &Dir, name: &Path) -> std::io::Result<()> {
    dir.remove_file(name)
}

/// See the Unix version.
#[cfg(windows)]
pub(super) fn remove_child(dir: &Dir, name: &Path) -> std::io::Result<()> {
    fs::remove_file(final_path_from_handle(dir)?.join(name))
}

/// Removes an empty directory that is a direct child of `dir`, with the Windows
/// path handling of [`rename_child`].
#[cfg(not(windows))]
pub(super) fn remove_empty_child_directory(dir: &Dir, name: &Path) -> std::io::Result<()> {
    dir.remove_dir(name)
}

/// See the Unix version.
#[cfg(windows)]
pub(super) fn remove_empty_child_directory(dir: &Dir, name: &Path) -> std::io::Result<()> {
    fs::remove_dir(final_path_from_handle(dir)?.join(name))
}

fn check_file_handle(
    policy: &CompiledPolicy,
    requested: &Path,
    file: &File,
) -> Result<(), RemoteError> {
    let final_path = final_path_from_handle(file).map_err(handle_error)?;
    policy.check_final_handle_path(requested, &final_path)
}

/// Checks a file opened relative to a directory capability and returns its
/// standard-library handle for the existing bounded I/O helpers.
pub(super) fn verify_opened_file(
    policy: &CompiledPolicy,
    requested: &Path,
    file: cap_std::fs::File,
) -> Result<File, RemoteError> {
    let file = file.into_std();
    check_file_handle(policy, requested, &file)?;
    Ok(file)
}

fn existing_parent_and_missing(
    target: &Path,
) -> Result<(PathBuf, Vec<OsString>, OsString), RemoteError> {
    let leaf = target
        .file_name()
        .map(OsString::from)
        .ok_or_else(|| missing_filename_error(target))?;
    let parent = target.parent().ok_or_else(|| {
        path_error(format!(
            "Cannot use \"{}\" as a filesystem target: it has no parent directory.",
            target.display()
        ))
    })?;
    let mut ancestor = parent.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match fs::metadata(&ancestor) {
            Ok(metadata) if metadata.is_dir() => {
                missing.reverse();
                return Ok((ancestor, missing, leaf));
            }
            Ok(_) => return Err(not_directory_parent_error(target, &ancestor)),
            // A missing component under a regular file reads as "not a
            // directory"; keep climbing so the file itself is the one named.
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                let component = ancestor.file_name().map(OsString::from).ok_or_else(|| {
                    path_error(format!(
                        "Cannot find an existing parent directory for \"{}\".",
                        target.display()
                    ))
                })?;
                missing.push(component);
                ancestor = ancestor
                    .parent()
                    .ok_or_else(|| {
                        path_error(format!(
                            "Cannot find an existing parent directory for \"{}\".",
                            target.display()
                        ))
                    })?
                    .to_path_buf();
            }
            Err(error) => return Err(open_error(&ancestor, error)),
        }
    }
}

pub(super) fn missing_filename_error(target: &Path) -> RemoteError {
    path_error(format!(
        "Cannot use \"{}\" as a filesystem target: it has no filename.",
        target.display()
    ))
}

fn open_or_create_child(
    dir: Dir,
    component: &OsString,
    create_missing: bool,
    requested: &Path,
) -> Result<Dir, RemoteError> {
    open_or_create_child_with_hook(dir, component, create_missing, requested, || {})
}

/// [`open_or_create_child`], with a step between finding the child missing and
/// creating it so a test can act as another writer there.
fn open_or_create_child_with_hook(
    dir: Dir,
    component: &OsString,
    create_missing: bool,
    requested: &Path,
    before_create: impl FnOnce(),
) -> Result<Dir, RemoteError> {
    match dir.open_dir_nofollow(component) {
        Ok(child) => Ok(child),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && create_missing => {
            before_create();
            match dir.create_dir(component) {
                Ok(()) => {}
                // Another writer took the name first, most often a parallel
                // write below the same new directory. The no-follow open below
                // accepts a directory and refuses anything else.
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(open_error(requested, error)),
            }
            dir.open_dir_nofollow(component).map_err(|open_error| {
                path_error(format!(
                    "Cannot create parent for \"{}\": \"{}\" was not a directory after creation. Cause: {open_error}",
                    requested.display(),
                    Path::new(component).display()
                ))
            })
        }
        Err(error) => Err(open_error(requested, error)),
    }
}

/// Applies the rules `std::fs` has for names to a path without a policy.
///
/// On Windows it drops the dots and spaces that end a name. Names used below an
/// open directory skip that, so "notes." would become a file that no normal
/// path reaches. A policy sees the path as it was asked for.
pub(super) fn with_host_name_rules<'a>(
    policy: &CompiledPolicy,
    path: &'a Path,
) -> Result<Cow<'a, Path>, RemoteError> {
    if cfg!(windows) && policy.is_unrestricted() {
        return std::path::absolute(path).map(Cow::Owned).map_err(io_error);
    }
    Ok(Cow::Borrowed(path))
}

fn absolute_normalized(path: &Path) -> Result<PathBuf, RemoteError> {
    Ok(lexically_normalize(&absolute(path)?))
}

fn open_error(path: &Path, error: std::io::Error) -> RemoteError {
    if error.kind() == std::io::ErrorKind::NotFound {
        path_error(format!(
            "Filesystem object not found: \"{}\"",
            path.display()
        ))
    } else {
        io_error(error)
    }
}

fn handle_error(error: std::io::Error) -> RemoteError {
    path_error(format!(
        "Cannot verify the opened filesystem object's final path: {error}"
    ))
}

/// The OS handle type a final path can be read from: a file descriptor on Unix,
/// a `HANDLE` on Windows. A [`File`] and a capability [`Dir`] both qualify, so a
/// directory's path is read off its own handle without duplicating it.
#[cfg(unix)]
use std::os::fd::AsFd as AsOsHandle;
#[cfg(windows)]
use std::os::windows::io::AsHandle as AsOsHandle;

#[cfg(target_os = "linux")]
fn final_path_from_handle(handle: &impl AsOsHandle) -> std::io::Result<PathBuf> {
    use std::os::fd::AsRawFd as _;

    std::fs::read_link(format!("/proc/self/fd/{}", handle.as_fd().as_raw_fd()))
}

#[cfg(target_os = "macos")]
fn final_path_from_handle(handle: &impl AsOsHandle) -> std::io::Result<PathBuf> {
    macos::final_path_from_handle(handle)
}

#[cfg(target_os = "macos")]
mod macos {
    #![allow(
        unsafe_code,
        reason = "macOS exposes an opened file descriptor's final path only through fcntl(F_GETPATH)"
    )]
    #![deny(clippy::undocumented_unsafe_blocks)]

    use std::ffi::{CStr, OsStr};
    use std::os::fd::AsRawFd as _;
    use std::os::unix::ffi::OsStrExt as _;
    use std::path::PathBuf;

    use super::AsOsHandle;

    pub(super) fn final_path_from_handle(handle: &impl AsOsHandle) -> std::io::Result<PathBuf> {
        let mut path = [0_i8; nix::libc::PATH_MAX as usize];
        // SAFETY: `path` is writable PATH_MAX-sized storage. The descriptor stays
        // live for the call and F_GETPATH writes a NUL-terminated path on success.
        let result = unsafe {
            nix::libc::fcntl(
                handle.as_fd().as_raw_fd(),
                nix::libc::F_GETPATH,
                path.as_mut_ptr(),
            )
        };
        if result == -1 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: F_GETPATH succeeded, so the buffer contains a NUL-terminated path.
        let bytes = unsafe { CStr::from_ptr(path.as_ptr()) }.to_bytes();
        Ok(PathBuf::from(OsStr::from_bytes(bytes)))
    }
}

#[cfg(windows)]
fn final_path_from_handle(handle: &impl AsOsHandle) -> std::io::Result<PathBuf> {
    windows::final_path_from_handle(handle)
}

#[cfg(windows)]
mod windows {
    #![allow(
        unsafe_code,
        reason = "Windows exposes an opened handle's final path only through GetFinalPathNameByHandleW"
    )]
    #![deny(clippy::undocumented_unsafe_blocks)]

    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt as _;
    use std::os::windows::io::AsRawHandle as _;
    use std::path::PathBuf;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW,
    };

    use super::AsOsHandle;

    pub(super) fn final_path_from_handle(handle: &impl AsOsHandle) -> std::io::Result<PathBuf> {
        let mut buffer = vec![0_u16; 512];
        loop {
            // SAFETY: the handle is live, and `buffer` is writable for the exact
            // number of UTF-16 code units passed to the Windows API.
            let length = unsafe {
                GetFinalPathNameByHandleW(
                    handle.as_handle().as_raw_handle().cast(),
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    FILE_NAME_NORMALIZED,
                )
            };
            if length == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if (length as usize) < buffer.len() {
                let path = PathBuf::from(OsString::from_wide(&buffer[..length as usize]));
                return Ok(super::super::policy::normalize_windows_final_path(&path));
            }
            buffer.resize(length as usize + 1, 0);
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn final_path_from_handle<T>(_handle: &T) -> std::io::Result<PathBuf> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "this platform cannot report an opened filesystem object's final path",
    ))
}

#[cfg(test)]
mod tests {
    use std::io::Read as _;

    use super::*;
    use crate::filesystem::policy::PathPolicy;
    use crate::test_support::scratch_dir;

    #[cfg(unix)]
    struct RenameAfterBind {
        from: PathBuf,
        to: PathBuf,
    }

    #[cfg(unix)]
    impl RenameAfterBind {
        fn apply(&self) {
            std::fs::rename(&self.from, &self.to).unwrap();
        }
    }

    #[cfg(unix)]
    fn swapped_policy_fixture(
        name: &str,
    ) -> (
        crate::test_support::ScratchDir,
        CompiledPolicy,
        PathBuf,
        PathBuf,
        impl FnOnce(),
    ) {
        let scratch = scratch_dir(name);
        let root = scratch.join("root");
        let safe = root.join("safe");
        let outside = scratch.join("outside");
        let link = root.join("link");
        std::fs::create_dir_all(&safe).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(safe.join("secret.txt"), b"inside").unwrap();
        std::fs::write(outside.join("secret.txt"), b"outside").unwrap();
        std::os::unix::fs::symlink(&safe, &link).unwrap();
        let policy = PathPolicy {
            containment_root: Some(root),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let requested = link.join("secret.txt");
        let replacement = outside.clone();
        let swap_ancestor = move || {
            std::fs::remove_file(&link).unwrap();
            std::os::unix::fs::symlink(&replacement, &link).unwrap();
        };
        (scratch, policy, requested, outside, swap_ancestor)
    }

    #[cfg(unix)]
    #[test]
    fn rejects_file_open_when_a_checked_ancestor_swaps_outside() {
        let (_scratch, policy, requested, _outside, swap_ancestor) =
            swapped_policy_fixture("filesystem-capability-file-swap");

        let error = open_existing_file_with_hook(&policy, &requested, swap_ancestor).unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_directory_open_when_a_checked_ancestor_swaps_outside() {
        let (_scratch, policy, requested, _outside, swap_ancestor) =
            swapped_policy_fixture("filesystem-capability-directory-swap");
        let directory = requested.parent().unwrap();

        let error = match open_directory_with_hook(&policy, directory, swap_ancestor) {
            Ok(_) => panic!("the swapped directory must be rejected"),
            Err(error) => error,
        };

        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_create_below_an_ancestor_that_swaps_outside() {
        let (_scratch, policy, requested, outside, swap_ancestor) =
            swapped_policy_fixture("filesystem-capability-parent-swap");
        let missing = requested.parent().unwrap().join("new/note.txt");

        let error = match verified_parent_with_hook(&policy, &missing, true, swap_ancestor) {
            Ok(_) => panic!("the swapped parent must be rejected"),
            Err(error) => error,
        };

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!outside.join("new/note.txt").exists());
    }

    /// Runs [`open_or_create_child`] for the missing child `new` of a fresh
    /// `root` while `other_writer` takes that name first.
    fn create_child_after(
        name: &str,
        other_writer: impl FnOnce(&Path),
    ) -> (crate::test_support::ScratchDir, Result<Dir, RemoteError>) {
        let scratch = scratch_dir(name);
        let root = scratch.join("root");
        std::fs::create_dir(&root).unwrap();
        let child = root.join("new");
        let outcome = open_or_create_child_with_hook(
            Dir::open_ambient_dir(&root, ambient_authority()).unwrap(),
            &OsString::from("new"),
            true,
            &child.join("note.txt"),
            || other_writer(&child),
        );
        (scratch, outcome)
    }

    #[test]
    fn a_missing_parent_another_writer_creates_first_is_used() {
        let (scratch, outcome) = create_child_after("filesystem-capability-parent-race", |child| {
            std::fs::create_dir(child).unwrap();
        });

        let dir = outcome.unwrap_or_else(|error| {
            panic!("expected the other writer's directory to be used | received {error:?}")
        });
        dir.write("note.txt", b"ours").unwrap();
        assert_eq!(
            std::fs::read(scratch.join("root/new/note.txt")).unwrap(),
            b"ours"
        );
    }

    #[test]
    fn a_file_planted_where_a_missing_parent_goes_is_refused() {
        let (scratch, outcome) = create_child_after("filesystem-capability-parent-file", |child| {
            std::fs::write(child, b"theirs").unwrap();
        });

        let error = outcome.expect_err("a planted file must be refused");
        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert_eq!(std::fs::read(scratch.join("root/new")).unwrap(), b"theirs");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_planted_where_a_missing_parent_goes_is_not_followed() {
        for (name, target) in [("existing", "outside"), ("dangling", "absent")] {
            let (_scratch, outcome) = create_child_after(
                &format!("filesystem-capability-parent-symlink-{name}"),
                |child| {
                    let scratch = child.ancestors().nth(2).unwrap();
                    std::fs::create_dir(scratch.join("outside")).unwrap();
                    std::os::unix::fs::symlink(scratch.join(target), child).unwrap();
                },
            );

            let error = outcome
                .err()
                .unwrap_or_else(|| panic!("a symlink to an {name} target must be refused"));
            assert_eq!(error.details.unwrap()["kind"], "path_access", "{name}");
        }
    }

    #[test]
    fn binds_an_existing_file_to_the_opened_object() {
        let scratch = scratch_dir("filesystem-capability-file");
        let file_path = scratch.join("note.txt");
        std::fs::write(&file_path, b"bound").unwrap();
        let policy = PathPolicy {
            containment_root: Some(scratch.to_path_buf()),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let mut file = open_existing_file(&policy, &file_path).unwrap();
        let mut content = String::new();
        file.read_to_string(&mut content).unwrap();

        assert_eq!(content, "bound");
    }

    #[test]
    fn reports_missing_parent_without_creating_it() {
        let scratch = scratch_dir("filesystem-capability-missing-parent");
        let root = scratch.join("root");
        std::fs::create_dir(&root).unwrap();
        let requested = root.join("missing/note.txt");
        let policy = PathPolicy {
            containment_root: Some(root),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        assert!(
            verified_parent_if_present(&policy, &requested)
                .unwrap()
                .is_none()
        );
        assert!(!requested.parent().unwrap().exists());
    }

    #[test]
    fn exact_file_roots_can_bind_their_parent_without_authorizing_siblings() {
        let scratch = scratch_dir("filesystem-capability-file-root");
        let allowed = scratch.join("allowed.txt");
        let sibling = scratch.join("sibling.txt");
        std::fs::write(&allowed, b"allowed").unwrap();
        std::fs::write(&sibling, b"sibling").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![allowed.clone()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let parent = verified_parent(&policy, &allowed, false).unwrap();
        assert!(
            parent
                .with_parent(|dir, leaf| {
                    dir.symlink_metadata(leaf)
                        .map(|metadata| metadata.is_file())
                        .map_err(|error| open_error(leaf, error))
                })
                .unwrap()
        );
        assert!(verified_parent(&policy, &sibling, false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn parent_operation_cannot_follow_a_descendant_renamed_after_binding() {
        let scratch = scratch_dir("filesystem-capability-parent-rename-after-bind");
        let root = scratch.join("root");
        let nested = root.join("safe/nested");
        let relocated = scratch.join("outside/nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(relocated.parent().unwrap()).unwrap();
        let requested = nested.join("new.txt");
        let policy = PathPolicy {
            containment_root: Some(root),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = verified_parent(&policy, &requested, false).unwrap();
        let rename = RenameAfterBind {
            from: nested,
            to: relocated.clone(),
        };

        rename.apply();
        let error = parent
            .with_parent(|dir, leaf| {
                dir.create_dir(leaf)
                    .map_err(|error| open_error(leaf, error))
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!relocated.join("new.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn directory_operation_cannot_read_a_descendant_renamed_after_binding() {
        use std::cell::Cell;

        let scratch = scratch_dir("filesystem-capability-directory-rename-after-bind");
        let root = scratch.join("root");
        let nested = root.join("safe/nested");
        let relocated = scratch.join("outside/nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(relocated.parent().unwrap()).unwrap();
        std::fs::write(nested.join("secret.txt"), b"outside after rename").unwrap();
        let policy = PathPolicy {
            containment_root: Some(root),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let directory = open_directory(&policy, &nested).unwrap();
        let rename = RenameAfterBind {
            from: nested,
            to: relocated,
        };
        let operation_ran = Cell::new(false);

        rename.apply();
        let error = directory
            .with_dir(|dir| {
                operation_ran.set(true);
                dir.entries()
                    .map(|_| ())
                    .map_err(crate::filesystem::io::io_error)
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!operation_ran.get());
    }

    #[cfg(unix)]
    #[test]
    fn directory_operation_cannot_follow_a_containment_root_renamed_after_binding() {
        use std::cell::Cell;

        let scratch = scratch_dir("filesystem-capability-containment-root-rename");
        let root = scratch.join("root");
        let nested = root.join("nested");
        let relocated = scratch.join("relocated-root");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("secret.txt"), b"must not be read").unwrap();
        let policy = PathPolicy {
            containment_root: Some(root.clone()),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let directory = open_directory(&policy, &nested).unwrap();
        let rename = RenameAfterBind {
            from: root,
            to: relocated,
        };
        let operation_ran = Cell::new(false);

        rename.apply();
        let error = directory
            .with_dir(|dir| {
                operation_ran.set(true);
                dir.entries()
                    .map(|_| ())
                    .map_err(crate::filesystem::io::io_error)
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!operation_ran.get());
    }

    #[cfg(unix)]
    #[test]
    fn parent_operation_cannot_follow_an_allowed_root_renamed_after_binding() {
        let scratch = scratch_dir("filesystem-capability-allowed-root-rename");
        let allowed = scratch.join("allowed");
        let nested = allowed.join("nested");
        let relocated = scratch.join("relocated-allowed");
        std::fs::create_dir_all(&nested).unwrap();
        let requested = nested.join("new.txt");
        let policy = PathPolicy {
            allowed_roots: vec![allowed.clone()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = verified_parent(&policy, &requested, false).unwrap();
        let rename = RenameAfterBind {
            from: allowed,
            to: relocated.clone(),
        };

        rename.apply();
        let error = parent
            .with_parent(|dir, leaf| {
                dir.create_dir(leaf)
                    .map_err(|error| open_error(leaf, error))
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!relocated.join("nested/new.txt").exists());
    }

    fn contained_policy(root: &Path) -> CompiledPolicy {
        PathPolicy {
            containment_root: Some(root.to_path_buf()),
            ..PathPolicy::default()
        }
        .compile()
        .unwrap()
    }

    #[test]
    fn checked_child_reports_the_final_path_of_the_directory_it_opened() {
        let scratch = scratch_dir("filesystem-capability-checked-child");
        let root = scratch.join("root");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        let policy = contained_policy(&root);
        let parent = open_directory(&policy, &root).unwrap();

        let child = parent
            .with_dir(|dir| {
                open_checked_child(&policy, &root.join("nested"), dir, OsStr::new("nested"))
            })
            .unwrap()
            .expect("an existing subdirectory opens");

        let expected = std::fs::canonicalize(root.join("nested")).unwrap();
        // `canonicalize` returns a `\\?\`-prefixed path on Windows; a final
        // path is reported without the prefix.
        #[cfg(windows)]
        let expected = crate::filesystem::policy::normalize_windows_final_path(&expected);
        assert!(
            paths_equal(&child.final_path, &expected),
            "expected the final path of the opened subdirectory | expected: {} | received: {}",
            expected.display(),
            child.final_path.display()
        );
    }

    #[test]
    fn checked_child_is_none_for_a_name_that_is_gone_or_not_a_directory() {
        let scratch = scratch_dir("filesystem-capability-checked-child-gone");
        let root = scratch.join("root");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("plain.txt"), b"x").unwrap();
        let policy = contained_policy(&root);
        let parent = open_directory(&policy, &root).unwrap();

        for name in ["missing", "plain.txt"] {
            let child = parent
                .with_dir(|dir| {
                    open_checked_child(&policy, &root.join(name), dir, OsStr::new(name))
                })
                .unwrap();
            assert!(
                child.is_none(),
                "expected `{name}` to be skipped, not opened as a directory"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn checked_child_never_opens_a_symlink_even_when_it_points_inside_the_policy() {
        let scratch = scratch_dir("filesystem-capability-checked-child-symlink");
        let root = scratch.join("root");
        let outside = scratch.join("outside");
        std::fs::create_dir_all(root.join("real")).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("inward")).unwrap();
        std::os::unix::fs::symlink(&outside, root.join("outward")).unwrap();
        let policy = contained_policy(&root);
        let parent = open_directory(&policy, &root).unwrap();

        for name in ["inward", "outward"] {
            let child = parent
                .with_dir(|dir| {
                    open_checked_child(&policy, &root.join(name), dir, OsStr::new(name))
                })
                .unwrap();
            assert!(
                child.is_none(),
                "expected the symlink `{name}` to be skipped, not followed"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn checked_child_refuses_a_held_parent_that_was_renamed_outside_the_policy() {
        let scratch = scratch_dir("filesystem-capability-checked-child-held-parent-moved");
        let root = scratch.join("root");
        let relocated = scratch.join("relocated");
        std::fs::create_dir_all(root.join("parent/nested")).unwrap();
        let policy = contained_policy(&root);
        // A handle the caller keeps, as the walk does for the directory it is in.
        let held = Dir::open_ambient_dir(root.join("parent"), ambient_authority()).unwrap();

        std::fs::rename(root.join("parent"), &relocated).unwrap();
        let error = match open_checked_child(
            &policy,
            &root.join("parent/nested"),
            &held,
            OsStr::new("nested"),
        ) {
            Ok(_) => panic!("a child below a held parent that left the policy must be refused"),
            Err(error) => error,
        };

        assert!(
            is_outside_policy_error(&error),
            "expected the `outsidePolicy` marker a walk uses to skip the subtree | received: {error:?}"
        );
        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[test]
    fn only_a_refused_policy_check_carries_the_outside_policy_marker() {
        let unrelated = path_error("Cannot verify the opened filesystem object's final path");

        assert!(
            !is_outside_policy_error(&unrelated),
            "expected a plain path_access error not to read as outside the policy | received: {unrelated:?}"
        );
    }

    #[test]
    fn a_vanished_or_replaced_directory_is_recognized_by_its_error_kind() {
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::NotADirectory,
            std::io::ErrorKind::TooManyLinks,
        ] {
            assert!(
                is_vanished_or_replaced_directory(&std::io::Error::from(kind)),
                "expected {kind:?} to count as a vanished or replaced directory"
            );
        }
        assert!(
            !is_vanished_or_replaced_directory(&std::io::Error::from(
                std::io::ErrorKind::PermissionDenied
            )),
            "expected PermissionDenied to stay a real failure"
        );
    }

    /// cap-std stops at a Windows symlink or junction with this raw error,
    /// which std reports as `Uncategorized`, so only the raw code identifies it.
    #[cfg(windows)]
    #[test]
    fn a_windows_reparse_point_refusal_counts_as_a_replaced_directory() {
        use windows_sys::Win32::Foundation::ERROR_STOPPED_ON_SYMLINK;

        let error = std::io::Error::from_raw_os_error(ERROR_STOPPED_ON_SYMLINK.cast_signed());

        assert!(
            is_vanished_or_replaced_directory(&error),
            "expected ERROR_STOPPED_ON_SYMLINK (kind {:?}) to count as a replaced directory",
            error.kind()
        );
    }

    /// A junction in place of a directory is what `ERROR_STOPPED_ON_SYMLINK`
    /// reports in practice; opening it must be skipped, not an error.
    #[cfg(windows)]
    #[test]
    fn checked_child_is_none_for_a_junction() {
        let scratch = scratch_dir("filesystem-capability-checked-child-junction");
        let root = scratch.join("root");
        let outside = scratch.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(root.join("linked"))
            .arg(&outside)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "expected `mklink /J` to create the junction | stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let policy = contained_policy(&root);
        let parent = open_directory(&policy, &root).unwrap();

        let child = parent
            .with_dir(|dir| {
                open_checked_child(&policy, &root.join("linked"), dir, OsStr::new("linked"))
            })
            .unwrap();

        assert!(
            child.is_none(),
            "expected the junction `linked` to be skipped, not followed"
        );
    }

    #[test]
    fn deny_only_policy_uses_a_fixed_filesystem_root_anchor() {
        let scratch = scratch_dir("filesystem-capability-deny-only");
        let allowed = scratch.join("allowed");
        let denied = scratch.join("denied");
        std::fs::create_dir_all(&allowed).unwrap();
        std::fs::create_dir(&denied).unwrap();
        let policy = PathPolicy {
            denied_roots: vec![denied.clone()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let directory = open_directory(&policy, &allowed).unwrap();
        directory
            .with_dir(|dir| {
                dir.entries()
                    .map(|_| ())
                    .map_err(crate::filesystem::io::io_error)
            })
            .unwrap();
        assert!(open_directory(&policy, &denied).is_err());
    }
}
