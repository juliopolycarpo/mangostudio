//! Synchronous bounded file operations, called only from the blocking pool.

use std::ffi::OsString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[cfg(all(test, target_os = "linux"))]
use cap_fs_ext::MetadataExt as _;
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt as _};
use cap_std::fs::{Dir, OpenOptions as CapOpenOptions};
use mango_protocol::error::{RemoteError, codes};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::capability::{self, VerifiedParent};
use super::policy::CompiledPolicy;
use super::service::{BYTE_VIEW_MAX_BYTES, READ_MAX_BYTES};
use crate::file_identity::{ObjectIdentity, object_identity};

#[derive(Debug)]
pub(super) struct Observed {
    pub bytes: Vec<u8>,
    pub mtime_ms: f64,
}

/// Metadata needed by filesystem operations after a regular-file check.
#[derive(Debug)]
pub(super) struct FileInfo {
    pub(super) len: u64,
}

struct PathMetadata {
    is_file: bool,
    is_dir: bool,
    len: u64,
}

/// What tells a file apart from a save over it: another file under the name, or
/// new content in the same one.
#[derive(PartialEq)]
struct FileVersion {
    identity: ObjectIdentity,
    len: u64,
    modified: std::time::SystemTime,
}

/// The bytes an atomic replacement publishes: held in memory, or streamed
/// from an open file whose SHA-256 the caller already verified, so a restore
/// of a file too large to hold never buffers it.
pub(super) enum Payload<'a> {
    Bytes(&'a [u8]),
    Stream {
        source: &'a mut File,
        sha256: &'a str,
    },
}

/// Hashes everything written through it, so a streamed copy is checked
/// against its expected digest without a second pass over the file.
struct HashingWriter<'a, W: Write> {
    inner: &'a mut W,
    hasher: Sha256,
}

impl<W: Write> Write for HashingWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.hasher.update(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl Payload<'_> {
    fn write_to(&mut self, out: &mut impl Write) -> std::io::Result<()> {
        match self {
            Self::Bytes(bytes) => out.write_all(bytes),
            Self::Stream { source, sha256 } => {
                let mut hashing = HashingWriter {
                    inner: out,
                    hasher: Sha256::new(),
                };
                std::io::copy(source, &mut hashing)?;
                let copied = hex(&hashing.hasher.finalize());
                if copied == *sha256 {
                    return Ok(());
                }
                Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "streamed content hashes to {copied}, but its verified digest is {sha256}"
                    ),
                ))
            }
        }
    }

    /// Prepares a second [`Self::write_to`].
    fn rewind(&mut self) -> std::io::Result<()> {
        match self {
            Self::Bytes(_) => Ok(()),
            Self::Stream { source, .. } => source.rewind(),
        }
    }

    /// The digest the published file must carry; the post-write identity
    /// check compares the temporary file against it, so a stream that
    /// delivers different bytes than its caller verified never publishes.
    fn sha256(&self) -> String {
        match self {
            Self::Bytes(bytes) => sha256_hex(bytes),
            Self::Stream { sha256, .. } => (*sha256).to_owned(),
        }
    }
}

pub(super) fn path_error(message: impl Into<String>) -> RemoteError {
    RemoteError::new(codes::INTERNAL, message).with_detail("kind", "path_access")
}

/// Refuses a target whose existing `ancestor` is not a directory, carrying
/// the blocker in `notDirectoryParent` so a caller can name it in its own
/// words.
///
/// # Example
///
/// ```ignore
/// return Err(not_directory_parent_error(target, Path::new("/work/notes.txt")));
/// ```
pub(super) fn not_directory_parent_error(target: &Path, ancestor: &Path) -> RemoteError {
    path_error(format!(
        "Cannot create \"{}\": parent \"{}\" is not a directory.",
        target.display(),
        ancestor.display()
    ))
    .with_detail("notDirectoryParent", ancestor.to_string_lossy().as_ref())
}

/// Maps a failed parent creation for `target`, naming the nearest existing
/// ancestor when it is not a directory instead of surfacing the raw OS error.
fn parent_creation_error(target: &Path, parent: &Path, error: std::io::Error) -> RemoteError {
    let blocker = parent
        .ancestors()
        .find_map(|ancestor| fs::metadata(ancestor).ok().map(|found| (ancestor, found)));
    match blocker {
        Some((ancestor, metadata)) if !metadata.is_dir() => {
            not_directory_parent_error(target, ancestor)
        }
        _ => io_error(error),
    }
}

pub(super) fn io_error(error: std::io::Error) -> RemoteError {
    RemoteError::new(codes::INTERNAL, error.to_string())
}

/// The boolean a refusal carries under `key`, or `None` when it carries none.
///
/// # Example
///
/// ```ignore
/// if detail_flag(&error, "notFound") == Some(true) { /* already gone */ }
/// ```
pub(super) fn detail_flag(error: &RemoteError, key: &str) -> Option<bool> {
    error.details.as_ref()?.get(key)?.as_bool()
}

/// The text a refusal carries under `key`, or `None` when it carries none.
///
/// # Example
///
/// ```ignore
/// assert_eq!(detail_str(&path_error("refused"), "kind"), Some("path_access"));
/// ```
pub(super) fn detail_str<'a>(error: &'a RemoteError, key: &str) -> Option<&'a str> {
    error.details.as_ref()?.get(key)?.as_str()
}

fn file_not_found(path: &Path) -> RemoteError {
    path_error(format!("File not found: \"{}\"", path.display()))
}

fn is_missing_path_error(error: &RemoteError) -> bool {
    error.message.starts_with("File not found:")
        || error.message.starts_with("Filesystem object not found:")
}

/// Whether an I/O helper found no filesystem object at its requested path.
pub(super) fn is_not_found(error: &RemoteError) -> bool {
    detail_flag(error, "notFound") == Some(true) || is_missing_path_error(error)
}

/// Gives actionable read-before-write guidance only for an unread file.
pub(super) fn explain_unread(
    policy: &CompiledPolicy,
    path: &Path,
    action: &str,
    error: RemoteError,
) -> RemoteError {
    if detail_str(&error, "kind") != Some("file_not_read") {
        return error;
    }
    let Ok(metadata) = metadata_for_diagnostic(policy, path) else {
        return error;
    };
    if !metadata.is_file {
        return error;
    }
    let size = metadata.len;
    if size > READ_MAX_BYTES as u64 {
        return path_error(format!(
            "Cannot {action} \"{}\": it is {size} bytes, past the {READ_MAX_BYTES}-byte read_file limit, so the read-before-{action} guard cannot be satisfied for this path.",
            path.display()
        ));
    }
    let mut prefix = Vec::with_capacity(8192);
    if open_read_scoped(policy, path)
        .and_then(|file| file.take(8192).read_to_end(&mut prefix).map_err(io_error))
        .is_err()
        || !super::text::looks_binary(&prefix)
    {
        return error;
    }
    if size > BYTE_VIEW_MAX_BYTES as u64 {
        return path_error(format!(
            "Cannot {action} \"{}\": it is a binary file of {size} bytes, past the {BYTE_VIEW_MAX_BYTES}-byte read_file byte-view limit, so the read-before-{action} guard cannot be satisfied for this path.",
            path.display()
        ));
    }
    path_error(format!(
        "Cannot {action} \"{}\": it is a binary file, so read_file cannot read it as text. Read it with view \"hex\" or \"base64\" first to satisfy the read-before-{action} guard.",
        path.display()
    ))
}

pub(super) fn check_cancel(cancel: &CancellationToken) -> Result<(), RemoteError> {
    if cancel.is_cancelled() {
        return Err(RemoteError::new(
            codes::CANCELLED,
            "Filesystem operation cancelled",
        ));
    }
    Ok(())
}

fn not_a_regular_file(path: &Path) -> RemoteError {
    path_error(format!(
        "Cannot read \"{}\": it is not a regular file.",
        path.display()
    ))
}

/// Whether a failed file open was Windows refusing a directory.
///
/// POSIX opens a directory for reading, and refuses an exclusive create on
/// one as "already exists"; Windows refuses both opens with "Access is
/// denied" unless the caller asks for backup semantics. This classifies that
/// refusal after the fact, through the same policy-bound, link-preserving
/// lookup as the other diagnostics, so the failure reads the same on every
/// host and no directory is ever opened. Always false elsewhere, where POSIX
/// already reports the directory.
///
/// # Example
///
/// ```ignore
/// if windows_refused_directory(&policy, path) { return Err(not_a_regular_file(path)); }
/// ```
fn windows_refused_directory(policy: &CompiledPolicy, path: &Path) -> bool {
    cfg!(windows) && metadata_for_diagnostic(policy, path).is_ok_and(|metadata| metadata.is_dir)
}

pub(super) fn read(
    policy: &CompiledPolicy,
    path: &Path,
    max_bytes: usize,
    cancel: &CancellationToken,
) -> Result<Observed, RemoteError> {
    check_cancel(cancel)?;
    let mut file = open_read_scoped(policy, path).map_err(|error| {
        if is_missing_path_error(&error) {
            return file_not_found(path);
        }
        if windows_refused_directory(policy, path) {
            return not_a_regular_file(path);
        }
        error
    })?;
    let before = file.metadata().map_err(io_error)?;
    if !before.is_file() {
        return Err(not_a_regular_file(path));
    }
    if before.len() > max_bytes as u64 {
        return Err(too_large(
            path,
            &format!("{} bytes", before.len()),
            max_bytes,
        ));
    }
    let mut bytes = Vec::with_capacity((before.len() as usize).min(max_bytes));
    let mut chunk = [0; 64 * 1024];
    loop {
        check_cancel(cancel)?;
        let remaining = (max_bytes + 1 - bytes.len()).min(chunk.len());
        if remaining == 0 {
            break;
        }
        let count = file.read(&mut chunk[..remaining]).map_err(io_error)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
    if bytes.len() > max_bytes {
        return Err(too_large(
            path,
            &format!("at least {} bytes", bytes.len()),
            max_bytes,
        ));
    }
    let after = file.metadata().map_err(io_error)?;
    let stable = before.len() == after.len() && mtime(&before) == mtime(&after);
    Ok(Observed {
        bytes,
        mtime_ms: if stable { mtime(&after) } else { f64::NAN },
    })
}

/// Opens a path for reading without blocking on a FIFO, before its handle
/// and type are checked by the caller.
///
/// # Example
///
/// ```ignore
/// let file = open_read(path).map_err(io_error)?;
/// ```
pub(crate) fn open_read(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Checking metadata after open binds it to the descriptor. Nonblocking
        // open prevents a FIFO replacement from wedging the worker before that check.
        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    options.open(path)
}

fn open_read_scoped(policy: &CompiledPolicy, path: &Path) -> Result<File, RemoteError> {
    if policy.is_unrestricted() {
        return open_read(path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                file_not_found(path)
            } else {
                io_error(error)
            }
        });
    }
    capability::open_existing_file(policy, path)
}

/// Opens a regular file for a caller that streams it, so no byte limit applies
/// and nothing is buffered here. The type check runs on the opened handle.
pub(super) fn open_regular_for_streaming(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<File, RemoteError> {
    let file = open_read_scoped(policy, path).map_err(|error| {
        if windows_refused_directory(policy, path) {
            return not_a_regular_file(path);
        }
        error
    })?;
    if !file.metadata().map_err(io_error)?.is_file() {
        return Err(not_a_regular_file(path));
    }
    Ok(file)
}

fn too_large(path: &Path, observed: &str, max_bytes: usize) -> RemoteError {
    path_error(format!(
        "Cannot read \"{}\": file is too large ({observed}; limit is {max_bytes}).",
        path.display()
    ))
    .with_detail("limitBytes", max_bytes)
}

fn mtime(metadata: &Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(f64::NAN, |duration| duration.as_secs_f64() * 1000.0)
}

pub(super) fn current_metadata(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<(u64, f64), RemoteError> {
    let metadata = open_read_scoped(policy, path)
        .map_err(|error| {
            if is_missing_path_error(&error) {
                file_not_found(path)
            } else {
                error
            }
        })?
        .metadata()
        .map_err(io_error)?;
    Ok((metadata.len(), mtime(&metadata)))
}

/// Checks for a regular file through a verified parent without following a link.
///
/// # Example
///
/// ```ignore
/// if path_is_file(&policy, destination)? { /* preserve existing content */ }
/// ```
pub(super) fn path_is_file(policy: &CompiledPolicy, path: &Path) -> Result<bool, RemoteError> {
    if policy.is_unrestricted() {
        return Ok(path.is_file());
    }
    let Some(parent) = capability::verified_parent_if_present(policy, path)? else {
        return Ok(false);
    };
    parent.with_parent(|dir, leaf| match dir.symlink_metadata(leaf) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io_error(error)),
    })
}

/// Whether nothing is at a path. That includes a path below a file, which Unix
/// reports as "not a directory".
fn is_absent(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

/// What `snapshot.hash` reports beside the digest, read from the path's own
/// directory entry rather than from whatever a link points at.
#[derive(Debug, PartialEq)]
pub(super) struct SnapshotStat {
    pub(super) len: u64,
    /// Milliseconds since the Unix epoch; absent when the platform has none.
    pub(super) modified_ms: Option<f64>,
    pub(super) symlink: bool,
}

fn snapshot_stat_of(
    len: u64,
    modified: Option<std::time::SystemTime>,
    symlink: bool,
) -> SnapshotStat {
    let modified_ms = modified
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0);
    SnapshotStat {
        len,
        modified_ms,
        symlink,
    }
}

/// `lstat`s `path` through a verified parent, so a link is reported as a link.
///
/// Lets a checkpoint caller tell a symlink from a regular file (the hash
/// follows links), size its snapshot before loading content, and tell a file
/// the command wrote from one that was already there.
///
/// # Example
///
/// ```ignore
/// let Some(stat) = snapshot_stat(&policy, path)? else { return Ok(json!({"hash": null})) };
/// ```
pub(super) fn snapshot_stat(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<Option<SnapshotStat>, RemoteError> {
    if policy.is_unrestricted() {
        return match fs::symlink_metadata(path) {
            Ok(metadata) => Ok(Some(snapshot_stat_of(
                metadata.len(),
                metadata.modified().ok(),
                metadata.file_type().is_symlink(),
            ))),
            Err(error) if is_absent(&error) => Ok(None),
            Err(error) => Err(io_error(error)),
        };
    }
    let Some(parent) = capability::verified_parent_if_present(policy, path)? else {
        return Ok(None);
    };
    parent.with_parent(|dir, leaf| match dir.symlink_metadata(leaf) {
        Ok(metadata) => Ok(Some(snapshot_stat_of(
            metadata.len(),
            metadata
                .modified()
                .ok()
                .map(cap_std::time::SystemTime::into_std),
            metadata.file_type().is_symlink(),
        ))),
        Err(error) if is_absent(&error) => Ok(None),
        Err(error) => Err(io_error(error)),
    })
}

/// Checks whether a path resolves to a regular file without opening it.
///
/// Callers still open through the capability after this classification, so the
/// metadata result cannot authorize a later operation by itself.
fn resolved_path_is_file(policy: &CompiledPolicy, path: &Path) -> Result<bool, RemoteError> {
    policy.check(path)?;
    match fs::metadata(path) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) if is_absent(&error) => Ok(false),
        Err(error) => Err(io_error(error)),
    }
}

/// Hashes a committed file with fixed memory; callers must finish after mutation begins.
pub(super) fn hash_file(policy: &CompiledPolicy, path: &Path) -> Result<String, RemoteError> {
    let Some(mut file) = open_hash_file_if_present(policy, path)? else {
        return Err(file_not_found(path));
    };
    if !file.metadata().map_err(io_error)?.is_file() {
        return Err(path_error(format!(
            "Cannot hash \"{}\": it is not a regular file.",
            path.display()
        )));
    }
    hash_open_file(&mut file)
}

/// Hashes a present regular file in fixed memory, observing cancellation between chunks.
pub(super) fn hash_file_if_present_cancellable(
    policy: &CompiledPolicy,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<Option<String>, RemoteError> {
    check_cancel(cancel)?;
    // On Windows, opening a directory as a regular file can fail before we can
    // inspect its metadata. Classify it first so snapshot.hash matches
    // Bun.file(path).exists(), which treats directories as absent.
    if !resolved_path_is_file(policy, path)? {
        check_cancel(cancel)?;
        return Ok(None);
    }
    let Some(mut file) = open_hash_file_if_present(policy, path)? else {
        check_cancel(cancel)?;
        return Ok(None);
    };
    if !file.metadata().map_err(io_error)?.is_file() {
        check_cancel(cancel)?;
        return Ok(None);
    }
    hash_reader_cancellable(&mut file, cancel).map(Some)
}

fn open_hash_file_if_present(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<Option<File>, RemoteError> {
    match open_read_scoped(policy, path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if is_not_found(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn hash_open_file(file: &mut File) -> Result<String, RemoteError> {
    hash_reader(file, None)
}

fn hash_reader_cancellable(
    reader: &mut impl Read,
    cancel: &CancellationToken,
) -> Result<String, RemoteError> {
    hash_reader(reader, Some(cancel))
}

/// Hashes a reader in fixed memory, checking `cancel` around every read.
fn hash_reader(
    reader: &mut impl Read,
    cancel: Option<&CancellationToken>,
) -> Result<String, RemoteError> {
    let check = || cancel.map_or(Ok(()), check_cancel);
    let mut hasher = Sha256::new();
    let mut chunk = [0; 64 * 1024];
    loop {
        check()?;
        let count = reader.read(&mut chunk).map_err(io_error)?;
        check()?;
        if count == 0 {
            break;
        }
        hasher.update(&chunk[..count]);
    }
    Ok(hex(&hasher.finalize()))
}

pub(super) use crate::hex::{hex, sha256_hex};

pub(super) fn assert_regular(
    policy: &CompiledPolicy,
    path: &Path,
    action: &str,
) -> Result<FileInfo, RemoteError> {
    let metadata = metadata_for_diagnostic(policy, path).map_err(|error| {
        if is_missing_path_error(&error) {
            file_not_found(path)
        } else {
            error
        }
    })?;
    if !metadata.is_file {
        return Err(path_error(format!(
            "Cannot {action} \"{}\": it is not a regular file. Directories and symbolic links are not supported.",
            path.display()
        )));
    }
    let len = if policy.is_unrestricted() {
        metadata.len
    } else {
        capability::open_existing_file(policy, path)?
            .metadata()
            .map_err(io_error)?
            .len()
    };
    Ok(FileInfo { len })
}

fn metadata_for_diagnostic(
    policy: &CompiledPolicy,
    path: &Path,
) -> Result<PathMetadata, RemoteError> {
    if policy.is_unrestricted() {
        return match fs::symlink_metadata(path) {
            Ok(metadata) => Ok(PathMetadata {
                is_file: metadata.is_file(),
                is_dir: metadata.is_dir(),
                len: metadata.len(),
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(file_not_found(path)),
            Err(error) => Err(io_error(error)),
        };
    }
    let parent = capability::verified_parent(policy, path, false)?;
    parent.with_parent(|dir, leaf| match dir.symlink_metadata(leaf) {
        Ok(metadata) => Ok(PathMetadata {
            is_file: metadata.is_file(),
            is_dir: metadata.is_dir(),
            len: metadata.len(),
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(file_not_found(path)),
        Err(error) => Err(io_error(error)),
    })
}

/// What a caller knows to be at a path before it changes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CurrentContent<'a> {
    Absent,
    Sha256(&'a str),
}

/// Puts `content` at `path`, whether that creates or replaces a file, unless
/// the path stopped holding `current`; [`is_destination_conflict`] recognizes
/// that refusal.
///
/// A stream is copied in fixed memory and checked against the digest its
/// caller verified, so a source that changed after verification is never
/// published. Nothing is fsynced, matching the TypeScript durability contract.
/// The caller holds path locks.
///
/// # Example
///
/// ```ignore
/// let mut staged = File::open(staged_path)?;
/// let content = Payload::Stream { source: &mut staged, sha256: &verified_sha256 };
/// restore(&policy, path, content, CurrentContent::Absent)?;
/// ```
pub(super) fn restore(
    policy: &CompiledPolicy,
    path: &Path,
    content: Payload<'_>,
    current: CurrentContent<'_>,
) -> Result<f64, RemoteError> {
    with_write_parent(policy, path, |dir, leaf| {
        let mode = inspect_destination_in(dir, leaf, path, || {})?;
        let destination = match (current, &mode) {
            (CurrentContent::Absent, None) => Destination::Absent(&NATIVE_NO_REPLACE),
            (CurrentContent::Sha256(sha256), Some(_)) => Destination::Holding(sha256),
            (CurrentContent::Absent, Some(_)) | (CurrentContent::Sha256(_), None) => {
                return Err(destination_changed_error(path));
            }
        };
        let replacement = Replacement {
            bytes: content,
            mode,
            destination,
            reread: Reread::for_policy(policy),
        };
        write_replacement_in(dir, leaf, path, &temporary_name()?, replacement)
    })
}

/// Whether a write or move was refused because its destination, or the file to
/// move, is not what the caller expected there.
pub(super) fn is_destination_conflict(error: &RemoteError) -> bool {
    detail_str(error, "kind") == Some("file_changed")
        || detail_flag(error, "alreadyExists") == Some(true)
}

/// Deletes the file at `path` unless it has other content than `sha256`, which
/// [`is_destination_conflict`] recognizes. A file that is gone leaves nothing
/// to do.
pub(super) fn delete_current(
    policy: &CompiledPolicy,
    path: &Path,
    sha256: &str,
) -> Result<(), RemoteError> {
    delete_current_with_hook(policy, path, sha256, &NATIVE_NO_REPLACE, |_| {})
}

/// [`delete_current`] for a caller that needs the file to be there: one that is
/// gone is refused with `notFound: true`. Returns the permissions the file had,
/// for [`recreate`].
pub(super) fn delete_holding(
    policy: &CompiledPolicy,
    path: &Path,
    sha256: &str,
) -> Result<fs::Permissions, RemoteError> {
    with_parent(policy, path, MissingParent::Refuse, |dir, leaf| {
        let permissions = dir
            .open_with(leaf, &read_nofollow_options())
            .and_then(|file| file.into_std().metadata())
            .map_err(delete_error)?
            .permissions();
        remove_holding(dir, leaf, path, sha256, &NATIVE_NO_REPLACE, |_| {})?;
        Ok(permissions)
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemovalHookPhase {
    Hashed,
    Checked,
}

fn delete_current_with_hook(
    policy: &CompiledPolicy,
    path: &Path,
    sha256: &str,
    publication: &NoReplacePublication,
    hook: impl FnMut(RemovalHookPhase),
) -> Result<(), RemoteError> {
    with_parent(policy, path, MissingParent::Refuse, |dir, leaf| {
        remove_holding(dir, leaf, path, sha256, publication, hook)
    })
    .or_else(|error| {
        if is_not_found(&error) {
            Ok(())
        } else {
            Err(error)
        }
    })
}

/// Removes `leaf` while it has this content.
///
/// No portable call removes a name on the condition that it holds a given file.
/// The file is renamed to a name nobody saves to first, and checked again
/// there; a save that took the name over in between goes back.
fn remove_holding(
    dir: &Dir,
    leaf: &Path,
    path: &Path,
    sha256: &str,
    publication: &NoReplacePublication,
    mut hook: impl FnMut(RemovalHookPhase),
) -> Result<(), RemoteError> {
    let version = match version_holding(dir, leaf, sha256, || hook(RemovalHookPhase::Hashed)) {
        Ok(Some(version)) => version,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(delete_error(error));
        }
        Ok(None) | Err(_) => return Err(destination_changed_error(path)),
    };
    hook(RemovalHookPhase::Checked);
    let name = temporary_name()?;
    let private = Path::new(&name);
    capability::rename_child(dir, leaf, private).map_err(delete_error)?;
    let unchanged = named_version(dir, private).is_ok_and(|named| named == version)
        || holds_content(dir, private, sha256);
    let refusal = if unchanged {
        match capability::remove_child(dir, private) {
            Ok(()) => return Ok(()),
            Err(error) => delete_error(error),
        }
    } else {
        destination_changed_error(path)
    };
    let Err(cause) = put_back(dir, private, leaf, path, publication) else {
        return Err(refusal);
    };
    let message = format!(
        "Could not delete \"{}\" and could not give the file its name back: it is now \"{}\". Cause: {cause}",
        path.display(),
        path.with_file_name(private).display()
    );
    (publication.warn)(&message);
    Err(path_error(message).with_detail("pathsMayHaveChanged", true))
}

/// Renames `private` back to `leaf` unless another file took that name.
///
/// Where the file system cannot refuse a taken name by itself, this looks
/// first and then renames. A file saved in that moment is lost; leaving this
/// one under a name nobody looks for is the greater risk.
fn put_back(
    dir: &Dir,
    private: &Path,
    leaf: &Path,
    path: &Path,
    publication: &NoReplacePublication,
) -> std::io::Result<()> {
    #[cfg(unix)]
    let options = read_nofollow_options();
    #[cfg(windows)]
    let options = {
        use cap_std::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_READ};

        // The no-replace rename works on this handle.
        let mut options = read_nofollow_options();
        options.access_mode(FILE_GENERIC_READ | DELETE);
        options
    };
    let file = dir.open_with(private, &options)?.into_std();
    let put_back = publication.publish(dir, private, leaf, &file, || {
        (publication.warn)(&format!(
            "put \"{}\" back, but could not remove its other name \"{}\"",
            path.display(),
            path.with_file_name(private).display()
        ));
    })?;
    drop(file);
    if put_back {
        return Ok(());
    }
    match dir.symlink_metadata(leaf) {
        Ok(_) => Err(already_exists()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            capability::rename_child(dir, private, leaf)
        }
        Err(error) => Err(error),
    }
}

/// Creates missing parents of `path`, then runs `operation` with the open
/// parent directory and the leaf below it.
///
/// Any restriction goes through [`capability::verified_parent`], which
/// authorizes the parent and re-opens it without following links. With no
/// policy there is nothing to authorize, so [`open_unverified_parent`] opens
/// the parent as named.
///
/// # Example
///
/// ```ignore
/// with_write_parent(&policy, path, |dir, leaf| dir.create(leaf).map_err(io_error))?;
/// ```
fn with_write_parent<T>(
    policy: &CompiledPolicy,
    path: &Path,
    operation: impl FnOnce(&Dir, &Path) -> Result<T, RemoteError>,
) -> Result<T, RemoteError> {
    with_parent(policy, path, MissingParent::Create, operation)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MissingParent {
    Create,
    Refuse,
}

fn with_parent<T>(
    policy: &CompiledPolicy,
    path: &Path,
    missing: MissingParent,
    operation: impl FnOnce(&Dir, &Path) -> Result<T, RemoteError>,
) -> Result<T, RemoteError> {
    let create = missing == MissingParent::Create;
    if !policy.is_unrestricted() {
        return capability::verified_parent(policy, path, create)?.with_parent(operation);
    }
    let named = capability::with_host_name_rules(policy, path)?;
    let leaf = named
        .file_name()
        .ok_or_else(|| capability::missing_filename_error(path))?;
    let parent = named
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let dir = if create {
        fs::create_dir_all(parent)
            .and_then(|()| open_unverified_parent(parent))
            .map_err(|error| parent_creation_error(path, parent, error))?
    } else {
        open_unverified_parent(parent).map_err(delete_error)?
    };
    operation(&dir, Path::new(leaf))
}

/// Opens a directory only to reach names below it, so writing needs no more
/// permission on it than `std::fs` does: a directory that cannot be listed
/// still works. [`Dir::open_ambient_dir`] asks for less than that on Linux
/// (`O_PATH`) only.
#[cfg(target_os = "macos")]
fn open_unverified_parent(parent: &Path) -> std::io::Result<Dir> {
    use std::os::unix::fs::OpenOptionsExt as _;

    OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_SEARCH)
        .open(parent)
        .map(Dir::from_std_file)
}

/// Opens a directory only to reach names below it. Asking for no read access
/// and sharing everything keeps this handle out of sharing conflicts, which
/// [`Dir::open_ambient_dir`] runs into while another handle may delete the
/// directory.
#[cfg(windows)]
fn open_unverified_parent(parent: &Path) -> std::io::Result<Dir> {
    use std::os::windows::fs::OpenOptionsExt as _;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_TRAVERSE,
    };

    OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(parent)
        .map(Dir::from_std_file)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn open_unverified_parent(parent: &Path) -> std::io::Result<Dir> {
    Dir::open_ambient_dir(parent, cap_std::ambient_authority())
}

/// Replaces a file only while its current bytes still match an observed state.
///
/// The caller must hold every Mango path lock for `path`. The final identity
/// and byte check rejects changes observed after preparation, although no
/// portable filesystem primitive can exclude a separate writer after that
/// final check and before publication.
///
/// # Example
///
/// ```ignore
/// write_atomic_if_unchanged(&policy, path, before, after)?;
/// ```
pub(super) fn write_atomic_if_unchanged(
    policy: &CompiledPolicy,
    path: &Path,
    expected: &[u8],
    bytes: &[u8],
) -> Result<f64, RemoteError> {
    let parent = capability::verified_parent(policy, path, false)?;
    parent.with_parent(|dir, leaf| {
        if let Some(refusal) = symlink_leaf_error(dir, leaf, path) {
            return Err(refusal);
        }
        let expected = sha256_hex(expected);
        if version_holding(dir, leaf, &expected, || {})
            .map_err(io_error)?
            .is_none()
        {
            return Err(destination_changed_error(path));
        }
        let mode = inspect_destination_in(dir, leaf, path, || {})?;
        let temp = temporary_name()?;
        write_replacement_in(
            dir,
            leaf,
            path,
            &temp,
            Replacement {
                bytes: Payload::Bytes(bytes),
                mode,
                destination: Destination::Holding(&expected),
                reread: Reread::for_policy(policy),
            },
        )
    })
}

/// Creates parents and publishes only to a previously absent path, refusing any
/// other with `alreadyExists: true`.
///
/// The content goes through a temporary, so neither a reader nor a killed
/// process sees part of it under the final name. A file watcher therefore sees
/// a rename into the directory, as it does for a replacement.
pub(super) fn create_new(
    policy: &CompiledPolicy,
    path: &Path,
    bytes: &[u8],
) -> Result<f64, RemoteError> {
    create(policy, path, bytes, None)
}

/// [`create_new`] for a file that was deleted, with the permissions it had. The
/// content is not readable under other permissions in between.
pub(super) fn recreate(
    policy: &CompiledPolicy,
    path: &Path,
    bytes: &[u8],
    permissions: fs::Permissions,
) -> Result<f64, RemoteError> {
    create(policy, path, bytes, Some(permissions))
}

fn create(
    policy: &CompiledPolicy,
    path: &Path,
    bytes: &[u8],
    mode: Option<fs::Permissions>,
) -> Result<f64, RemoteError> {
    with_write_parent(policy, path, |dir, leaf| {
        // The publication decides; this only saves writing a temporary.
        if dir.symlink_metadata(leaf).is_ok() {
            return Err(create_error(already_exists()));
        }
        let replacement = Replacement {
            bytes: Payload::Bytes(bytes),
            mode,
            destination: Destination::Absent(&NATIVE_NO_REPLACE),
            // Nobody could save over the name before it was published, and a
            // save right after that is not a failed create, policy or not.
            reread: Reread::Nothing,
        };
        write_replacement_in(dir, leaf, path, &temporary_name()?, replacement)
    })
}

/// The error an exclusive open gives for a taken name. A refused rename words
/// it differently on Windows.
fn already_exists() -> std::io::Error {
    #[cfg(unix)]
    let code = nix::libc::EEXIST;
    #[cfg(windows)]
    let code = windows_sys::Win32::Foundation::ERROR_FILE_EXISTS.cast_signed();
    std::io::Error::from_raw_os_error(code)
}

fn create_error(error: std::io::Error) -> RemoteError {
    let already_exists = error.kind() == std::io::ErrorKind::AlreadyExists;
    io_error(error).with_detail("alreadyExists", already_exists)
}

fn temporary_name() -> Result<OsString, RemoteError> {
    let mut random = [0; 8];
    getrandom::fill(&mut random)
        .map_err(|error| RemoteError::new(codes::INTERNAL, error.to_string()))?;
    let suffix = hex(&random);
    Ok(OsString::from(format!(".mango-{suffix}.tmp")))
}

/// The calls that can give a file a new name without replacing what holds it. A
/// file system may support neither.
#[derive(Clone, Copy)]
struct NoReplacePublication {
    rename: fn(&Dir, &Path, &Dir, &Path, &File) -> std::io::Result<()>,
    link: fn(&Dir, &Path, &Dir, &Path) -> std::io::Result<()>,
    warn: fn(&str),
}

const NATIVE_NO_REPLACE: NoReplacePublication = NoReplacePublication {
    rename: atomic_rename_no_replace,
    link: capability::link_child,
    warn: |message| eprintln!("[runtime] {message}"),
};

enum Renamed {
    Finished,
    /// The file has the new name and still the old one.
    Linked,
}

/// A move linked the new name and could not remove the old one.
#[derive(Debug)]
struct OldNameStays;

impl std::fmt::Display for OldNameStays {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("the file has its new name, but the old one could not be removed")
    }
}

impl std::error::Error for OldNameStays {}

impl NoReplacePublication {
    /// Gives `file`, which is at `from`, the name `to`. A file system that has
    /// no rename that refuses a taken name gets a hard link, which refuses one.
    /// The error is `AlreadyExists` for a taken name.
    fn rename_or_link(
        &self,
        (from_dir, from): (&Dir, &Path),
        (to_dir, to): (&Dir, &Path),
        file: &File,
    ) -> std::io::Result<Renamed> {
        let Err(refusal) = (self.rename)(from_dir, from, to_dir, to, file) else {
            return Ok(Renamed::Finished);
        };
        if !matches!(
            refusal.kind(),
            std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported
        ) {
            return Err(refusal);
        }
        match (self.link)(from_dir, from, to_dir, to) {
            Ok(()) => Ok(Renamed::Linked),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(error),
            Err(_) => Err(refusal),
        }
    }

    /// Renames for a caller that has another way to publish: returns whether
    /// `file` has the name `to`, and an error only for a taken name.
    /// `from_stays` runs when a link was needed and the old name could not be
    /// removed.
    fn publish(
        &self,
        dir: &Dir,
        from: &Path,
        to: &Path,
        file: &File,
        from_stays: impl FnOnce(),
    ) -> std::io::Result<bool> {
        match self.rename_or_link((dir, from), (dir, to), file) {
            Ok(Renamed::Finished) => Ok(true),
            Ok(Renamed::Linked) => {
                if !remove_if_same_object(dir, from, file) {
                    from_stays();
                }
                Ok(true)
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(already_exists())
            }
            Err(_) => Ok(false),
        }
    }

    /// Moves `file` for a caller that needs the old name to go. If a link was
    /// needed and the old name stays, the file has both, and the error says so.
    fn rename(&self, from: (&Dir, &Path), to: (&Dir, &Path), file: &File) -> std::io::Result<()> {
        match self.rename_or_link(from, to, file)? {
            Renamed::Linked if !remove_if_same_object(from.0, from.1, file) => {
                Err(std::io::Error::other(OldNameStays))
            }
            _ => Ok(()),
        }
    }
}

/// Publishes the finished temporary at `leaf` if nothing is there, and returns
/// the modification time when the published file is not the temporary itself.
///
/// A file system without a no-replace rename (NFS, or a Windows drive in WSL)
/// gets a hard link, and one without links either (such a drive with exFAT) an
/// exclusive create that writes the content again under the final name. Every step refuses a
/// taken name itself, so moving on after any other failure cannot overwrite a
/// file.
fn publish_absent(
    dir: &Dir,
    leaf: &Path,
    path: &Path,
    (temp, file): (&Path, &File),
    bytes: &mut Payload<'_>,
    publication: &NoReplacePublication,
) -> Result<Option<f64>, RemoteError> {
    // The file is published by then, so a temporary that stays is no failure.
    let temporary_stays = || {
        (publication.warn)(&format!(
            "created \"{}\", but could not remove its temporary \"{}\"",
            path.display(),
            path.with_file_name(temp).display()
        ));
    };
    if publication
        .publish(dir, temp, leaf, file, temporary_stays)
        .map_err(create_error)?
    {
        return Ok(None);
    }
    let created = write_exclusive_in(dir, leaf, path, create_error, |created| {
        bytes.rewind()?;
        bytes.write_to(created)
    })?;
    if !remove_if_same_object(dir, temp, file) {
        temporary_stays();
    }
    Ok(Some(created))
}

/// After a failed `write_content` the partial file is removed, so a retry does
/// not find the name taken. A name seen to hold another file by then stays;
/// [`remove_if_same_object`] says what that check cannot see.
fn write_exclusive_in(
    dir: &Dir,
    leaf: &Path,
    path: &Path,
    to_error: fn(std::io::Error) -> RemoteError,
    write_content: impl FnOnce(&mut File) -> std::io::Result<()>,
) -> Result<f64, RemoteError> {
    let mut file = dir
        .open_with(leaf, CapOpenOptions::new().write(true).create_new(true))
        .map_err(to_error)?
        .into_std();
    match write_content(&mut file).and_then(|()| file.metadata()) {
        Ok(metadata) => Ok(mtime(&metadata)),
        Err(cause) if remove_if_same_object(dir, leaf, &file) => Err(to_error(cause)),
        Err(cause) => Err(exclusive_create_uncertain_error(path, cause)),
    }
}

#[cfg(all(test, unix))]
fn inspect_destination_bound_after_metadata(
    parent: &VerifiedParent,
    path: &Path,
    after_metadata: impl FnOnce(),
) -> Result<Option<fs::Permissions>, RemoteError> {
    parent.with_parent(|dir, leaf| inspect_destination_in(dir, leaf, path, after_metadata))
}

/// Refuses a file that a replacement would refuse as not writable, so a caller
/// with several files finds out before it changes the first one.
pub(super) fn assert_writable(policy: &CompiledPolicy, path: &Path) -> Result<(), RemoteError> {
    capability::verified_parent(policy, path, false)?
        .with_parent(|dir, leaf| inspect_destination_in(dir, leaf, path, || {}).map(drop))
}

fn mode_allows_writing(permissions: &fs::Permissions) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        permissions.mode() & 0o222 != 0
    }
    #[cfg(not(unix))]
    {
        !permissions.readonly()
    }
}

fn inspect_destination_in(
    dir: &cap_std::fs::Dir,
    leaf: &Path,
    path: &Path,
    after_metadata: impl FnOnce(),
) -> Result<Option<fs::Permissions>, RemoteError> {
    let metadata = match dir.symlink_metadata(leaf) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
        Ok(metadata) => metadata,
    };
    if metadata.is_symlink() {
        return Err(symlink_write_error(dir, leaf, path));
    }
    if !metadata.is_file() {
        return Err(path_error(format!(
            "Cannot write \"{}\": the path exists and is not a regular file.",
            path.display()
        )));
    }
    after_metadata();
    let file = open_write_probe(dir, leaf, path)?.into_std();
    let metadata = file.metadata().map_err(io_error)?;
    if !metadata.is_file() {
        return Err(path_error(format!(
            "Cannot write \"{}\": it is not a regular file.",
            path.display()
        )));
    }
    if !mode_allows_writing(&metadata.permissions()) {
        return Err(not_writable_error(path));
    }
    // `std` permissions carry every Windows attribute (hidden, system, not
    // indexed), where the cap-std type keeps only read-only.
    Ok(Some(metadata.permissions()))
}

/// Refuses a write whose leaf is a symbolic link, wherever it points, as the
/// TypeScript runtime did; `None` lets any other leaf continue.
///
/// # Example
///
/// ```ignore
/// if let Some(refusal) = symlink_leaf_error(dir, leaf, path) { return Err(refusal); }
/// ```
fn symlink_leaf_error(dir: &cap_std::fs::Dir, leaf: &Path, path: &Path) -> Option<RemoteError> {
    let metadata = dir.symlink_metadata(leaf).ok()?;
    metadata
        .is_symlink()
        .then(|| symlink_write_error(dir, leaf, path))
}

/// Words a symlink refusal with the link's own target text, when readable.
fn symlink_write_error(dir: &cap_std::fs::Dir, leaf: &Path, path: &Path) -> RemoteError {
    let target = dir
        .read_link_contents(leaf)
        .ok()
        .map_or_else(String::new, |target| {
            format!(" to \"{}\"", target.display())
        });
    path_error(format!(
        "Cannot write \"{}\": it is a symbolic link{target}. Write to the link target instead.",
        path.display()
    ))
}

fn not_writable_error(path: &Path) -> RemoteError {
    path_error(format!(
        "Cannot write \"{}\": the file is not writable.",
        path.display()
    ))
}

/// Whether a write open was refused only because the file is in use. The host
/// checks permission first, so this file may be written; and a replacement
/// renames over the name, which does not need the file to be free.
#[cfg(not(windows))]
fn is_in_use(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::ExecutableFileBusy
}

/// See the Unix version. Windows refuses when another handle does not share
/// writing; if that handle does not share deletion either, the rename fails.
#[cfg(windows)]
fn is_in_use(error: &std::io::Error) -> bool {
    use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;

    error.raw_os_error() == Some(ERROR_SHARING_VIOLATION.cast_signed())
}

/// No-follow options for a handle that serves only to read metadata.
#[cfg(not(windows))]
fn metadata_nofollow_options() -> CapOpenOptions {
    read_nofollow_options()
}

/// See the Unix version. Asking only for attributes never conflicts with how
/// another process shares the file.
#[cfg(windows)]
fn metadata_nofollow_options() -> CapOpenOptions {
    use cap_std::fs::OpenOptionsExt as _;
    use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;

    let mut options = read_nofollow_options();
    options.access_mode(FILE_READ_ATTRIBUTES);
    options
}

/// Opens the current file for writing to learn whether that is allowed. The
/// caller only reads metadata from the handle, so the answer and the preserved
/// mode come from one object even if the name is swapped.
fn open_write_probe(
    dir: &cap_std::fs::Dir,
    leaf: &Path,
    path: &Path,
) -> Result<cap_std::fs::File, RemoteError> {
    let mut options = CapOpenOptions::new();
    options.write(true);
    options.follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;
        // The probe must neither follow a leaf substituted with a symlink nor
        // wait for a substituted FIFO before its type is checked.
        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    dir.open_with(leaf, &options)
        .or_else(|error| {
            if is_in_use(&error) {
                return dir.open_with(leaf, &metadata_nofollow_options());
            }
            Err(error)
        })
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::TooManyLinks {
                return path_error(format!(
                    "Cannot write \"{}\": it is a symbolic link. Write to the link target instead.",
                    path.display()
                ));
            }
            // A write open refused for permission is the read-only file the
            // TypeScript runtime's access(W_OK) probe reported.
            if error.kind() == std::io::ErrorKind::PermissionDenied {
                return not_writable_error(path);
            }
            path_error(format!(
                "Cannot write \"{}\": the path changed while its writable handle was being verified. Cause: {error}",
                path.display()
            ))
        })
}

fn write_replacement_in(
    dir: &cap_std::fs::Dir,
    leaf: &Path,
    path: &Path,
    temp: &OsString,
    replacement: Replacement<'_>,
) -> Result<f64, RemoteError> {
    write_replacement_in_with_hook(dir, leaf, path, temp, replacement, |_, _| {})
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReplacementHookPhase {
    BeforeWrite,
    Prepared,
    BeforePublish,
    DestinationHashed,
    Published,
}

struct Replacement<'a> {
    bytes: Payload<'a>,
    mode: Option<fs::Permissions>,
    destination: Destination<'a>,
    reread: Reread,
}

/// What has to hold the final name for a replacement to be published.
#[derive(Clone, Copy)]
enum Destination<'a> {
    /// A regular file with this SHA-256.
    Holding(&'a str),
    Absent(&'a NoReplacePublication),
}

/// Whether a replacement reads its file back around the publication.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reread {
    /// Hashes the temporary before the rename and the destination after it, so
    /// a policy never reports content that somebody else put there.
    Content,
    /// Checks only that the temporary name still holds the written file. The
    /// content was hashed on its way in, reading it back twice triples the time
    /// of a large restore, and a formatter that saves the file right after the
    /// rename must not turn a finished write into an error.
    Nothing,
}

impl Reread {
    fn for_policy(policy: &CompiledPolicy) -> Self {
        if policy.is_unrestricted() {
            Self::Nothing
        } else {
            Self::Content
        }
    }
}

fn write_replacement_in_with_hook(
    dir: &cap_std::fs::Dir,
    leaf: &Path,
    path: &Path,
    temp: &OsString,
    replacement: Replacement<'_>,
    mut hook: impl FnMut(ReplacementHookPhase, &Path),
) -> Result<f64, RemoteError> {
    let Replacement {
        mut bytes,
        mode,
        destination,
        reread,
    } = replacement;
    let mut options = CapOpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    if matches!(destination, Destination::Absent(_)) {
        use cap_std::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_WRITE};

        // The no-replace rename works on this handle.
        options.access_mode(FILE_GENERIC_WRITE | DELETE);
    }
    #[cfg(unix)]
    if mode.is_some() {
        use cap_std::fs::OpenOptionsExt as _;

        options.mode(0o600);
    }
    let mut file = dir.open_with(temp, &options).map_err(io_error)?.into_std();
    let temp_path = Path::new(temp);
    let identity = file_identity(&file).map_err(io_error)?;
    // Nothing is published yet, so a temporary name that still holds the file
    // this call created can go. Otherwise it is another writer's and stays.
    let discard = |refusal: RemoteError| {
        if remove_if_named(dir, temp_path, identity) {
            refusal
        } else {
            temporary_write_uncertain_error(path, temp_path, &refusal.message)
        }
    };
    let mtime = (|| {
        hook(ReplacementHookPhase::BeforeWrite, temp_path);
        bytes.write_to(&mut file)?;
        if let Some(mode) = mode {
            file.set_permissions(mode)?;
        }
        Ok(mtime(&file.metadata()?))
    })()
    .map_err(|cause: std::io::Error| discard(io_error(cause)))?;
    let expected_hash = (reread == Reread::Content).then(|| bytes.sha256());
    hook(ReplacementHookPhase::Prepared, temp_path);
    let unchanged = match &expected_hash {
        Some(hash) => temporary_matches(dir, temp_path, identity, hash),
        None => names_same_object(dir, temp_path, identity),
    };
    if !unchanged {
        return Err(temporary_write_uncertain_error(
            path,
            temp_path,
            std::io::Error::from(std::io::ErrorKind::AlreadyExists),
        ));
    }
    hook(ReplacementHookPhase::BeforePublish, temp_path);
    if let Destination::Holding(sha256) = destination {
        let hashed = || hook(ReplacementHookPhase::DestinationHashed, leaf);
        if !matches!(version_holding(dir, leaf, sha256, hashed), Ok(Some(_))) {
            return Err(discard(destination_changed_error(path)));
        }
    }
    let copied = match destination {
        Destination::Absent(publication) => {
            let temporary = (temp_path, &file);
            publish_absent(dir, leaf, path, temporary, &mut bytes, publication).map_err(discard)?
        }
        Destination::Holding(_) => {
            // On a Windows drive in WSL nobody can open the new name while a
            // handle from before the rename is open.
            drop(file);
            capability::rename_child(dir, temp_path, leaf)
                .map_err(|cause| discard(io_error(cause)))?;
            None
        }
    };
    hook(ReplacementHookPhase::Published, leaf);
    if expected_hash.is_some_and(|hash| !holds_content(dir, leaf, &hash)) {
        return Err(published_write_uncertain_error(
            path,
            std::io::Error::from(std::io::ErrorKind::AlreadyExists),
        ));
    }
    Ok(copied.unwrap_or(mtime))
}

/// The version of the regular file at `name` if it has this content.
///
/// Hashing a large file takes seconds, so a save that lands meanwhile, in the
/// file or over its name, counts as other content even where the hash missed
/// it. `after_hash` lets a test save at that point.
fn version_holding(
    dir: &Dir,
    name: &Path,
    sha256: &str,
    after_hash: impl FnOnce(),
) -> std::io::Result<Option<FileVersion>> {
    let mut file = dir.open_with(name, &read_nofollow_options())?.into_std();
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let version = file_version(&file)?;
    if hash_open_file(&mut file).ok().as_deref() != Some(sha256) {
        return Ok(None);
    }
    after_hash();
    Ok((named_version(dir, name)? == version).then_some(version))
}

/// Whether `name` has this content, whichever file that is.
///
/// The identity of a file is no proof across a rename: exFAT numbers a file by
/// the place of its name in the directory, and a rename can move that.
fn holds_content(dir: &Dir, name: &Path, sha256: &str) -> bool {
    matches!(version_holding(dir, name, sha256, || {}), Ok(Some(_)))
}

fn named_version(dir: &Dir, name: &Path) -> std::io::Result<FileVersion> {
    file_version(&dir.open_with(name, &read_nofollow_options())?.into_std())
}

fn file_version(file: &File) -> std::io::Result<FileVersion> {
    let metadata = file.metadata()?;
    Ok(FileVersion {
        identity: object_identity(file, &metadata)?,
        len: metadata.len(),
        modified: metadata.modified()?,
    })
}

fn destination_changed_error(path: &Path) -> RemoteError {
    path_error(format!(
        "Cannot write \"{}\": the file changed after revalidation. Re-read it and retry the write.",
        path.display()
    ))
    .with_detail("kind", "file_changed")
}

/// Removes `name` only when it still names the file behind `owned`, the
/// handle this call created it with. Returns whether the name is gone.
///
/// No portable call removes a name on the condition that it holds a given
/// file, so a writer that takes the name over between the check and the removal
/// still loses its file.
fn remove_if_same_object(dir: &Dir, name: &Path, owned: &File) -> bool {
    file_identity(owned).is_ok_and(|identity| remove_if_named(dir, name, identity))
}

/// [`remove_if_same_object`] for a file whose handle is closed.
fn remove_if_named(dir: &Dir, name: &Path, identity: ObjectIdentity) -> bool {
    names_same_object(dir, name, identity) && capability::remove_child(dir, name).is_ok()
}

fn file_identity(file: &File) -> std::io::Result<ObjectIdentity> {
    object_identity(file, &file.metadata()?)
}

/// Whether `name` holds the file `identity` stands for. The handle opened to
/// find out is closed again, because a name that is still open cannot be
/// removed on every platform.
fn names_same_object(dir: &Dir, name: &Path, identity: ObjectIdentity) -> bool {
    dir.open_with(name, &read_nofollow_options())
        .and_then(|file| file_identity(&file.into_std()))
        .is_ok_and(|named| named == identity)
}

fn temporary_matches(
    dir: &cap_std::fs::Dir,
    temp: &Path,
    expected_identity: ObjectIdentity,
    expected_hash: &str,
) -> bool {
    matches!(
        named_file_match_state_in(dir, temp, expected_identity, expected_hash),
        Ok(NamedFileMatch::Matches)
    )
}

/// Read-only, no-follow options for inspecting a name the caller may not own.
/// Nonblocking open keeps a substituted FIFO from wedging the worker before
/// its type is checked.
fn read_nofollow_options() -> CapOpenOptions {
    let mut options = CapOpenOptions::new();
    options.read(true);
    options.follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;

        options.custom_flags(nix::libc::O_NONBLOCK);
    }
    options
}

fn exclusive_create_uncertain_error(path: &Path, cause: std::io::Error) -> RemoteError {
    path_error(format!(
        "Could not finish creating \"{}\". The new path was left in place because cleanup cannot prove it still owns the name. Inspect it before retrying. Cause: {cause}",
        path.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn temporary_write_uncertain_error(
    path: &Path,
    temp: &Path,
    cause: impl std::fmt::Display,
) -> RemoteError {
    path_error(format!(
        "Could not safely publish replacement for \"{}\". Temporary \"{}\" was left in place because ownership could not be proved. Inspect both paths before retrying. Cause: {cause}",
        path.display(),
        temp.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn published_write_uncertain_error(path: &Path, cause: std::io::Error) -> RemoteError {
    path_error(format!(
        "Replacement for \"{}\" was published, but the destination no longer identifies the file that was written. Inspect it before retrying. Cause: {cause}",
        path.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

/// Moves `from` to `to` without replacing an existing destination and returns
/// the SHA-256 of the published destination.
///
/// The hash is the one the move itself verified: the destination is checked to
/// be the moved object (same identity after a rename, or the verified copy
/// across devices) holding exactly the bytes captured from the source before
/// the move, so callers need not read the destination again.
///
/// # Example
///
/// ```ignore
/// let committed_hash = move_no_overwrite(&policy, &from, &to)?;
/// ```
pub(super) fn move_no_overwrite(
    policy: &CompiledPolicy,
    from: &Path,
    to: &Path,
) -> Result<String, RemoteError> {
    move_no_overwrite_bound_with_hooks(policy, from, to, None, &NATIVE_NO_REPLACE, || {}, || {})
}

/// [`move_no_overwrite`], refused when `from` does not have
/// this content. The
/// move hashes its source anyway, so the check reads nothing more.
pub(super) fn move_current(
    policy: &CompiledPolicy,
    from: &Path,
    to: &Path,
    sha256: &str,
) -> Result<String, RemoteError> {
    move_no_overwrite_bound_with_hooks(
        policy,
        from,
        to,
        Some(sha256),
        &NATIVE_NO_REPLACE,
        || {},
        || {},
    )
}

fn move_no_overwrite_bound_with_hooks(
    policy: &CompiledPolicy,
    from: &Path,
    to: &Path,
    expected: Option<&str>,
    publication: &NoReplacePublication,
    before_commit: impl FnOnce(),
    after_commit: impl FnOnce(),
) -> Result<String, RemoteError> {
    let from_parent = capability::verified_parent(policy, from, false)?;
    let to_parent = capability::verified_parent(policy, to, true)?;
    let mut source = inspect_move_source(policy, &from_parent, from)?;
    if expected.is_some_and(|sha256| sha256 != source.hash) {
        return Err(destination_changed_error(from));
    }
    before_commit();
    match rename_no_replace(&from_parent, &to_parent, &source.file, publication) {
        Ok(()) => {
            after_commit();
            // The renamed object is the retained source itself, so verifying the
            // destination's identity and bytes against the pre-move capture is
            // the whole check; hashing the retained descriptor again would read
            // the same inode a second time.
            match verify_moved_destination(&to_parent, &source.hash, source.identity) {
                MoveVerification::Matches => Ok(source.hash),
                MoveVerification::OwnedMismatch => Err(rollback_verified_move(
                    &from_parent,
                    &to_parent,
                    &source.file,
                    from,
                    to,
                )),
                MoveVerification::Uncertain => Err(move_partial_error(from, to)),
            }
        }
        Err(capability::ParentOperationError::Io(error))
            if error.kind() == std::io::ErrorKind::CrossesDevices =>
        {
            let mut hooks = NoopMoveCopyHooks;
            copy_move_no_overwrite(&from_parent, &to_parent, &mut source, from, to, &mut hooks)
                .map(|()| source.hash)
        }
        Err(capability::ParentOperationError::Io(error))
            if error.kind() == std::io::ErrorKind::AlreadyExists =>
        {
            Err(destination_exists_error(to))
        }
        Err(capability::ParentOperationError::Io(error)) => {
            let both_names = error
                .get_ref()
                .is_some_and(|cause| cause.is::<OldNameStays>());
            Err(if both_names {
                move_both_names_error(from, to)
            } else {
                move_atomic_error(from, to, error)
            })
        }
        Err(capability::ParentOperationError::Access(error)) => Err(error),
    }
}

struct MoveSource {
    file: File,
    identity: ObjectIdentity,
    hash: String,
    mode: fs::Permissions,
}

fn inspect_move_source(
    policy: &CompiledPolicy,
    parent: &VerifiedParent,
    path: &Path,
) -> Result<MoveSource, RemoteError> {
    let mut file = open_move_source(policy, parent, path)?;
    let metadata = file.metadata().map_err(io_error)?;
    if !metadata.is_file() {
        return Err(path_error(format!(
            "Cannot move \"{}\": it is not a regular file. Directories and symbolic links are not supported.",
            path.display()
        )));
    }
    let identity = object_identity(&file, &metadata).map_err(io_error)?;
    let hash = hash_open_file(&mut file)?;
    file.rewind().map_err(io_error)?;
    Ok(MoveSource {
        file,
        identity,
        hash,
        mode: metadata.permissions(),
    })
}

struct PreparedMoveCopy {
    file: File,
    temporary: OsString,
    identity: ObjectIdentity,
}

struct MovePaths<'a> {
    from: &'a Path,
    to: &'a Path,
}

struct PreparedCopyMove<'a> {
    from_parent: &'a VerifiedParent,
    to_parent: &'a VerifiedParent,
    source: &'a mut MoveSource,
    prepared: &'a PreparedMoveCopy,
    paths: MovePaths<'a>,
}

enum NamedFileState {
    Absent,
    Present,
    Uncertain,
}

enum NamedFileMatch {
    Matches,
    DoesNotMatch,
    Uncertain,
}

enum SourceRestoreOutcome {
    Restored,
    NotCommitted,
    CommittedUncertain,
}

trait MoveCopyHooks {
    fn destination_temporary_name(&mut self) -> Result<OsString, RemoteError> {
        temporary_name()
    }

    fn source_temporary_name(&mut self) -> Result<OsString, RemoteError> {
        temporary_name()
    }

    fn before_copy(&mut self, _: &Path) -> std::io::Result<()> {
        Ok(())
    }

    fn after_copy(&mut self, _: &Path) {}

    fn before_publish(&mut self, _: &Path) {}

    fn after_publish(&mut self, _: &Path) {}

    fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
        Ok(())
    }

    fn after_source_stage(&mut self, _: &Path) {}

    fn after_source_restore(&mut self, _: &Path) {}

    fn before_temporary_cleanup(&mut self, _: &Path) -> std::io::Result<()> {
        Ok(())
    }
}

struct NoopMoveCopyHooks;

impl MoveCopyHooks for NoopMoveCopyHooks {}

/// Copies a retained source across devices, publishes it without replacing a
/// destination, and removes the original only after staging and revalidating it.
///
/// The source staging name is intentionally retained when ownership cannot be
/// proved. On a filesystem without descriptor-relative unlink, that preserves a
/// concurrently replaced name instead of deleting it during cleanup.
fn copy_move_no_overwrite(
    from_parent: &VerifiedParent,
    to_parent: &VerifiedParent,
    source: &mut MoveSource,
    from: &Path,
    to: &Path,
    hooks: &mut impl MoveCopyHooks,
) -> Result<(), RemoteError> {
    if !retained_source_matches(source)
        || !named_file_matches(from_parent, source.identity, &source.hash)
    {
        return Err(copy_source_changed_error(from, to));
    }

    let prepared = copy_source_to_temporary(to_parent, source, from, to, hooks)?;
    let mut copied = PreparedCopyMove {
        from_parent,
        to_parent,
        source,
        prepared: &prepared,
        paths: MovePaths { from, to },
    };
    let temporary_path = copied.paths.to.with_file_name(&copied.prepared.temporary);
    let unavailable = match named_file_state(copied.to_parent) {
        NamedFileState::Absent => None,
        NamedFileState::Present => Some(destination_exists_error(to)),
        NamedFileState::Uncertain => Some(destination_availability_uncertain_error(from, to)),
    };
    if let Some(error) = unavailable {
        remove_owned_move_temporary(
            copied.to_parent,
            &copied.prepared.temporary,
            copied.prepared.identity,
            &copied.source.hash,
            &temporary_path,
            &copied.paths,
            hooks,
        )?;
        return Err(error);
    }
    if let Err(cause) = hooks.before_source_stage(from) {
        return Err(abort_unpublished_copy_before_source_stage(
            &mut copied,
            cause,
            hooks,
        ));
    }
    if !retained_source_matches(copied.source)
        || !named_file_matches(
            copied.from_parent,
            copied.source.identity,
            &copied.source.hash,
        )
    {
        return Err(retain_copied_temporary_after_source_stage_failure(
            from,
            to,
            &temporary_path,
            "the source no longer identifies the captured bytes",
            std::io::Error::from(std::io::ErrorKind::AlreadyExists),
        ));
    }
    let tombstone = match hooks.source_temporary_name() {
        Ok(tombstone) => tombstone,
        Err(cause) => {
            return Err(abort_unpublished_copy_before_source_stage(
                &mut copied,
                cause,
                hooks,
            ));
        }
    };
    let tombstone_path = from.with_file_name(&tombstone);
    if let Err(cause) = copied.from_parent.with_parent(|dir, leaf| {
        NATIVE_NO_REPLACE
            .rename(
                (dir, leaf),
                (dir, Path::new(&tombstone)),
                &copied.source.file,
            )
            .map_err(io_error)
    }) {
        return Err(abort_unpublished_copy_before_source_stage(
            &mut copied,
            cause,
            hooks,
        ));
    }
    hooks.after_source_stage(&tombstone_path);
    if !named_file_matches_at(
        copied.from_parent,
        &tombstone,
        copied.source.identity,
        &copied.source.hash,
    ) {
        return Err(staged_source_and_copy_uncertain_error(
            from,
            to,
            &tombstone_path,
            &temporary_path,
        ));
    }

    hooks.before_publish(&temporary_path);
    if !matches!(named_file_state(copied.from_parent), NamedFileState::Absent)
        || !named_file_matches_at(
            copied.to_parent,
            &copied.prepared.temporary,
            copied.prepared.identity,
            &copied.source.hash,
        )
    {
        return Err(recover_staged_source_after_copy_failure(
            &mut copied,
            &tombstone,
            CopiedMoveState::Temporary,
            std::io::Error::from(std::io::ErrorKind::AlreadyExists),
            false,
            hooks,
        ));
    }
    if let Err(cause) = publish_temporary_no_replace(copied.to_parent, copied.prepared) {
        // The no-replace rename refusing an existing name is the destination
        // that appeared after the pre-stage absence check.
        let destination_appeared = cause.kind() == std::io::ErrorKind::AlreadyExists;
        return Err(recover_staged_source_after_copy_failure(
            &mut copied,
            &tombstone,
            CopiedMoveState::Temporary,
            cause,
            destination_appeared,
            hooks,
        ));
    }
    hooks.after_publish(to);
    let destination_match = named_file_match_state(
        copied.to_parent,
        copied.prepared.identity,
        &copied.source.hash,
    );
    match (destination_match, named_file_state(copied.from_parent)) {
        (NamedFileMatch::Matches, NamedFileState::Absent) => {}
        (NamedFileMatch::Matches, source_state) => {
            return Err(published_destination_source_state_error(
                from,
                to,
                &tombstone_path,
                source_state,
            ));
        }
        (NamedFileMatch::DoesNotMatch, _) => {
            return Err(recover_staged_source_after_copy_failure(
                &mut copied,
                &tombstone,
                CopiedMoveState::Published,
                std::io::Error::from(std::io::ErrorKind::AlreadyExists),
                false,
                hooks,
            ));
        }
        (NamedFileMatch::Uncertain, _) => {
            return Err(published_destination_verification_uncertain_error(
                from,
                to,
                &tombstone_path,
            ));
        }
    }
    remove_owned_move_temporary(
        copied.from_parent,
        &tombstone,
        copied.source.identity,
        &copied.source.hash,
        &tombstone_path,
        &copied.paths,
        hooks,
    )
}

fn retained_source_matches(source: &mut MoveSource) -> bool {
    let Ok(metadata) = source.file.metadata() else {
        return false;
    };
    if !metadata.is_file()
        || !object_identity(&source.file, &metadata)
            .is_ok_and(|identity| identity == source.identity)
        || source.file.rewind().is_err()
    {
        return false;
    }
    let matches = hash_open_file(&mut source.file).is_ok_and(|hash| hash == source.hash);
    source.file.rewind().is_ok() && matches
}

fn copy_source_to_temporary(
    to_parent: &VerifiedParent,
    source: &mut MoveSource,
    from: &Path,
    to: &Path,
    hooks: &mut impl MoveCopyHooks,
) -> Result<PreparedMoveCopy, RemoteError> {
    to_parent.with_parent(|dir, _| {
        let temporary = hooks.destination_temporary_name()?;
        let temporary_path = to.with_file_name(&temporary);
        let mut file = open_move_temporary(dir, &temporary)
            .map_err(|cause| copy_temporary_create_error(from, to, &temporary_path, cause))?;
        hooks
            .before_copy(&temporary_path)
            .map_err(|cause| copy_temporary_uncertain_error(from, to, &temporary_path, cause))?;
        source
            .file
            .rewind()
            .and_then(|()| std::io::copy(&mut source.file, &mut file))
            .map_err(|cause| copy_temporary_uncertain_error(from, to, &temporary_path, cause))?;
        file.set_permissions(source.mode.clone())
            .map_err(|cause| copy_temporary_uncertain_error(from, to, &temporary_path, cause))?;
        let metadata = file
            .metadata()
            .map_err(|cause| copy_temporary_uncertain_error(from, to, &temporary_path, cause))?;
        let identity = object_identity(&file, &metadata)
            .map_err(|cause| copy_temporary_uncertain_error(from, to, &temporary_path, cause))?;
        if !temporary_matches(dir, Path::new(&temporary), identity, &source.hash) {
            return Err(copy_temporary_uncertain_error(
                from,
                to,
                &temporary_path,
                std::io::Error::from(std::io::ErrorKind::AlreadyExists),
            ));
        }
        hooks.after_copy(&temporary_path);
        if !temporary_matches(dir, Path::new(&temporary), identity, &source.hash) {
            return Err(copy_temporary_uncertain_error(
                from,
                to,
                &temporary_path,
                std::io::Error::from(std::io::ErrorKind::AlreadyExists),
            ));
        }
        Ok(PreparedMoveCopy {
            file,
            temporary,
            identity,
        })
    })
}

fn open_move_temporary(dir: &cap_std::fs::Dir, temporary: &OsString) -> std::io::Result<File> {
    let mut options = CapOpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt as _;

        // The copied bytes must never be exposed through the temporary name
        // before the source mode is applied after the stream completes.
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use cap_std::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        };

        options.access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE);
    }
    dir.open_with(temporary, &options)
        .map(|file| file.into_std())
}

fn publish_temporary_no_replace(
    parent: &VerifiedParent,
    prepared: &PreparedMoveCopy,
) -> std::io::Result<()> {
    parent
        .with_parent(|dir, leaf| {
            let temporary = (dir, Path::new(&prepared.temporary));
            Ok(NATIVE_NO_REPLACE.rename(temporary, (dir, leaf), &prepared.file))
        })
        .map_err(|error| std::io::Error::other(error.message))?
}

fn named_file_matches(parent: &VerifiedParent, identity: ObjectIdentity, hash: &str) -> bool {
    parent
        .with_parent(|dir, leaf| Ok(temporary_matches(dir, leaf, identity, hash)))
        .unwrap_or(false)
}

fn named_file_match_state(
    parent: &VerifiedParent,
    identity: ObjectIdentity,
    hash: &str,
) -> NamedFileMatch {
    parent
        .with_parent(|dir, leaf| named_file_match_state_in(dir, leaf, identity, hash))
        .unwrap_or(NamedFileMatch::Uncertain)
}

fn named_file_match_state_in(
    dir: &cap_std::fs::Dir,
    leaf: &Path,
    expected_identity: ObjectIdentity,
    expected_hash: &str,
) -> Result<NamedFileMatch, RemoteError> {
    let options = read_nofollow_options();
    let file = match dir.open_with(leaf, &options) {
        Ok(file) => file.into_std(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(NamedFileMatch::DoesNotMatch);
        }
        Err(_) => return Ok(NamedFileMatch::Uncertain),
    };
    let metadata = match file.metadata() {
        Ok(metadata) => metadata,
        Err(_) => return Ok(NamedFileMatch::Uncertain),
    };
    if !metadata.is_file() {
        return Ok(NamedFileMatch::DoesNotMatch);
    }
    let current_identity = match object_identity(&file, &metadata) {
        Ok(identity) => identity,
        Err(_) => return Ok(NamedFileMatch::Uncertain),
    };
    if current_identity != expected_identity {
        return Ok(NamedFileMatch::DoesNotMatch);
    }
    let mut file = file;
    match hash_open_file(&mut file) {
        Ok(hash) if hash == expected_hash => Ok(NamedFileMatch::Matches),
        Ok(_) => Ok(NamedFileMatch::DoesNotMatch),
        Err(_) => Ok(NamedFileMatch::Uncertain),
    }
}

fn named_file_state(parent: &VerifiedParent) -> NamedFileState {
    parent
        .with_parent(|dir, leaf| match dir.symlink_metadata(leaf) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                Ok(NamedFileState::Absent)
            }
            Ok(_) => Ok(NamedFileState::Present),
            Err(_) => Ok(NamedFileState::Uncertain),
        })
        .unwrap_or(NamedFileState::Uncertain)
}

fn named_file_matches_at(
    parent: &VerifiedParent,
    leaf: &OsString,
    identity: ObjectIdentity,
    hash: &str,
) -> bool {
    parent
        .with_parent(|dir, _| Ok(temporary_matches(dir, Path::new(leaf), identity, hash)))
        .unwrap_or(false)
}

fn remove_owned_move_temporary(
    parent: &VerifiedParent,
    temporary: &OsString,
    identity: ObjectIdentity,
    hash: &str,
    temporary_path: &Path,
    paths: &MovePaths<'_>,
    hooks: &mut impl MoveCopyHooks,
) -> Result<(), RemoteError> {
    hooks
        .before_temporary_cleanup(temporary_path)
        .map_err(|cause| {
            copy_temporary_uncertain_error(paths.from, paths.to, temporary_path, cause)
        })?;
    parent.with_parent(|dir, _| {
        if !temporary_matches(dir, Path::new(temporary), identity, hash) {
            return Err(copy_temporary_uncertain_error(
                paths.from,
                paths.to,
                temporary_path,
                std::io::Error::from(std::io::ErrorKind::AlreadyExists),
            ));
        }
        dir.remove_file(temporary).map_err(|cause| {
            copy_temporary_uncertain_error(paths.from, paths.to, temporary_path, cause)
        })
    })
}

fn abort_unpublished_copy_before_source_stage(
    copied: &mut PreparedCopyMove<'_>,
    cause: impl std::fmt::Display,
    hooks: &mut impl MoveCopyHooks,
) -> RemoteError {
    let temporary_path = copied.paths.to.with_file_name(&copied.prepared.temporary);
    if !retained_source_matches(copied.source)
        || !named_file_matches(
            copied.from_parent,
            copied.source.identity,
            &copied.source.hash,
        )
    {
        return retain_copied_temporary_after_source_stage_failure(
            copied.paths.from,
            copied.paths.to,
            &temporary_path,
            "the source no longer identifies the captured bytes",
            cause,
        );
    }

    if let Err(cleanup) = remove_owned_move_temporary(
        copied.to_parent,
        &copied.prepared.temporary,
        copied.prepared.identity,
        &copied.source.hash,
        &temporary_path,
        &copied.paths,
        hooks,
    ) {
        return retain_copied_temporary_after_source_stage_failure(
            copied.paths.from,
            copied.paths.to,
            &temporary_path,
            "the verified temporary copy could not be removed",
            format!("{cause}; cleanup: {}", cleanup.message),
        );
    }

    path_error(format!(
        "Copied move from \"{}\" to \"{}\" could not stage the source before publishing a destination. The source was retained and the verified temporary copy was removed. Cause: {cause}",
        copied.paths.from.display(),
        copied.paths.to.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn retain_copied_temporary_after_source_stage_failure(
    from: &Path,
    to: &Path,
    temporary: &Path,
    reason: &str,
    cause: impl std::fmt::Display,
) -> RemoteError {
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" could not stage the source before publishing a destination. Temporary \"{}\" was retained because {reason}. Inspect it before retrying. Cause: {cause}",
        from.display(),
        to.display(),
        temporary.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

enum CopiedMoveState {
    Temporary,
    Published,
}

/// Restores the staged source after a copied move failed, and reports what is
/// left. `destination_appeared` marks a publish refused because the
/// destination now exists: once the source is restored and the temporary
/// removed, nothing of this move remains, so that case answers the same
/// already-exists error the pre-stage check gives instead of asking the
/// caller to inspect paths that are back as they were.
fn recover_staged_source_after_copy_failure(
    copied: &mut PreparedCopyMove<'_>,
    tombstone: &OsString,
    state: CopiedMoveState,
    cause: impl std::fmt::Display,
    destination_appeared: bool,
    hooks: &mut impl MoveCopyHooks,
) -> RemoteError {
    let tombstone_path = copied.paths.from.with_file_name(tombstone);
    let temporary_path = copied.paths.to.with_file_name(&copied.prepared.temporary);
    match restore_staged_source_no_replace(
        copied.from_parent,
        copied.source,
        tombstone,
        copied.paths.from,
        hooks,
    ) {
        SourceRestoreOutcome::Restored => {}
        SourceRestoreOutcome::NotCommitted => {
            return staged_source_and_copy_recovery_error(
                copied.paths.from,
                copied.paths.to,
                &tombstone_path,
                &temporary_path,
                state,
                cause,
            );
        }
        SourceRestoreOutcome::CommittedUncertain => {
            return committed_source_restore_uncertain_error(
                copied.paths.from,
                copied.paths.to,
                &temporary_path,
                state,
                cause,
            );
        }
    }

    if matches!(state, CopiedMoveState::Temporary)
        && let Err(cleanup) = remove_owned_move_temporary(
            copied.to_parent,
            &copied.prepared.temporary,
            copied.prepared.identity,
            &copied.source.hash,
            &temporary_path,
            &copied.paths,
            hooks,
        )
    {
        return path_error(format!(
            "Copied move from \"{}\" to \"{}\" restored the staged source, but temporary \"{}\" was retained because cleanup could not prove ownership. Inspect all paths before retrying. Cause: {cause}; cleanup: {}",
            copied.paths.from.display(),
            copied.paths.to.display(),
            temporary_path.display(),
            cleanup.message,
        ))
        .with_detail("pathsMayHaveChanged", true);
    }

    if destination_appeared && matches!(state, CopiedMoveState::Temporary) {
        return destination_exists_error(copied.paths.to);
    }
    let publication = match state {
        CopiedMoveState::Temporary => "The destination was not published",
        CopiedMoveState::Published => "The destination changed after publication",
    };
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" could not complete. {publication}; the staged source was restored without replacing a recreated source. Inspect both paths before retrying. Cause: {cause}",
        copied.paths.from.display(),
        copied.paths.to.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

/// Restores a staged source only while the retained descriptor and tombstone
/// still identify the captured bytes. The no-replace rename preserves a source
/// recreated by another writer.
fn restore_staged_source_no_replace(
    parent: &VerifiedParent,
    source: &mut MoveSource,
    tombstone: &OsString,
    restored_path: &Path,
    hooks: &mut impl MoveCopyHooks,
) -> SourceRestoreOutcome {
    if !retained_source_matches(source) {
        return SourceRestoreOutcome::NotCommitted;
    }
    parent
        .with_parent(|dir, leaf| {
            if !temporary_matches(dir, Path::new(tombstone), source.identity, &source.hash) {
                return Ok(SourceRestoreOutcome::NotCommitted);
            }
            let staged = (dir, Path::new(tombstone));
            if NATIVE_NO_REPLACE
                .rename(staged, (dir, leaf), &source.file)
                .is_err()
            {
                return Ok(SourceRestoreOutcome::NotCommitted);
            }
            hooks.after_source_restore(restored_path);
            if temporary_matches(dir, leaf, source.identity, &source.hash) {
                Ok(SourceRestoreOutcome::Restored)
            } else {
                Ok(SourceRestoreOutcome::CommittedUncertain)
            }
        })
        .unwrap_or(SourceRestoreOutcome::NotCommitted)
}

fn staged_source_and_copy_uncertain_error(
    from: &Path,
    to: &Path,
    tombstone: &Path,
    temporary: &Path,
) -> RemoteError {
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" staged source recovery at \"{}\", but that path no longer identifies the captured source. Destination publication was skipped and temporary \"{}\" was retained. Inspect all recovery paths before retrying.",
        from.display(),
        to.display(),
        tombstone.display(),
        temporary.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn staged_source_and_copy_recovery_error(
    from: &Path,
    to: &Path,
    tombstone: &Path,
    temporary: &Path,
    state: CopiedMoveState,
    cause: impl std::fmt::Display,
) -> RemoteError {
    let copy_path = copied_move_location(&state, temporary);
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" could not restore staged source recovery at \"{}\" without replacing a recreated source. {copy_path} Inspect all paths before retrying. Cause: {cause}",
        from.display(),
        to.display(),
        tombstone.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn committed_source_restore_uncertain_error(
    from: &Path,
    to: &Path,
    temporary: &Path,
    state: CopiedMoveState,
    cause: impl std::fmt::Display,
) -> RemoteError {
    let copy_path = copied_move_location(&state, temporary);
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" committed source restoration, but the source no longer identifies the captured bytes. {copy_path} Inspect both paths before retrying. Cause: {cause}",
        from.display(),
        to.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

/// Describes where the copied bytes remain after a failed copied move.
fn copied_move_location(state: &CopiedMoveState, temporary: &Path) -> String {
    match state {
        CopiedMoveState::Temporary => {
            format!(
                "Temporary \"{}\" was retained for recovery.",
                temporary.display()
            )
        }
        CopiedMoveState::Published => {
            "The destination may contain the copied bytes or a replacement.".to_owned()
        }
    }
}

fn destination_exists_error(destination: &Path) -> RemoteError {
    path_error(format!(
        "\"{}\" already exists. Choose a different destination.",
        destination.display()
    ))
    .with_detail("alreadyExists", true)
}

fn destination_availability_uncertain_error(from: &Path, to: &Path) -> RemoteError {
    path_error(format!(
        "Could not confirm that destination \"{}\" is absent before staging source \"{}\". The source was retained and no copied destination was published.",
        to.display(),
        from.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn published_destination_source_state_error(
    from: &Path,
    to: &Path,
    tombstone: &Path,
    state: NamedFileState,
) -> RemoteError {
    let recovery_state = match state {
        NamedFileState::Present => format!(
            "the source was recreated, so recovery path \"{}\" was left untouched",
            tombstone.display()
        ),
        NamedFileState::Uncertain => format!(
            "the source and recovery path \"{}\" could not be checked",
            tombstone.display()
        ),
        NamedFileState::Absent => unreachable!("the caller handles an absent source"),
    };
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" published a destination that still identifies the copied bytes, but {recovery_state}. Inspect source, destination, and recovery paths before retrying.",
        from.display(),
        to.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn published_destination_verification_uncertain_error(
    from: &Path,
    to: &Path,
    tombstone: &Path,
) -> RemoteError {
    path_error(format!(
        "Copied move from \"{}\" to \"{}\" published a destination, but it could not be verified to identify the copied bytes. Source recovery path \"{}\" was left untouched. Inspect source, destination, and recovery paths before retrying.",
        from.display(),
        to.display(),
        tombstone.display(),
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn copy_source_changed_error(from: &Path, to: &Path) -> RemoteError {
    path_error(format!(
        "Could not copy \"{}\" to \"{}\": the retained source changed before the cross-device move began. Both paths were left in place.",
        from.display(),
        to.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn copy_temporary_uncertain_error(
    from: &Path,
    to: &Path,
    temporary: &Path,
    cause: std::io::Error,
) -> RemoteError {
    path_error(format!(
        "Could not copy \"{}\" to \"{}\" across filesystems. Temporary \"{}\" was left in place because ownership could not be proved. Inspect it before retrying. Cause: {cause}",
        from.display(),
        to.display(),
        temporary.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn copy_temporary_create_error(
    from: &Path,
    to: &Path,
    temporary: &Path,
    cause: std::io::Error,
) -> RemoteError {
    path_error(format!(
        "Could not create temporary destination \"{}\" while copying \"{}\" to \"{}\" across filesystems. No temporary copy was created. Cause: {cause}",
        temporary.display(),
        from.display(),
        to.display(),
    ))
}

#[cfg(test)]
fn copy_move_no_overwrite_bound_with_hooks(
    policy: &CompiledPolicy,
    from: &Path,
    to: &Path,
    hooks: &mut impl MoveCopyHooks,
) -> Result<(), RemoteError> {
    let from_parent = capability::verified_parent(policy, from, false)?;
    let to_parent = capability::verified_parent(policy, to, true)?;
    let mut source = inspect_move_source(policy, &from_parent, from)?;
    copy_move_no_overwrite(&from_parent, &to_parent, &mut source, from, to, hooks)
}

#[cfg(not(windows))]
fn open_move_source(
    policy: &CompiledPolicy,
    _: &VerifiedParent,
    path: &Path,
) -> Result<File, RemoteError> {
    capability::open_existing_file(policy, path)
}

#[cfg(windows)]
fn open_move_source(
    _: &CompiledPolicy,
    parent: &VerifiedParent,
    path: &Path,
) -> Result<File, RemoteError> {
    use cap_std::fs::OpenOptionsExt as _;
    use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_READ};

    parent.with_parent(|dir, leaf| {
        let mut options = CapOpenOptions::new();
        options.read(true);
        options.access_mode(FILE_GENERIC_READ | DELETE);
        options.follow(FollowSymlinks::No);
        dir.open_with(leaf, &options)
            .map(|file| file.into_std())
            .map_err(|cause| {
                path_error(format!(
                    "Cannot atomically move \"{}\": its no-follow DELETE-capable handle could not be opened. Cause: {cause}",
                    path.display()
                ))
            })
    })
}

enum MoveVerification {
    Matches,
    OwnedMismatch,
    Uncertain,
}

fn verify_moved_destination(
    parent: &VerifiedParent,
    expected_hash: &str,
    expected_identity: ObjectIdentity,
) -> MoveVerification {
    let options = read_nofollow_options();
    let Ok(mut file) = parent.with_parent(|dir, leaf| {
        dir.open_with(leaf, &options)
            .map(|file| file.into_std())
            .map_err(io_error)
    }) else {
        return MoveVerification::Uncertain;
    };
    let Ok(metadata) = file.metadata() else {
        return MoveVerification::Uncertain;
    };
    if !metadata.is_file()
        || !object_identity(&file, &metadata).is_ok_and(|identity| identity == expected_identity)
    {
        return MoveVerification::Uncertain;
    }
    let Ok(hash) = hash_open_file(&mut file) else {
        return MoveVerification::Uncertain;
    };
    if hash == expected_hash {
        MoveVerification::Matches
    } else {
        MoveVerification::OwnedMismatch
    }
}

/// Reports a moved object whose bytes changed during verification, moving it
/// back first where the platform can bind the rename to the retained handle.
/// The move never counts as successful, so this always yields the error.
fn rollback_verified_move(
    source: &VerifiedParent,
    destination: &VerifiedParent,
    moved: &File,
    from: &Path,
    to: &Path,
) -> RemoteError {
    #[cfg(not(windows))]
    {
        // POSIX rename binds its source by name, not by `moved`. A concurrent
        // replacement after verification could otherwise be relocated into
        // `from`. Leave both names untouched and report the partial state.
        let _ = (source, destination, moved);
        move_partial_error(from, to)
    }
    #[cfg(windows)]
    match rename_no_replace(destination, source, moved, &NATIVE_NO_REPLACE) {
        Ok(()) => path_error(format!(
            "Move from \"{}\" to \"{}\" changed during verification; the verified destination was moved back. Inspect the source before retrying.",
            from.display(),
            to.display()
        ))
        .with_detail("pathsMayHaveChanged", true),
        Err(_) => move_partial_error(from, to),
    }
}

fn move_partial_error(from: &Path, to: &Path) -> RemoteError {
    path_error(format!(
        "Move from \"{}\" to \"{}\" committed, but the destination could not be verified or safely rolled back. Both paths may have changed; inspect the destination before retrying.",
        from.display(),
        to.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn move_both_names_error(from: &Path, to: &Path) -> RemoteError {
    path_error(format!(
        "Moved \"{}\" to \"{}\", but the old name could not be removed. Inspect both paths and remove the one you do not need.",
        from.display(),
        to.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn move_atomic_error(from: &Path, to: &Path, cause: std::io::Error) -> RemoteError {
    path_error(format!(
        "Could not atomically move \"{}\" to \"{}\" without replacing an existing destination. Both paths were left unchanged. Cause: {cause}",
        from.display(),
        to.display()
    ))
    .with_detail("pathsMayHaveChanged", true)
}

fn rename_no_replace(
    from: &VerifiedParent,
    to: &VerifiedParent,
    source: &File,
    publication: &NoReplacePublication,
) -> Result<(), capability::ParentOperationError> {
    capability::with_parents(from, to, |from_dir, from_leaf, to_dir, to_leaf| {
        publication.rename((from_dir, from_leaf), (to_dir, to_leaf), source)
    })
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn atomic_rename_no_replace(
    from_dir: &cap_std::fs::Dir,
    from_leaf: &Path,
    to_dir: &cap_std::fs::Dir,
    to_leaf: &Path,
    _: &File,
) -> std::io::Result<()> {
    let from_dir = from_dir.try_clone()?.into_std_file();
    let to_dir = to_dir.try_clone()?.into_std_file();
    rustix::fs::renameat_with(
        &from_dir,
        from_leaf,
        &to_dir,
        to_leaf,
        rustix::fs::RenameFlags::NOREPLACE,
    )
    .map_err(std::io::Error::from)
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "Windows exposes handle-relative rename only through NtSetInformationFile"
)]
fn atomic_rename_no_replace(
    _: &cap_std::fs::Dir,
    _: &Path,
    to_dir: &cap_std::fs::Dir,
    to_leaf: &Path,
    source: &File,
) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle as _;
    use windows_sys::{
        Wdk::Storage::FileSystem::{FileRenameInformation, NtSetInformationFile},
        Win32::{Foundation::RtlNtStatusToDosError, System::IO::IO_STATUS_BLOCK},
    };

    let destination_dir = to_dir.try_clone()?.into_std_file();
    let mut rename = windows_rename_info(destination_dir.as_raw_handle(), to_leaf)?;
    let mut io_status = IO_STATUS_BLOCK::default();
    // SAFETY: the live source handle has DELETE access; `rename` contains a
    // valid, one-component relative target and its live destination directory
    // handle; `io_status` is writable for the duration of this synchronous call.
    let status = unsafe {
        NtSetInformationFile(
            source.as_raw_handle(),
            &mut io_status,
            rename.as_mut_ptr(),
            rename.len(),
            FileRenameInformation,
        )
    };
    if status < 0 {
        // SAFETY: RtlNtStatusToDosError is a pure conversion of the NTSTATUS
        // returned by the call above.
        let code = unsafe { RtlNtStatusToDosError(status) };
        return Err(std::io::Error::from_raw_os_error(code as i32));
    }
    Ok(())
}

#[cfg(windows)]
struct WindowsRenameInfo {
    storage: Vec<u64>,
    len: u32,
}

#[cfg(windows)]
impl WindowsRenameInfo {
    fn as_mut_ptr(&mut self) -> *mut core::ffi::c_void {
        self.storage.as_mut_ptr().cast()
    }

    fn len(&self) -> u32 {
        self.len
    }
}

/// Returns the address of the variable-length `FileName` tail of a
/// `FILE_RENAME_INFO` without creating a reference to it.
///
/// `FileName` is declared as `[u16; 1]`, but the Win32 buffer holds
/// `FileNameLength` bytes there. `(*info).FileName.as_mut_ptr()` would first
/// take `&mut [u16; 1]`, and under Stacked Borrows that reference only grants
/// access to two bytes, so a longer write or read through it is rejected. A raw
/// field projection keeps the provenance of `info`.
///
/// # Safety
///
/// `info` must be non-null and aligned for `FILE_RENAME_INFO`, and point into
/// an allocation that holds the whole struct. Reads and writes through the
/// result must stay inside that allocation, and a write needs `info` to carry
/// write provenance.
///
/// # Example
///
/// ```ignore
/// let tail = unsafe { rename_info_tail(info) };
/// unsafe { std::ptr::copy_nonoverlapping(name.as_ptr(), tail, name.len()) };
/// ```
#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "projects a raw field pointer inside a Win32 variable-length buffer"
)]
unsafe fn rename_info_tail(
    info: *mut windows_sys::Win32::Storage::FileSystem::FILE_RENAME_INFO,
) -> *mut u16 {
    // SAFETY: the caller guarantees `info` is valid and aligned; `&raw mut`
    // computes the field address without creating a reference.
    unsafe { (&raw mut (*info).FileName).cast::<u16>() }
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "FILE_RENAME_INFO is a variable-length Win32 buffer"
)]
fn windows_rename_info(
    root_directory: windows_sys::Win32::Foundation::HANDLE,
    leaf: &Path,
) -> std::io::Result<WindowsRenameInfo> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Storage::FileSystem::FILE_RENAME_INFO;

    let filename: Vec<u16> = leaf.as_os_str().encode_wide().collect();
    if filename.is_empty() || leaf.components().count() != 1 {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    let filename_bytes = filename
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    // NtSetInformationFile requires the fixed FILE_RENAME_INFO size plus the
    // complete FileNameLength payload. Its one-element trailing array is part
    // of Rust's `size_of`, so do not subtract that element here.
    let size = std::mem::size_of::<FILE_RENAME_INFO>()
        .checked_add(filename_bytes)
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let len =
        u32::try_from(size).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    // `filename_bytes <= size`, so it fits in `u32` whenever `len` did.
    let name_length = u32::try_from(filename_bytes)
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    // Zero-filled `u64` words: 8-byte alignment is at least FILE_RENAME_INFO's
    // pointer-sized alignment on x86, x86_64 and aarch64 Windows, and the zero
    // fill initializes the union bytes and padding this function never writes.
    let mut storage = vec![0_u64; size.div_ceil(std::mem::size_of::<u64>())];
    // Derived from the whole `Vec` allocation, so it carries provenance for
    // `storage.len() * 8` bytes, not just for the fixed header.
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: `info` is the base of `storage`, which is aligned for
    // FILE_RENAME_INFO and holds `size.div_ceil(8) * 8 >= size` initialized
    // bytes, where `size = size_of::<FILE_RENAME_INFO>() + filename_bytes`.
    // The header fields are written through place expressions on the raw
    // pointer, so no reference to the struct is created. The filename lands at
    // `offset_of!(FILE_RENAME_INFO, FileName)`, which is below
    // `size_of::<FILE_RENAME_INFO>()`, so the `filename.len()` code units end
    // at or before `size`, inside the allocation. `rename_info_tail` derives
    // that destination from `info` without a reference to the declared
    // one-element `FileName` array, which would narrow its provenance to two
    // bytes. `filename` is a separate allocation, so the ranges cannot overlap.
    unsafe {
        (*info).Anonymous.ReplaceIfExists = false;
        (*info).RootDirectory = root_directory;
        (*info).FileNameLength = name_length;
        std::ptr::copy_nonoverlapping(filename.as_ptr(), rename_info_tail(info), filename.len());
    }
    // `len` (== `size`) is the byte count `atomic_rename_no_replace` passes as
    // the API buffer length: the fixed struct plus the full filename payload,
    // never more than the `storage` allocation.
    Ok(WindowsRenameInfo { storage, len })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn atomic_rename_no_replace(
    _: &cap_std::fs::Dir,
    _: &Path,
    _: &cap_std::fs::Dir,
    _: &Path,
    _: &File,
) -> std::io::Result<()> {
    Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
}

/// Removes a checked leaf through its verified parent directory.
///
/// # Example
///
/// ```ignore
/// delete_file(&policy, path)?;
/// ```
pub(super) fn delete_file(policy: &CompiledPolicy, path: &Path) -> Result<(), RemoteError> {
    if policy.is_unrestricted() {
        return fs::remove_file(path).map_err(delete_error);
    }
    let parent = capability::verified_parent(policy, path, false)?;
    parent.with_parent(|dir, leaf| dir.remove_file(leaf).map_err(delete_error))
}

fn delete_error(error: std::io::Error) -> RemoteError {
    let not_found = error.kind() == std::io::ErrorKind::NotFound;
    io_error(error).with_detail("notFound", not_found)
}

/// Ensures a patch destination is absent without creating missing parents.
///
/// # Example
///
/// ```ignore
/// assert_destination_available(&policy, destination, input_path)?;
/// ```
pub(super) fn assert_destination_available(
    policy: &CompiledPolicy,
    path: &Path,
    input_path: &str,
) -> Result<(), RemoteError> {
    if policy.is_unrestricted() {
        return assert_destination_available_unrestricted(path, input_path);
    }
    policy.check(path)?;
    match capability::verified_parent_if_present(policy, path)? {
        Some(parent) => parent.with_parent(|dir, leaf| match dir.symlink_metadata(leaf) {
            Ok(_) => Err(path_error(format!(
                "\"{input_path}\" already exists and cannot be overwritten."
            ))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_error(error)),
        }),
        None => Ok(()),
    }
}

/// Builds the create-file conflict diagnostic through the verified parent.
///
/// # Example
///
/// ```ignore
/// return Err(create_conflict_error(&policy, path, input_path));
/// ```
pub(super) fn create_conflict_error(
    policy: &CompiledPolicy,
    path: &Path,
    input_path: &str,
) -> RemoteError {
    if let Some(target) = symlink_target(policy, path) {
        let target = target.map_or_else(String::new, |target| {
            format!(" to \"{}\"", target.display())
        });
        return path_error(format!(
            "Cannot create \"{input_path}\": it is a symbolic link{target}. Write to the link target instead."
        ));
    }
    if assert_regular(policy, path, "create").is_err() {
        return path_error(format!(
            "Cannot create \"{input_path}\": the path exists and is not a regular file."
        ));
    }
    path_error(format!(
        "\"{input_path}\" already exists. Read it with read_file, then use edit_file for an exact text change, replace_range for a line change, or write_file to replace all content."
    ))
}

/// Refuses writing over `path` when it is a symbolic link, naming its target
/// like the TypeScript runtime; `None` when it is not a link.
///
/// # Example
///
/// ```ignore
/// if let Some(refusal) = symlink_write_refusal(&policy, path) { return refusal; }
/// ```
pub(super) fn symlink_write_refusal(policy: &CompiledPolicy, path: &Path) -> Option<RemoteError> {
    let target = symlink_target(policy, path)?.map_or_else(String::new, |target| {
        format!(" to \"{}\"", target.display())
    });
    Some(path_error(format!(
        "Cannot write \"{}\": it is a symbolic link{target}. Write to the link target instead.",
        path.display()
    )))
}

fn symlink_target(policy: &CompiledPolicy, path: &Path) -> Option<Option<PathBuf>> {
    if policy.is_unrestricted() {
        let metadata = fs::symlink_metadata(path).ok()?;
        return metadata.is_symlink().then(|| fs::read_link(path).ok());
    }
    let parent = capability::verified_parent(policy, path, false).ok()?;
    parent
        .with_parent(|dir, leaf| {
            let Ok(metadata) = dir.symlink_metadata(leaf) else {
                return Ok(None);
            };
            Ok(metadata
                .is_symlink()
                .then(|| dir.read_link_contents(leaf).ok()))
        })
        .ok()
        .flatten()
}

fn assert_destination_available_unrestricted(
    path: &Path,
    input_path: &str,
) -> Result<(), RemoteError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(path_error(format!(
            "\"{input_path}\" already exists and cannot be overwritten."
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filesystem::policy::PathPolicy;
    use crate::test_support::scratch_dir;

    #[cfg(unix)]
    use std::cell::Cell;

    fn copy_fallback_policy(root: &Path) -> CompiledPolicy {
        PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap()
    }

    struct ForcedCopyFailure {
        temporary: Option<PathBuf>,
    }

    impl MoveCopyHooks for ForcedCopyFailure {
        fn before_copy(&mut self, temporary: &Path) -> std::io::Result<()> {
            self.temporary = Some(temporary.to_path_buf());
            Err(std::io::Error::other("forced copy failure"))
        }
    }

    #[cfg(unix)]
    struct PrivateTemporaryBeforeCopy {
        mode: Option<u32>,
    }

    #[cfg(unix)]
    impl MoveCopyHooks for PrivateTemporaryBeforeCopy {
        fn before_copy(&mut self, temporary: &Path) -> std::io::Result<()> {
            use std::os::unix::fs::PermissionsExt;

            self.mode = Some(fs::metadata(temporary)?.permissions().mode() & 0o777);
            Ok(())
        }
    }

    struct DestinationCollisionWithCleanupFailure {
        destination: PathBuf,
        temporary: Option<PathBuf>,
    }

    impl MoveCopyHooks for DestinationCollisionWithCleanupFailure {
        fn after_copy(&mut self, _: &Path) {
            fs::write(&self.destination, b"external destination").unwrap();
        }

        fn before_temporary_cleanup(&mut self, temporary: &Path) -> std::io::Result<()> {
            self.temporary = Some(temporary.to_path_buf());
            Err(std::io::Error::other("forced cleanup failure"))
        }
    }

    struct TemporarySwapBeforePublish {
        temporary: Option<PathBuf>,
    }

    impl MoveCopyHooks for TemporarySwapBeforePublish {
        fn before_publish(&mut self, temporary: &Path) {
            self.temporary = Some(temporary.to_path_buf());
            fs::remove_file(temporary).unwrap();
            fs::write(temporary, b"external temporary").unwrap();
        }
    }

    struct PublishedDestinationSwap;

    impl MoveCopyHooks for PublishedDestinationSwap {
        fn after_publish(&mut self, destination: &Path) {
            fs::remove_file(destination).unwrap();
            fs::write(destination, b"external destination").unwrap();
        }
    }

    struct SourceRecreatedAfterPublication {
        source: PathBuf,
        tombstone: Option<PathBuf>,
    }

    impl MoveCopyHooks for SourceRecreatedAfterPublication {
        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
        }

        fn after_publish(&mut self, _: &Path) {
            fs::write(&self.source, b"external source").unwrap();
        }

        fn after_source_restore(&mut self, _: &Path) {
            panic!("a verified destination with a recreated source must not be restored");
        }
    }

    #[cfg(not(windows))]
    struct SourceParentRenamedAfterPublication {
        source_parent: PathBuf,
        relocated_parent: PathBuf,
        tombstone: Option<PathBuf>,
    }

    #[cfg(not(windows))]
    impl MoveCopyHooks for SourceParentRenamedAfterPublication {
        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
        }

        fn after_publish(&mut self, _: &Path) {
            fs::rename(&self.source_parent, &self.relocated_parent).unwrap();
        }

        fn after_source_restore(&mut self, _: &Path) {
            panic!("a verified destination with an uncheckable source must not be restored");
        }
    }

    #[cfg(not(windows))]
    struct DestinationParentRenamedAfterPublication {
        destination_parent: PathBuf,
        relocated_parent: PathBuf,
        tombstone: Option<PathBuf>,
    }

    #[cfg(not(windows))]
    impl MoveCopyHooks for DestinationParentRenamedAfterPublication {
        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
        }

        fn after_publish(&mut self, _: &Path) {
            fs::rename(&self.destination_parent, &self.relocated_parent).unwrap();
        }

        fn after_source_restore(&mut self, _: &Path) {
            panic!("an uncheckable destination must retain source recovery");
        }
    }

    struct ForcedSourceStageFailure;

    impl MoveCopyHooks for ForcedSourceStageFailure {
        fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
            Err(std::io::Error::other("forced source stage failure"))
        }
    }

    struct SourceStageFailureBeforePublication {
        destination: PathBuf,
    }

    impl MoveCopyHooks for SourceStageFailureBeforePublication {
        fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
            assert!(
                !self.destination.exists(),
                "the destination must remain private until source staging succeeds"
            );
            Err(std::io::Error::other("forced source stage failure"))
        }
    }

    struct OccupiedDestinationBeforeSourceStage;

    impl MoveCopyHooks for OccupiedDestinationBeforeSourceStage {
        fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
            panic!("a known occupied destination must be rejected before source staging");
        }
    }

    struct DestinationSwapBeforeSourceStageFailure {
        destination: PathBuf,
    }

    impl MoveCopyHooks for DestinationSwapBeforeSourceStageFailure {
        fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
            fs::write(&self.destination, b"external destination").unwrap();
            Err(std::io::Error::other("forced source stage failure"))
        }
    }

    struct SourceStageNameFailure;

    impl MoveCopyHooks for SourceStageNameFailure {
        fn source_temporary_name(&mut self) -> Result<OsString, RemoteError> {
            Err(RemoteError::new(
                codes::INTERNAL,
                "forced source tombstone name failure",
            ))
        }
    }

    struct OccupiedDestinationTemporary {
        temporary: OsString,
    }

    impl MoveCopyHooks for OccupiedDestinationTemporary {
        fn destination_temporary_name(&mut self) -> Result<OsString, RemoteError> {
            Ok(self.temporary.clone())
        }
    }

    #[cfg(not(windows))]
    struct SourceParentRenamedBeforeSourceStage {
        source_parent: PathBuf,
        relocated_parent: PathBuf,
    }

    #[cfg(not(windows))]
    impl MoveCopyHooks for SourceParentRenamedBeforeSourceStage {
        fn before_source_stage(&mut self, _: &Path) -> std::io::Result<()> {
            fs::rename(&self.source_parent, &self.relocated_parent)
        }
    }

    struct DestinationSwapDuringSourceStage {
        destination: PathBuf,
        tombstone: Option<PathBuf>,
    }

    impl MoveCopyHooks for DestinationSwapDuringSourceStage {
        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
            fs::write(&self.destination, b"external destination").unwrap();
        }
    }

    struct BeforePublishAfterSourceStage {
        source: PathBuf,
        tombstone: Option<PathBuf>,
    }

    impl MoveCopyHooks for BeforePublishAfterSourceStage {
        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
        }

        fn before_publish(&mut self, _: &Path) {
            assert!(
                !self.source.exists(),
                "source must be staged before publish"
            );
            assert!(
                self.tombstone.as_ref().is_some_and(|path| path.exists()),
                "staged source must be recoverable before publish"
            );
        }
    }

    struct SourceRecreatedBeforeRestore {
        source: PathBuf,
        destination: PathBuf,
        temporary: Option<PathBuf>,
        tombstone: Option<PathBuf>,
    }

    impl MoveCopyHooks for SourceRecreatedBeforeRestore {
        fn after_copy(&mut self, temporary: &Path) {
            self.temporary = Some(temporary.to_path_buf());
        }

        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
            fs::write(&self.source, b"external source").unwrap();
            fs::write(&self.destination, b"external destination").unwrap();
        }
    }

    struct SourceSwapAfterRestore {
        destination: PathBuf,
        temporary: Option<PathBuf>,
        tombstone: Option<PathBuf>,
    }

    impl MoveCopyHooks for SourceSwapAfterRestore {
        fn after_copy(&mut self, temporary: &Path) {
            self.temporary = Some(temporary.to_path_buf());
        }

        fn after_source_stage(&mut self, tombstone: &Path) {
            self.tombstone = Some(tombstone.to_path_buf());
            fs::write(&self.destination, b"external destination").unwrap();
        }

        fn after_source_restore(&mut self, source: &Path) {
            fs::remove_file(source).unwrap();
            fs::write(source, b"external source").unwrap();
        }
    }

    #[cfg(not(windows))]
    struct SourceSwapBeforeStage {
        temporary: Option<PathBuf>,
    }

    #[cfg(not(windows))]
    impl MoveCopyHooks for SourceSwapBeforeStage {
        fn after_copy(&mut self, temporary: &Path) {
            self.temporary = Some(temporary.to_path_buf());
        }

        fn before_source_stage(&mut self, source: &Path) -> std::io::Result<()> {
            fs::remove_file(source).unwrap();
            fs::write(source, b"external source").unwrap();
            Ok(())
        }
    }

    #[cfg(unix)]
    struct BeforeWriteModeCapture {
        root: PathBuf,
        mode: Cell<Option<u32>>,
    }

    #[cfg(unix)]
    impl BeforeWriteModeCapture {
        fn new(root: &Path) -> Self {
            Self {
                root: root.to_path_buf(),
                mode: Cell::new(None),
            }
        }

        fn record(&self, temporary: &Path) {
            use std::os::unix::fs::PermissionsExt;

            self.mode.set(Some(
                fs::metadata(self.root.join(temporary))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
            ));
        }

        fn mode(&self) -> u32 {
            self.mode.get().unwrap()
        }
    }

    #[cfg(unix)]
    fn default_creation_mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;

        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        let mode = file.metadata().unwrap().permissions().mode() & 0o777;
        drop(file);
        fs::remove_file(path).unwrap();
        mode
    }

    fn unrestricted() -> CompiledPolicy {
        PathPolicy::default().compile().unwrap()
    }

    #[test]
    fn detail_readers_answer_none_for_an_absent_or_differently_typed_detail() {
        let error = path_error("refused").with_detail("alreadyExists", false);
        assert_eq!(detail_flag(&error, "alreadyExists"), Some(false));
        assert_eq!(detail_flag(&error, "notFound"), None);
        assert_eq!(detail_flag(&error, "kind"), None);
        assert_eq!(detail_str(&error, "kind"), Some("path_access"));
        assert_eq!(detail_str(&error, "alreadyExists"), None);
        let bare = RemoteError::new(codes::INTERNAL, "no details");
        assert_eq!(detail_flag(&bare, "notFound"), None);
        assert_eq!(detail_str(&bare, "kind"), None);
    }

    #[test]
    fn unread_diagnostics_name_satisfiable_binary_views_and_impossible_size_limits() {
        let dir = scratch_dir("fs-unread-guidance");
        let path = dir.join("file");
        let policy = unrestricted();
        let unread = || super::super::freshness::file_not_read_error(&path);
        fs::write(&path, b"text").unwrap();
        assert_eq!(
            explain_unread(&policy, &path, "edit", unread()).message,
            unread().message
        );
        fs::write(&path, b"\0binary").unwrap();
        let binary = explain_unread(&policy, &path, "edit", unread());
        assert!(
            binary
                .message
                .contains("Read it with view \"hex\" or \"base64\" first")
        );
        assert_eq!(binary.details.unwrap()["kind"], "path_access");
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(256 * 1024 + 1)
            .unwrap();
        let large_binary = explain_unread(&policy, &path, "delete", unread());
        assert!(
            large_binary
                .message
                .contains("past the 262144-byte read_file byte-view limit")
        );
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(10 * 1024 * 1024 + 1)
            .unwrap();
        let large_text = explain_unread(&policy, &path, "overwrite", unread());
        assert!(
            large_text
                .message
                .contains("past the 10485760-byte read_file limit")
        );
        let stale = super::super::freshness::stale_file_error(&path);
        assert_eq!(explain_unread(&policy, &path, "edit", stale.clone()), stale);
    }

    #[test]
    fn descriptor_read_bounds_observed_bytes_and_checks_cancellation() {
        let dir = scratch_dir("fs-io-read");
        let path = dir.join("file");
        let policy = unrestricted();
        fs::write(&path, b"abc").unwrap();
        let token = CancellationToken::new();
        let observed = read(&policy, &path, 3, &token).unwrap();
        assert_eq!(observed.bytes, b"abc");
        assert!(observed.mtime_ms.is_finite());
        assert_eq!(
            current_metadata(&policy, &path).unwrap(),
            (3, observed.mtime_ms)
        );
        assert!(
            read(&policy, &path, 2, &token)
                .unwrap_err()
                .message
                .contains("limit is 2")
        );
        token.cancel();
        assert_eq!(
            read(&policy, &path, 3, &token).unwrap_err().code,
            codes::CANCELLED
        );
    }

    /// `/proc/self/status` stats as zero bytes, so the pre-read size check
    /// passes trivially: the ceiling must bind the bytes actually streamed,
    /// while a ceiling it fits under still reads the entry in full.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_stat_less_procfs_file_is_bounded_by_the_bytes_actually_read() {
        let policy = unrestricted();
        let status = Path::new("/proc/self/status");
        let token = CancellationToken::new();

        let bounded = read(&policy, status, 64, &token).map(|observed| observed.bytes.len());
        let message = bounded.as_ref().err().map(|error| error.message.clone());
        assert!(
            message
                .as_deref()
                .is_some_and(|message| message.contains("at least 65 bytes; limit is 64")),
            "expected a 64-byte ceiling to refuse at least 65 bytes read | received: {bounded:?}"
        );

        let full = read(&policy, status, 1024 * 1024, &token).map(|observed| observed.bytes);
        let text = full
            .as_ref()
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned());
        assert!(
            text.as_deref().is_ok_and(|text| text.contains("Name:")),
            "expected the full procfs entry under a 1 MiB ceiling | received: {:?}",
            text.map_err(|error| error.message.clone())
        );
    }

    #[test]
    fn cancellable_hash_checks_after_its_final_read() {
        struct CancellingReader {
            token: CancellationToken,
            bytes: Option<Vec<u8>>,
        }

        impl std::io::Read for CancellingReader {
            fn read(&mut self, target: &mut [u8]) -> std::io::Result<usize> {
                let Some(bytes) = self.bytes.take() else {
                    return Ok(0);
                };
                target[..bytes.len()].copy_from_slice(&bytes);
                self.token.cancel();
                Ok(bytes.len())
            }
        }

        let token = CancellationToken::new();
        let mut reader = CancellingReader {
            token: token.clone(),
            bytes: Some(b"hash me".to_vec()),
        };
        let error = hash_reader_cancellable(&mut reader, &token).unwrap_err();
        assert_eq!(error.code, codes::CANCELLED);
    }

    #[cfg(unix)]
    #[test]
    fn a_fifo_is_refused_without_waiting_for_a_writer() {
        let dir = scratch_dir("fs-fifo-read");
        let path = dir.join("fifo");
        nix::unistd::mkfifo(
            &path,
            nix::sys::stat::Mode::S_IRUSR | nix::sys::stat::Mode::S_IWUSR,
        )
        .unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let read_path = path.clone();
        let reader = std::thread::spawn(move || {
            send.send(read(
                &unrestricted(),
                &read_path,
                1024,
                &CancellationToken::new(),
            ))
            .unwrap();
        });
        let result = receive.recv_timeout(std::time::Duration::from_secs(1));
        if result.is_err() {
            // Release a regressed blocking open before failing, so the test
            // never leaves an unjoinable worker in the test process.
            drop(OpenOptions::new().write(true).open(&path).unwrap());
            reader.join().unwrap();
            panic!("a non-regular file blocked the reader waiting for a writer");
        }
        reader.join().unwrap();
        assert!(
            result
                .unwrap()
                .unwrap_err()
                .message
                .contains("not a regular file")
        );
        assert!(
            hash_file(&unrestricted(), &path)
                .unwrap_err()
                .message
                .contains("not a regular file")
        );
        let destination = dir.join("copy");
        assert!(
            move_no_overwrite(&unrestricted(), &path, &destination)
                .unwrap_err()
                .message
                .contains("not a regular file")
        );
        assert!(!destination.exists());
    }

    #[cfg(target_os = "linux")]
    struct CrossDeviceFixture {
        source_root: crate::test_support::ScratchDir,
        destination_root: PathBuf,
    }

    #[cfg(target_os = "linux")]
    impl CrossDeviceFixture {
        fn new() -> Option<Self> {
            let source_root = scratch_dir("cross-device-move");
            let destination_root = Path::new("/dev/shm").join(source_root.file_name().unwrap());
            if let Err(error) = fs::create_dir(&destination_root) {
                eprintln!("cross-device fixture unavailable: {error}");
                return None;
            }
            let fixture = Self {
                source_root,
                destination_root,
            };
            if fs::metadata(&*fixture.source_root).unwrap().dev()
                == fs::metadata(&fixture.destination_root).unwrap().dev()
            {
                eprintln!("cross-device fixture unavailable: temp and /dev/shm share a device");
                return None;
            }
            Some(fixture)
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for CrossDeviceFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.destination_root);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cross_device_move_preserves_bytes_mode_and_exclusive_destination() {
        use std::os::unix::fs::PermissionsExt;
        let Some(fixture) = CrossDeviceFixture::new() else {
            return;
        };
        let from = fixture.source_root.join("source");
        let to = fixture.destination_root.join("destination");
        fs::write(&from, b"cross-device bytes").unwrap();
        fs::set_permissions(&from, fs::Permissions::from_mode(0o640)).unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![
                fixture.source_root.to_path_buf(),
                fixture.destination_root.clone(),
            ],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let committed_hash = move_no_overwrite(&policy, &from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"cross-device bytes");
        assert_eq!(committed_hash, sha256_hex(b"cross-device bytes"));
        assert_eq!(
            fs::metadata(&to).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert_eq!(fs::read_dir(&*fixture.source_root).unwrap().count(), 0);
        fs::write(&from, b"second source").unwrap();
        assert!(move_no_overwrite(&policy, &from, &to).is_err());
        assert_eq!(fs::read(&from).unwrap(), b"second source");
        assert_eq!(fs::read(&to).unwrap(), b"cross-device bytes");
    }

    #[test]
    fn copy_move_helper_preserves_bytes_mode_and_an_exclusive_destination() {
        let root = scratch_dir("fs-io-copy-move-helper");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"copied bytes").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&source, fs::Permissions::from_mode(0o640)).unwrap();
        }
        let policy = copy_fallback_policy(&root);

        copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut NoopMoveCopyHooks,
        )
        .unwrap();

        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"copied bytes");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
                0o640
            );
        }
        fs::write(&source, b"later source").unwrap();
        assert!(
            copy_move_no_overwrite_bound_with_hooks(
                &policy,
                &source,
                &destination,
                &mut NoopMoveCopyHooks,
            )
            .is_err()
        );
        assert_eq!(fs::read(&source).unwrap(), b"later source");
        assert_eq!(fs::read(&destination).unwrap(), b"copied bytes");
    }

    #[test]
    fn copy_move_stages_the_source_before_running_the_publish_hook() {
        let root = scratch_dir("fs-io-copy-move-stage-before-publish-hook");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = BeforePublishAfterSourceStage {
            source: source.clone(),
            tombstone: None,
        };

        copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
            .unwrap();

        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"captured source");
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_uses_bounded_temporary_names_for_a_234_byte_source_leaf() {
        let root = scratch_dir("fs-io-copy-move-long-source-leaf");
        let source = root.join("s".repeat(234));
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);

        copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut NoopMoveCopyHooks,
        )
        .unwrap();

        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"captured source");
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_keeps_a_long_source_when_staging_fails_and_allows_a_retry() {
        let root = scratch_dir("fs-io-copy-move-long-source-stage-failure");
        let source = root.join("s".repeat(234));
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);

        let error = copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut ForcedSourceStageFailure,
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());

        copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut NoopMoveCopyHooks,
        )
        .unwrap();
        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"captured source");
    }

    #[test]
    fn copy_move_keeps_the_source_when_staging_fails_before_publication() {
        let root = scratch_dir("fs-io-copy-move-source-stage-failure");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);

        let error = copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut ForcedSourceStageFailure,
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
    }

    #[test]
    fn copy_move_never_publishes_a_destination_before_source_staging_succeeds() {
        let root = scratch_dir("fs-io-copy-move-stage-before-publish");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceStageFailureBeforePublication {
            destination: destination.clone(),
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
    }

    #[test]
    fn copy_move_rejects_an_existing_destination_before_staging_the_source() {
        let root = scratch_dir("fs-io-copy-move-existing-destination-before-stage");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        fs::write(&destination, b"external destination").unwrap();
        let policy = copy_fallback_policy(&root);

        let error = copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut OccupiedDestinationBeforeSourceStage,
        )
        .unwrap_err();

        assert_eq!(
            error.message,
            format!(
                "\"{}\" already exists. Choose a different destination.",
                destination.display()
            )
        );
        assert!(
            error
                .details
                .as_ref()
                .is_none_or(|details| !details.contains_key("pathsMayHaveChanged"))
        );
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
        assert!(!fs::read_dir(&root).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".mango-")
        }));
    }

    #[test]
    fn copy_move_keeps_a_destination_replaced_before_source_stage_failure() {
        let root = scratch_dir("fs-io-copy-move-source-stage-ownership-uncertain");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = DestinationSwapBeforeSourceStageFailure {
            destination: destination.clone(),
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
    }

    #[test]
    fn copy_move_keeps_the_source_when_tombstone_generation_fails_before_publication() {
        let root = scratch_dir("fs-io-copy-move-source-stage-name-failure");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);

        let error = copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut SourceStageNameFailure,
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_reports_both_paths_when_the_source_parent_cannot_be_reopened() {
        let root = scratch_dir("fs-io-copy-move-source-parent-reopen");
        let source_parent = root.join("source-parent");
        let relocated_parent = root.join("relocated-parent");
        fs::create_dir(&source_parent).unwrap();
        let source = source_parent.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceParentRenamedBeforeSourceStage {
            source_parent,
            relocated_parent: relocated_parent.clone(),
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert_eq!(
            fs::read(relocated_parent.join("source")).unwrap(),
            b"captured source"
        );
        assert!(!destination.exists());
    }

    #[test]
    fn copy_move_does_not_report_an_uncreated_temporary_as_recovery_data() {
        let root = scratch_dir("fs-io-copy-move-temporary-collision");
        let source = root.join("source");
        let destination = root.join("destination");
        let temporary = OsString::from("occupied-temporary");
        fs::write(&source, b"captured source").unwrap();
        fs::write(root.join(&temporary), b"external temporary").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = OccupiedDestinationTemporary {
            temporary: temporary.clone(),
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(
            error
                .message
                .contains(&root.join(&temporary).display().to_string())
        );
        assert!(!error.message.contains("left in place"));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
        assert_eq!(
            fs::read(root.join(&temporary)).unwrap(),
            b"external temporary"
        );
    }

    /// macOS refuses file names that are not UTF-8, so only Linux can host this.
    #[cfg(target_os = "linux")]
    #[test]
    fn replacement_keeps_a_non_utf8_parent_and_uses_a_bounded_temporary_leaf() {
        use std::os::unix::ffi::OsStringExt as _;

        let root = scratch_dir("fs-io-replacement-non-utf8-parent");
        let parent = root.join(OsString::from_vec(b"parent-\xff".to_vec()));
        let path = parent.join("s".repeat(255));

        for (label, policy) in write_policies(&root) {
            for content in [b"first".as_slice(), b"second"] {
                write_atomic(&policy, &path, content, false)
                    .unwrap_or_else(|error| panic!("{label} policy: {error:?}"));
                assert_eq!(fs::read(&path).unwrap(), content, "{label} policy");
            }
            assert_eq!(entry_names(&parent), [path.file_name().unwrap()]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn copy_move_creates_a_private_temp_before_streaming_and_restores_source_mode() {
        use std::os::unix::fs::PermissionsExt;

        let root = scratch_dir("fs-io-copy-move-private-temp");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        fs::set_permissions(&source, fs::Permissions::from_mode(0o640)).unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = PrivateTemporaryBeforeCopy { mode: None };

        copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
            .unwrap();

        assert_eq!(hooks.mode.unwrap() & 0o077, 0);
        assert_eq!(
            fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }

    #[cfg(unix)]
    #[test]
    fn bounded_replacement_temp_is_private_only_when_preserving_an_existing_mode() {
        use std::os::unix::fs::PermissionsExt;

        let root = scratch_dir("fs-io-bounded-replacement-private-temp");
        let destination = root.join("destination");
        fs::write(&destination, b"before").unwrap();
        fs::set_permissions(&destination, fs::Permissions::from_mode(0o640)).unwrap();
        let mode = fs::metadata(&destination).unwrap().permissions();
        let policy = copy_fallback_policy(&root);
        let parent = capability::verified_parent(&policy, &destination, true).unwrap();
        let capture = BeforeWriteModeCapture::new(&root);

        parent
            .with_parent(|dir, leaf| {
                let temporary = temporary_name()?;
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &destination,
                    &temporary,
                    Replacement {
                        bytes: Payload::Bytes(b"after"),
                        mode: Some(mode),
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::Content,
                    },
                    |phase, temporary| {
                        if phase == ReplacementHookPhase::BeforeWrite {
                            capture.record(temporary);
                        }
                    },
                )
            })
            .unwrap();

        assert_eq!(capture.mode() & 0o077, 0);
        assert_eq!(
            fs::metadata(&destination).unwrap().permissions().mode() & 0o777,
            0o640
        );

        let default_mode = default_creation_mode(&root.join("default"));
        let new_destination = root.join("new-destination");
        let new_parent = capability::verified_parent(&policy, &new_destination, true).unwrap();
        let new_capture = BeforeWriteModeCapture::new(&root);
        new_parent
            .with_parent(|dir, leaf| {
                let temporary = temporary_name()?;
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &new_destination,
                    &temporary,
                    Replacement {
                        bytes: Payload::Bytes(b"new"),
                        mode: None,
                        destination: Destination::Absent(&NATIVE_NO_REPLACE),
                        reread: Reread::Content,
                    },
                    |phase, temporary| {
                        if phase == ReplacementHookPhase::BeforeWrite {
                            new_capture.record(temporary);
                        }
                    },
                )
            })
            .unwrap();

        assert_eq!(new_capture.mode(), default_mode);
        assert_eq!(
            fs::metadata(&new_destination).unwrap().permissions().mode() & 0o777,
            default_mode
        );
    }

    #[test]
    fn copy_move_keeps_a_recovery_temp_when_copy_fails() {
        let root = scratch_dir("fs-io-copy-move-copy-failure");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = ForcedCopyFailure { temporary: None };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&temporary.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
        assert!(temporary.exists());
    }

    #[test]
    fn copy_move_keeps_a_recovery_temp_when_destination_cleanup_fails() {
        let root = scratch_dir("fs-io-copy-move-cleanup-failure");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = DestinationCollisionWithCleanupFailure {
            destination: destination.clone(),
            temporary: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&temporary.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
        assert!(temporary.exists());
    }

    #[test]
    fn copy_move_does_not_publish_a_temporary_replaced_before_commit() {
        let root = scratch_dir("fs-io-copy-move-temporary-swap");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = TemporarySwapBeforePublish { temporary: None };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&temporary.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert!(!destination.exists());
        assert_eq!(fs::read(&temporary).unwrap(), b"external temporary");
    }

    #[test]
    fn copy_move_restores_the_source_when_destination_changes_after_publication() {
        let root = scratch_dir("fs-io-copy-move-destination-swap");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);

        let error = copy_move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            &mut PublishedDestinationSwap,
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
    }

    #[test]
    fn copy_move_keeps_verified_destination_and_tombstone_when_source_reappears() {
        let root = scratch_dir("fs-io-copy-move-source-recreated-after-publication");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceRecreatedAfterPublication {
            source: source.clone(),
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let tombstone = hooks.tombstone.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains("source was recreated"));
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert!(error.message.contains(&tombstone.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"external source");
        assert_eq!(fs::read(&destination).unwrap(), b"captured source");
        assert_eq!(fs::read(&tombstone).unwrap(), b"captured source");
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_retains_recovery_when_the_source_cannot_be_rechecked_after_publish() {
        let root = scratch_dir("fs-io-copy-move-source-parent-after-publish");
        let source_parent = root.join("source-parent");
        let relocated_parent = root.join("relocated-source-parent");
        fs::create_dir(&source_parent).unwrap();
        let source = source_parent.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceParentRenamedAfterPublication {
            source_parent,
            relocated_parent: relocated_parent.clone(),
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let tombstone = hooks.tombstone.unwrap();
        let relocated_tombstone = relocated_parent.join(tombstone.file_name().unwrap());
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains("could not be checked"));
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert!(error.message.contains(&tombstone.display().to_string()));
        assert!(!source.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"captured source");
        assert_eq!(fs::read(&relocated_tombstone).unwrap(), b"captured source");
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_retains_recovery_when_the_published_destination_cannot_be_verified() {
        let root = scratch_dir("fs-io-copy-move-destination-parent-after-publish");
        let destination_parent = root.join("destination-parent");
        let relocated_parent = root.join("relocated-destination-parent");
        fs::create_dir(&destination_parent).unwrap();
        let source = root.join("source");
        let destination = destination_parent.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = DestinationParentRenamedAfterPublication {
            destination_parent,
            relocated_parent: relocated_parent.clone(),
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let tombstone = hooks.tombstone.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(
            error
                .message
                .contains("could not be verified to identify the copied bytes")
        );
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert!(error.message.contains(&tombstone.display().to_string()));
        assert!(!source.exists());
        assert_eq!(
            fs::read(relocated_parent.join("destination")).unwrap(),
            b"captured source"
        );
        assert_eq!(fs::read(&tombstone).unwrap(), b"captured source");
    }

    /// A destination that appears after the pre-stage absence check makes
    /// the no-replace publish refuse. Once the staged source is restored and
    /// the temporary removed nothing of the move remains, so the caller gets
    /// the same already-exists error the pre-stage check gives, not a
    /// "paths may have changed" recovery report.
    #[test]
    fn copy_move_reports_a_destination_created_before_publish_as_already_existing() {
        let root = scratch_dir("fs-io-copy-move-source-stage-destination-swap");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = DestinationSwapDuringSourceStage {
            destination: destination.clone(),
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let expected = destination_exists_error(&destination);
        assert_eq!(
            (&error.message, &error.details),
            (&expected.message, &expected.details),
            "expected the already-exists error | received: {error:?}"
        );
        let tombstone = hooks.tombstone.unwrap();
        assert_eq!(fs::read(&source).unwrap(), b"captured source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
        assert!(!tombstone.exists());
        let mut left: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        left.sort();
        assert_eq!(
            left,
            ["destination", "source"],
            "expected only the restored source and the external destination | received: {left:?}"
        );
    }

    #[test]
    fn copy_move_preserves_staged_and_copied_recovery_when_source_is_recreated() {
        let root = scratch_dir("fs-io-copy-move-source-recreated-before-restore");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceRecreatedBeforeRestore {
            source: source.clone(),
            destination: destination.clone(),
            temporary: None,
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        let tombstone = hooks.tombstone.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&temporary.display().to_string()));
        assert!(error.message.contains(&tombstone.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"external source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
        assert_eq!(fs::read(&temporary).unwrap(), b"captured source");
        assert_eq!(fs::read(&tombstone).unwrap(), b"captured source");
    }

    #[test]
    fn copy_move_reports_a_source_swap_after_restore_without_claiming_a_tombstone() {
        let root = scratch_dir("fs-io-copy-move-source-swap-after-restore");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceSwapAfterRestore {
            destination: destination.clone(),
            temporary: None,
            tombstone: None,
        };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        let tombstone = hooks.tombstone.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains("committed source restoration"));
        assert!(error.message.contains(&source.display().to_string()));
        assert!(error.message.contains(&destination.display().to_string()));
        assert!(error.message.contains(&temporary.display().to_string()));
        assert!(!error.message.contains(&tombstone.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"external source");
        assert_eq!(fs::read(&destination).unwrap(), b"external destination");
        assert_eq!(fs::read(&temporary).unwrap(), b"captured source");
        assert!(!tombstone.exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn copy_move_retains_a_captured_temporary_when_the_source_changes_before_staging() {
        let root = scratch_dir("fs-io-copy-move-source-swap");
        let source = root.join("source");
        let destination = root.join("destination");
        fs::write(&source, b"captured source").unwrap();
        let policy = copy_fallback_policy(&root);
        let mut hooks = SourceSwapBeforeStage { temporary: None };

        let error =
            copy_move_no_overwrite_bound_with_hooks(&policy, &source, &destination, &mut hooks)
                .unwrap_err();

        let temporary = hooks.temporary.unwrap();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(error.message.contains(&temporary.display().to_string()));
        assert_eq!(fs::read(&source).unwrap(), b"external source");
        assert!(!destination.exists());
        assert_eq!(fs::read(&temporary).unwrap(), b"captured source");
    }

    /// `std::fs` drops the dots and spaces that end a Windows name. A file
    /// created with them is out of reach for every program that opens it by
    /// its normal path.
    #[cfg(windows)]
    #[test]
    fn unrestricted_writes_drop_the_dots_and_spaces_that_end_a_name() {
        let root = scratch_dir("fs-windows-trailing-name");
        let policy = unrestricted();
        for name in ["dots...", "spaces  ", "mixed. ."] {
            let path = root.join(name);
            let reachable = OsString::from(name.trim_end_matches(['.', ' ']));
            create_new(&policy, &path, b"created").unwrap();
            assert_eq!(entry_names(&root), [reachable.as_os_str()], "name {name:?}");

            let error = create_new(&policy, &path, b"again").unwrap_err();
            assert_eq!(detail_flag(&error, "alreadyExists"), Some(true), "{name:?}");
            write_atomic(&policy, &path, b"replaced", false).unwrap();
            assert_eq!(fs::read(root.join(&reachable)).unwrap(), b"replaced");
            assert_eq!(entry_names(&root), [reachable.as_os_str()], "name {name:?}");

            write_atomic_if_unchanged(&policy, &path, b"replaced", b"edited").unwrap();
            assert_eq!(entry_names(&root), [reachable.as_os_str()], "name {name:?}");
            move_no_overwrite(&policy, &path, &root.join(format!("moved-{name}"))).unwrap();
            let moved = format!("moved-{}", reachable.display());
            assert_eq!(
                entry_names(&root),
                [std::ffi::OsStr::new(&moved)],
                "name {name:?}"
            );
            assert_eq!(fs::read(root.join(&moved)).unwrap(), b"edited");
            fs::remove_file(root.join(&moved)).unwrap();
        }
    }

    fn write_atomic(
        policy: &CompiledPolicy,
        path: &Path,
        bytes: &[u8],
        exclusive: bool,
    ) -> Result<f64, RemoteError> {
        if exclusive {
            return create_new(policy, path, bytes);
        }
        let sha256 = fs::read(path).ok().map(|content| sha256_hex(&content));
        restore(policy, path, Payload::Bytes(bytes), as_current(&sha256))
    }

    fn write_atomic_stream(
        policy: &CompiledPolicy,
        path: &Path,
        source: &mut File,
        sha256: &str,
    ) -> Result<f64, RemoteError> {
        let content = Payload::Stream { source, sha256 };
        let current = fs::read(path).ok().map(|content| sha256_hex(&content));
        restore(policy, path, content, as_current(&current))
    }

    fn as_current(sha256: &Option<String>) -> CurrentContent<'_> {
        match sha256 {
            Some(sha256) => CurrentContent::Sha256(sha256),
            None => CurrentContent::Absent,
        }
    }

    /// Both write lanes: no policy at all, and one confined to `root`.
    fn write_policies(root: &Path) -> [(&'static str, CompiledPolicy); 2] {
        [
            ("unrestricted", unrestricted()),
            ("restricted", copy_fallback_policy(root)),
        ]
    }

    fn entry_names(directory: &Path) -> Vec<OsString> {
        let mut names: Vec<_> = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn atomic_replacement_and_exclusive_creation_preserve_contents() {
        let dir = scratch_dir("fs-io-write");
        let path = dir.join("parent/file");
        let policy = unrestricted();
        assert!(
            write_atomic(&policy, &path, b"first", true)
                .unwrap()
                .is_finite()
        );
        assert!(write_atomic(&policy, &path, b"other", true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"first");
        write_atomic(&policy, &path, b"second", false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn reading_a_directory_names_it_as_not_a_regular_file_on_every_host() {
        let root = scratch_dir("fs-io-read-directory");
        let directory = root.join("directory");
        fs::create_dir(&directory).unwrap();
        let restricted = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let expected = format!(
            "Cannot read \"{}\": it is not a regular file.",
            directory.display()
        );

        for (label, policy) in [("unrestricted", unrestricted()), ("restricted", restricted)] {
            let error = read(&policy, &directory, 1024, &CancellationToken::new())
                .expect_err("a directory is not readable as a file");
            assert_eq!(
                error.message, expected,
                "{label} policy: expected the regular-file refusal | received: {:?}",
                error.message
            );
        }
    }

    #[test]
    fn creating_over_a_directory_reports_an_occupied_path_on_every_host() {
        let root = scratch_dir("fs-io-create-over-directory");
        let directory = root.join("directory");
        fs::create_dir(&directory).unwrap();
        let restricted = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        for (label, policy) in [("unrestricted", unrestricted()), ("restricted", restricted)] {
            let error = create_new(&policy, &directory, b"content")
                .expect_err("an exclusive create must not replace a directory");
            let already_exists = error
                .details
                .as_ref()
                .and_then(|details| details.get("alreadyExists"))
                .cloned();
            assert_eq!(
                already_exists,
                Some(serde_json::Value::Bool(true)),
                "{label} policy: expected alreadyExists: true | received: {already_exists:?} ({:?})",
                error.message
            );
            assert!(
                directory.is_dir(),
                "{label} policy: the directory must survive"
            );
        }
    }

    #[test]
    fn a_file_deleted_by_content_can_be_recreated_with_its_permissions() {
        let root = scratch_dir("fs-io-delete-holding");
        let path = root.join("file");
        fs::write(&path, b"before").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        for (_, policy) in write_policies(&root) {
            let error = delete_holding(&policy, &path, &sha256_hex(b"other"))
                .expect_err("other content stays");
            assert!(is_destination_conflict(&error), "received {error:?}");
            let permissions = delete_holding(&policy, &path, &sha256_hex(b"before")).unwrap();
            let error = delete_holding(&policy, &path, &sha256_hex(b"before"))
                .expect_err("a file that is gone is refused");
            assert!(is_not_found(&error), "received {error:?}");

            recreate(&policy, &path, b"before", permissions.clone()).unwrap();
            assert_eq!(fs::read(&path).unwrap(), b"before");
            assert_eq!(fs::metadata(&path).unwrap().permissions(), permissions);
            assert_writable(&policy, &path).unwrap();
        }
    }

    #[test]
    fn restricted_file_classification_excludes_directories_and_missing_paths() {
        let root = scratch_dir("fs-io-path-is-file");
        let file = root.join("file");
        let directory = root.join("directory");
        fs::write(&file, b"content").unwrap();
        fs::create_dir(&directory).unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        assert!(path_is_file(&policy, &file).unwrap());
        assert!(!path_is_file(&policy, &directory).unwrap());
        assert!(!path_is_file(&policy, &root.join("missing")).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn restricted_overwrite_probe_refuses_a_leaf_swapped_to_a_symlink_or_fifo() {
        use std::os::unix::fs::symlink;

        let root = scratch_dir("fs-io-overwrite-probe-swap");
        let path = root.join("file");
        let outside = root.join("outside");
        std::fs::write(&path, b"inside").unwrap();
        std::fs::write(&outside, b"outside").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let parent = capability::verified_parent(&policy, &path, false).unwrap();
        let error = inspect_destination_bound_after_metadata(&parent, &path, || {
            std::fs::remove_file(&path).unwrap();
            symlink(&outside, &path).unwrap();
        })
        .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert_eq!(std::fs::read(&outside).unwrap(), b"outside");

        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"inside").unwrap();
        let parent = capability::verified_parent(&policy, &path, false).unwrap();
        let started = std::time::Instant::now();
        let error = inspect_destination_bound_after_metadata(&parent, &path, || {
            std::fs::remove_file(&path).unwrap();
            nix::unistd::mkfifo(
                &path,
                nix::sys::stat::Mode::S_IRUSR | nix::sys::stat::Mode::S_IWUSR,
            )
            .unwrap();
        })
        .unwrap_err();
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[test]
    fn restricted_move_atomically_publishes_a_verified_destination() {
        let root = scratch_dir("fs-io-restricted-atomic-move");
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::write(&source, b"content").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let committed_hash = move_no_overwrite(&policy, &source, &destination).unwrap();

        assert!(!source.exists());
        assert_eq!(std::fs::read(&destination).unwrap(), b"content");
        assert!(
            committed_hash == sha256_hex(b"content"),
            "expected the verified destination hash: {} | received: {committed_hash}",
            sha256_hex(b"content")
        );
    }

    #[test]
    fn restricted_move_reports_an_owned_destination_that_fails_hash_verification() {
        let root = scratch_dir("fs-io-move-source-revalidation");
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::write(&source, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let error = move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            None,
            &NATIVE_NO_REPLACE,
            || std::fs::write(&source, b"after").unwrap(),
            || {},
        )
        .unwrap_err();
        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        #[cfg(windows)]
        {
            assert_eq!(std::fs::read(&source).unwrap(), b"after");
            assert!(!destination.exists());
        }
        #[cfg(not(windows))]
        {
            assert!(!source.exists());
            assert_eq!(std::fs::read(&destination).unwrap(), b"after");
        }
    }

    #[test]
    fn restricted_move_reports_the_destination_when_the_source_is_swapped_before_commit() {
        let root = scratch_dir("fs-io-move-destination-replacement");
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::write(&source, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let result = move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            None,
            &NATIVE_NO_REPLACE,
            || {
                std::fs::remove_file(&source).unwrap();
                std::fs::write(&source, b"external replacement").unwrap();
            },
            || {},
        );

        #[cfg(windows)]
        {
            // Windows cannot rename the unlinked source handle. It reports an
            // indeterminate failure instead of moving the external replacement.
            let error = result.unwrap_err();
            assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
            assert_eq!(std::fs::read(&source).unwrap(), b"external replacement");
            assert!(!destination.exists());
        }
        #[cfg(not(windows))]
        {
            let error = result.unwrap_err();
            assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
            assert!(!source.exists());
            assert_eq!(
                std::fs::read(&destination).unwrap(),
                b"external replacement"
            );
        }
    }

    #[test]
    fn restricted_move_leaves_a_replaced_destination_for_manual_recovery() {
        let root = scratch_dir("fs-io-move-destination-verification");
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::write(&source, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let error = move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            None,
            &NATIVE_NO_REPLACE,
            || {},
            || {
                std::fs::remove_file(&destination).unwrap();
                std::fs::write(&destination, b"external replacement").unwrap();
            },
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(!source.exists());
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"external replacement"
        );
    }

    #[test]
    fn restricted_move_never_rolls_back_a_replacement_after_owned_content_changes() {
        let root = scratch_dir("fs-io-move-changed-then-replaced");
        let source = root.join("source");
        let destination = root.join("destination");
        std::fs::write(&source, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let error = move_no_overwrite_bound_with_hooks(
            &policy,
            &source,
            &destination,
            None,
            &NATIVE_NO_REPLACE,
            || {},
            || {
                std::fs::write(&destination, b"changed owned inode").unwrap();
                std::fs::remove_file(&destination).unwrap();
                std::fs::write(&destination, b"external replacement").unwrap();
            },
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert!(!source.exists());
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            b"external replacement"
        );
    }

    #[test]
    fn restricted_replacement_refuses_a_temp_name_replaced_before_publication() {
        let root = scratch_dir("fs-io-temp-replacement");
        let path = root.join("file");
        std::fs::write(&path, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = capability::verified_parent(&policy, &path, true).unwrap();

        let error = parent
            .with_parent(|dir, leaf| {
                let temp = temporary_name()?;
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &path,
                    &temp,
                    Replacement {
                        bytes: Payload::Bytes(b"ours"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::Content,
                    },
                    |phase, temp| {
                        if phase == ReplacementHookPhase::Prepared {
                            let temp = root.join(temp);
                            std::fs::remove_file(&temp).unwrap();
                            std::fs::write(&temp, b"external temporary").unwrap();
                        }
                    },
                )
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
        assert!(std::fs::read_dir(&root)
            .unwrap()
            .any(|entry| std::fs::read(entry.unwrap().path()).unwrap() == b"external temporary"));
    }

    #[test]
    fn restricted_replacement_reports_a_temp_modified_at_publication() {
        let root = scratch_dir("fs-io-temp-publication-mutation");
        let path = root.join("file");
        std::fs::write(&path, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = capability::verified_parent(&policy, &path, true).unwrap();

        let error = parent
            .with_parent(|dir, leaf| {
                let temp = temporary_name()?;
                let swapped_temp = root.join(&temp);
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &path,
                    &temp,
                    Replacement {
                        bytes: Payload::Bytes(b"ours"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::Content,
                    },
                    |phase, _| {
                        if phase == ReplacementHookPhase::BeforePublish {
                            std::fs::write(&swapped_temp, b"external temporary").unwrap();
                        }
                    },
                )
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["pathsMayHaveChanged"], true);
        assert_eq!(std::fs::read(&path).unwrap(), b"external temporary");
    }

    #[test]
    fn conditional_replacement_preserves_a_destination_changed_before_publication() {
        let root = scratch_dir("fs-io-conditional-replacement");
        let path = root.join("file");
        std::fs::write(&path, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = capability::verified_parent(&policy, &path, false).unwrap();

        let error = parent
            .with_parent(|dir, leaf| {
                let temp = temporary_name()?;
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &path,
                    &temp,
                    Replacement {
                        bytes: Payload::Bytes(b"ours"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::Content,
                    },
                    |phase, _| {
                        if phase == ReplacementHookPhase::BeforePublish {
                            std::fs::remove_file(&path).unwrap();
                            std::fs::write(&path, b"external").unwrap();
                        }
                    },
                )
            })
            .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "file_changed");
        assert_eq!(std::fs::read(&path).unwrap(), b"external");
        let entries = std::fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<Vec<_>>();
        assert_eq!(entries, [OsString::from("file")]);
    }

    #[test]
    fn conditional_replacement_removes_its_temp_when_the_destination_disappears() {
        let root = scratch_dir("fs-io-conditional-replacement-disappears");
        let path = root.join("file");
        std::fs::write(&path, b"before").unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();
        let parent = capability::verified_parent(&policy, &path, false).unwrap();

        let error = parent
            .with_parent(|dir, leaf| {
                let temp = temporary_name()?;
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &path,
                    &temp,
                    Replacement {
                        bytes: Payload::Bytes(b"ours"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::Content,
                    },
                    |phase, _| {
                        if phase == ReplacementHookPhase::BeforePublish {
                            std::fs::remove_file(&path).unwrap();
                        }
                    },
                )
            })
            .unwrap_err();

        assert_eq!(error.code, codes::INTERNAL);
        assert!(!path.exists());
        assert!(std::fs::read_dir(&root).unwrap().next().is_none());
    }

    #[cfg(windows)]
    #[test]
    #[allow(
        unsafe_code,
        reason = "the test inspects the variable-length FILE_RENAME_INFO buffer"
    )]
    fn windows_rename_buffer_uses_a_relative_no_replace_target() {
        use std::os::windows::ffi::OsStrExt as _;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::FILE_RENAME_INFO;

        let header = std::mem::size_of::<FILE_RENAME_INFO>();
        let tail_offset = std::mem::offset_of!(FILE_RENAME_INFO, FileName);
        // On 64-bit Windows the 24-byte header makes "file.txt" fill its `u64`
        // words exactly, while the other two leave padding; the last is also
        // non-ASCII so no UTF-16 unit equals its byte.
        for leaf in ["file.txt", "target.txt", "t\u{fc}rkis-\u{65e5}\u{672c}.txt"] {
            let root = 42_usize as HANDLE;
            let buffer = windows_rename_info(root, Path::new(leaf)).unwrap();
            let expected: Vec<u16> = std::ffi::OsStr::new(leaf).encode_wide().collect();
            let name_bytes = expected.len() * 2;
            let allocated = buffer.storage.len() * std::mem::size_of::<u64>();
            assert_eq!(
                buffer.len() as usize,
                header + name_bytes,
                "expected API buffer length: header + name | leaf: {leaf}",
            );
            assert!(
                allocated >= buffer.len() as usize,
                "expected allocation to cover the API buffer length | allocated: {allocated} | len: {} | leaf: {leaf}",
                buffer.len(),
            );
            let base = buffer.storage.as_ptr();
            let info = base.cast::<FILE_RENAME_INFO>();
            // SAFETY: `windows_rename_info` returned zero-initialized `u64`
            // storage, aligned for FILE_RENAME_INFO. Header fields are read
            // through raw place expressions. The tail is addressed from the
            // allocation base by byte offset, independently of production's
            // field projection, and `tail_offset + name_bytes <= buffer.len()
            // <= allocated` was asserted above. `base` derives from the whole
            // `Vec`, so no reference narrows it to the one-element array.
            unsafe {
                assert!(!(*info).Anonymous.ReplaceIfExists);
                assert_eq!((*info).RootDirectory, root);
                assert_eq!((*info).FileNameLength as usize, name_bytes);
                let tail = base.cast::<u8>().add(tail_offset).cast::<u16>();
                assert_eq!(
                    tail,
                    rename_info_tail(info.cast_mut()),
                    "expected rename_info_tail at offset_of!(FileName) | leaf: {leaf}",
                );
                assert_eq!(std::slice::from_raw_parts(tail, expected.len()), expected);
                // Bytes past the name were never written, so the zero fill stays.
                let after = base.cast::<u8>().add(tail_offset + name_bytes);
                let padding =
                    std::slice::from_raw_parts(after, allocated - tail_offset - name_bytes);
                assert!(padding.iter().all(|byte| *byte == 0));
            }
        }
        let root = 42_usize as HANDLE;
        assert!(windows_rename_info(root, Path::new("nested/target.txt")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn restricted_create_conflict_reports_the_symlink_target() {
        use std::os::unix::fs::symlink;

        let root = scratch_dir("fs-io-create-symlink-diagnostic");
        let target = root.join("target");
        let link = root.join("link");
        std::fs::write(&target, b"target").unwrap();
        symlink(&target, &link).unwrap();
        let policy = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        let error = create_conflict_error(&policy, &link, "link");
        assert!(
            error
                .message
                .contains(&format!("to \"{}\"", target.display()))
        );
        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[test]
    fn missing_files_keep_path_access_errors_for_restricted_and_unrestricted_policies() {
        let root = scratch_dir("fs-io-missing-path-access");
        let missing = root.join("missing");
        let restricted = PathPolicy {
            allowed_roots: vec![root.to_path_buf()],
            ..PathPolicy::default()
        }
        .compile()
        .unwrap();

        for (scope, policy) in [("restricted", restricted), ("unrestricted", unrestricted())] {
            for (operation, error) in [
                (
                    "read",
                    read(&policy, &missing, 1024, &CancellationToken::new()).unwrap_err(),
                ),
                ("hash", hash_file(&policy, &missing).unwrap_err()),
                (
                    "regular",
                    assert_regular(&policy, &missing, "delete").unwrap_err(),
                ),
            ] {
                assert_eq!(
                    error
                        .details
                        .as_ref()
                        .and_then(|details| details.get("kind")),
                    Some(&serde_json::json!("path_access")),
                    "{scope} {operation}: {error:?}"
                );
                assert!(
                    error.message.starts_with("File not found:"),
                    "{scope} {operation}: {error:?}"
                );
            }
        }
    }

    #[test]
    fn failed_publication_removes_only_the_temporary_file_it_created() {
        let root = scratch_dir("fs-replacement-cleanup");
        let destination = root.join("destination");
        let temp = OsString::from("temporary");

        for (label, policy) in write_policies(&root) {
            let publish = || {
                with_write_parent(&policy, &destination, |dir, leaf| {
                    let replacement = Replacement {
                        bytes: Payload::Bytes(b"ours"),
                        mode: None,
                        destination: Destination::Absent(&NATIVE_NO_REPLACE),
                        reread: Reread::for_policy(&policy),
                    };
                    write_replacement_in(dir, leaf, &destination, &temp, replacement)
                })
                .expect_err("neither an occupied temporary nor a directory can be written")
            };
            fs::write(root.join(&temp), b"another writer").unwrap();
            publish();
            assert_eq!(
                fs::read(root.join(&temp)).unwrap(),
                b"another writer",
                "{label} policy"
            );
            fs::remove_file(root.join(&temp)).unwrap();

            fs::create_dir(&destination).unwrap();
            let error = publish();
            assert_eq!(
                entry_names(&root),
                ["destination"],
                "{label} policy: expected the unpublished temporary to be removed | received: {error:?}"
            );
            assert!(destination.is_dir(), "{label} policy");
            assert_eq!(
                detail_flag(&error, "pathsMayHaveChanged"),
                None,
                "{label} policy: nothing changed on disk | received: {error:?}"
            );
            fs::remove_dir(&destination).unwrap();
        }
    }

    #[test]
    fn failed_write_keeps_a_temporary_name_taken_over_by_another_writer() {
        let root = scratch_dir("fs-replacement-foreign-temporary");
        let source_path = root.join("source");
        let destination = root.join("destination");
        let temp = OsString::from("temporary");
        fs::write(&source_path, b"changed after verification").unwrap();

        for (label, policy) in write_policies(&root) {
            let mut source = File::open(&source_path).unwrap();
            let error = with_write_parent(&policy, &destination, |dir, leaf| {
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &destination,
                    &temp,
                    Replacement {
                        bytes: Payload::Stream {
                            source: &mut source,
                            sha256: "the verified digest",
                        },
                        mode: None,
                        destination: Destination::Absent(&NATIVE_NO_REPLACE),
                        reread: Reread::for_policy(&policy),
                    },
                    |phase, temp| {
                        if phase == ReplacementHookPhase::BeforeWrite {
                            fs::remove_file(root.join(temp)).unwrap();
                            fs::write(root.join(temp), b"another writer").unwrap();
                        }
                    },
                )
            })
            .expect_err("a stream that misses its digest is never published");

            assert_eq!(
                fs::read(root.join(&temp)).unwrap(),
                b"another writer",
                "{label} policy"
            );
            assert_eq!(
                detail_flag(&error, "pathsMayHaveChanged"),
                Some(true),
                "{label} policy | received: {error:?}"
            );
            assert!(!destination.exists(), "{label} policy");
            fs::remove_file(root.join(&temp)).unwrap();
        }
    }

    /// A process killed while it writes leaves what a reader sees meanwhile.
    #[test]
    fn create_never_shows_a_partial_file_under_its_final_name() {
        let root = scratch_dir("fs-create-partial");
        let content = vec![b'x'; 64 * 1024 * 1024];

        for (label, policy) in write_policies(&root) {
            let path = root.join(label);
            std::thread::scope(|scope| {
                let create = scope.spawn(|| create_new(&policy, &path, &content));
                let first_seen = loop {
                    if let Ok(metadata) = fs::metadata(&path) {
                        break metadata.len();
                    }
                    assert!(
                        !create.is_finished() || path.exists(),
                        "{label} policy: expected a file | received: nothing"
                    );
                };
                create.join().unwrap().unwrap();
                assert_eq!(
                    first_seen,
                    content.len() as u64,
                    "{label} policy: expected the whole file as soon as its name exists | received: {first_seen} bytes"
                );
            });
        }
    }

    #[test]
    fn create_refuses_a_taken_name_with_the_error_of_an_exclusive_open() {
        let root = scratch_dir("fs-create-taken");
        let path = root.join("taken");
        fs::write(&path, b"existing").unwrap();
        let expected = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap_err();

        for (label, policy) in write_policies(&root) {
            for error in [
                create_new(&policy, &path, b"created").unwrap_err(),
                write_atomic(&policy, &path, b"created", true).unwrap_err(),
            ] {
                assert_eq!(error.message, expected.to_string(), "{label} policy");
                assert_eq!(detail_flag(&error, "alreadyExists"), Some(true));
            }
            assert_eq!(fs::read(&path).unwrap(), b"existing", "{label} policy");
            assert_eq!(entry_names(&root), ["taken"], "{label} policy");
        }
    }

    /// Every way to publish a new file, against a free name and against one
    /// that another writer took after the content was written.
    #[test]
    fn every_create_publication_leaves_one_file_and_never_overwrites() {
        fn no_rename(_: &Dir, _: &Path, _: &Dir, _: &Path, _: &File) -> std::io::Result<()> {
            Err(std::io::Error::from(std::io::ErrorKind::InvalidInput))
        }
        fn no_link(_: &Dir, _: &Path, _: &Dir, _: &Path) -> std::io::Result<()> {
            Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
        }
        let by_link = NoReplacePublication {
            rename: no_rename,
            ..NATIVE_NO_REPLACE
        };
        let by_exclusive_create = NoReplacePublication {
            rename: no_rename,
            link: no_link,
            ..NATIVE_NO_REPLACE
        };
        let root = scratch_dir("fs-create-publication");
        let source_path = root.join("source");
        fs::write(&source_path, b"created").unwrap();
        let path = root.join("directory").join("file");

        for (label, publication) in [
            ("rename", &NATIVE_NO_REPLACE),
            ("link", &by_link),
            ("exclusive create", &by_exclusive_create),
        ] {
            for taken in [false, true] {
                let mut source = File::open(&source_path).unwrap();
                let result = with_write_parent(&unrestricted(), &path, |dir, leaf| {
                    write_replacement_in_with_hook(
                        dir,
                        leaf,
                        &path,
                        &temporary_name()?,
                        Replacement {
                            bytes: Payload::Stream {
                                source: &mut source,
                                sha256: &sha256_hex(b"created"),
                            },
                            mode: None,
                            destination: Destination::Absent(publication),
                            reread: Reread::Nothing,
                        },
                        |phase, _| {
                            if taken && phase == ReplacementHookPhase::BeforePublish {
                                fs::write(&path, b"another writer").unwrap();
                            }
                        },
                    )
                });

                if taken {
                    let error = result.expect_err("a taken name is never overwritten");
                    assert_eq!(
                        detail_flag(&error, "alreadyExists"),
                        Some(true),
                        "{label} | received: {error:?}"
                    );
                    assert_eq!(fs::read(&path).unwrap(), b"another writer", "{label}");
                } else {
                    let modified = result.unwrap_or_else(|error| panic!("{label}: {error:?}"));
                    assert_eq!(fs::read(&path).unwrap(), b"created", "{label}");
                    assert_eq!(modified, mtime(&fs::metadata(&path).unwrap()), "{label}");
                }
                assert_eq!(entry_names(path.parent().unwrap()), ["file"], "{label}");
                fs::remove_dir_all(path.parent().unwrap()).unwrap();
            }
        }
    }

    #[test]
    fn a_temporary_that_stays_after_a_create_is_reported() {
        let by_exclusive_create = NoReplacePublication {
            link: |dir, temp, _, _| {
                dir.remove_file(temp)?;
                dir.write(temp, b"another writer")?;
                unsupported()
            },
            ..RECORDED_BY_LINK
        };

        for (label, publication) in [
            ("link", RECORDED_BY_LINK_THAT_STAYS),
            ("exclusive create", by_exclusive_create),
        ] {
            let root = scratch_dir("fs-create-leftover");
            let path = root.join("file");
            with_write_parent(&unrestricted(), &path, |dir, leaf| {
                let replacement = Replacement {
                    bytes: Payload::Bytes(b"created"),
                    mode: None,
                    destination: Destination::Absent(&publication),
                    reread: Reread::Nothing,
                };
                write_replacement_in(dir, leaf, &path, &OsString::from("temp"), replacement)
            })
            .unwrap_or_else(|error| panic!("{label}: {error:?}"));

            assert_eq!(fs::read(&path).unwrap(), b"created", "{label}");
            assert_eq!(fs::read(root.join("temp")).unwrap(), b"another writer");
            assert_eq!(
                WARNINGS.take(),
                [format!(
                    "created \"{}\", but could not remove its temporary \"{}\"",
                    path.display(),
                    root.join("temp").display()
                )],
                "{label}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn created_file_gets_the_mode_the_umask_allows() {
        use std::os::unix::fs::PermissionsExt as _;

        let root = scratch_dir("fs-create-mode");
        let expected = default_creation_mode(&root.join("default"));
        create_new(&unrestricted(), &root.join("created"), b"content").unwrap();
        let mode = fs::metadata(root.join("created"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, expected, "expected {expected:o} | received: {mode:o}");
    }

    /// What an editor can do to a file while Mango works on it.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Save {
        Nothing,
        InPlace,
        RenamedOver,
        Removed,
    }

    impl Save {
        const ALL: [Self; 4] = [
            Self::Nothing,
            Self::InPlace,
            Self::RenamedOver,
            Self::Removed,
        ];

        fn run(self, path: &Path) {
            match self {
                Self::Nothing => {}
                Self::InPlace => fs::write(path, b"saved in place").unwrap(),
                Self::RenamedOver => {
                    // As long and as old as the file it replaces, so only the
                    // identity tells them apart.
                    let modified = fs::metadata(path).unwrap().modified().unwrap();
                    let written = path.with_extension("editor");
                    fs::write(&written, b"saved").unwrap();
                    let file = OpenOptions::new().write(true).open(&written).unwrap();
                    file.set_modified(modified).unwrap();
                    drop(file);
                    fs::rename(written, path).unwrap();
                }
                Self::Removed => fs::remove_file(path).unwrap(),
            }
        }

        /// What has to be left where Mango would put `ours`, or nothing.
        fn leaves(self, ours: Option<&[u8]>) -> Option<&[u8]> {
            match self {
                Self::Nothing => ours,
                Self::InPlace => Some(b"saved in place"),
                Self::RenamedOver => Some(b"saved"),
                Self::Removed => None,
            }
        }
    }

    /// Writing the temporary of a large restore takes seconds, and so does
    /// hashing the destination after that. A save during either is kept.
    #[test]
    fn restore_keeps_a_destination_saved_while_it_wrote_or_hashed() {
        let root = scratch_dir("fs-restore-destination-saved");
        let destination = root.join("destination");
        let expected = sha256_hex(b"older");

        for (label, policy) in write_policies(&root) {
            for during in [
                ReplacementHookPhase::BeforePublish,
                ReplacementHookPhase::DestinationHashed,
            ] {
                for save in Save::ALL {
                    fs::write(&destination, b"older").unwrap();
                    let result = with_write_parent(&policy, &destination, |dir, leaf| {
                        write_replacement_in_with_hook(
                            dir,
                            leaf,
                            &destination,
                            &temporary_name()?,
                            Replacement {
                                bytes: Payload::Bytes(b"restored"),
                                mode: None,
                                destination: Destination::Holding(&expected),
                                reread: Reread::for_policy(&policy),
                            },
                            |phase, _| {
                                if phase == during {
                                    save.run(&destination);
                                }
                            },
                        )
                    });

                    let case = format!("{label} policy, {save:?}");
                    let left = save.leaves(Some(b"restored"));
                    assert_eq!(fs::read(&destination).ok().as_deref(), left, "{case}");
                    assert_eq!(entry_names(&root).len(), usize::from(left.is_some()));
                    match result {
                        Ok(_) => assert_eq!(save, Save::Nothing, "{case}"),
                        Err(error) => assert!(
                            save != Save::Nothing && is_destination_conflict(&error),
                            "{case}: expected a conflict | received: {error:?}"
                        ),
                    }
                }
            }
            fs::remove_file(&destination).ok();
        }
    }

    /// An editor saves while the file to delete is hashed, or after the check
    /// that follows.
    #[test]
    fn delete_keeps_a_file_saved_while_it_was_checked() {
        let root = scratch_dir("fs-delete-saved");
        let path = root.join("created");
        let expected = sha256_hex(b"older");

        for (label, policy) in write_policies(&root) {
            for during in [RemovalHookPhase::Hashed, RemovalHookPhase::Checked] {
                for save in Save::ALL {
                    fs::write(&path, b"older").unwrap();
                    let result = delete_current_with_hook(
                        &policy,
                        &path,
                        &expected,
                        &NATIVE_NO_REPLACE,
                        |phase| {
                            if phase == during {
                                save.run(&path);
                            }
                        },
                    );

                    let case = format!("{label} policy, {save:?}");
                    let left = save.leaves(None);
                    assert_eq!(fs::read(&path).ok().as_deref(), left, "{case}");
                    assert_eq!(entry_names(&root).len(), usize::from(left.is_some()));
                    match result {
                        Ok(()) => assert_eq!(left, None, "{case}"),
                        Err(error) => assert!(
                            left.is_some() && is_destination_conflict(&error),
                            "{case}: expected a conflict | received: {error:?}"
                        ),
                    }
                }
            }
            fs::remove_file(&path).ok();
        }
    }

    /// exFAT gives a file a new identity with a new name. Its content still
    /// shows that it is the one to delete.
    #[test]
    fn delete_accepts_the_same_content_under_another_identity() {
        let root = scratch_dir("fs-delete-identity");
        let path = root.join("created");
        for (label, policy) in write_policies(&root) {
            fs::write(&path, b"created").unwrap();
            delete_current_with_hook(
                &policy,
                &path,
                &sha256_hex(b"created"),
                &NATIVE_NO_REPLACE,
                |phase| {
                    if phase == RemovalHookPhase::Checked {
                        fs::write(root.join("copy"), b"created").unwrap();
                        fs::rename(root.join("copy"), &path).unwrap();
                    }
                },
            )
            .unwrap_or_else(|error| panic!("{label}: {error:?}"));
            assert!(entry_names(&root).is_empty(), "{label}");
        }
    }

    /// The same for a replacement: what counts is the content at its name.
    #[test]
    fn replacement_accepts_its_content_under_another_identity() {
        let root = scratch_dir("fs-replacement-identity");
        let destination = root.join("destination");
        for (label, policy) in write_policies(&root) {
            fs::write(&destination, b"before").unwrap();
            with_write_parent(&policy, &destination, |dir, leaf| {
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &destination,
                    &temporary_name()?,
                    Replacement {
                        bytes: Payload::Bytes(b"after"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::for_policy(&policy),
                    },
                    |phase, _| {
                        if phase == ReplacementHookPhase::Published {
                            fs::copy(&destination, root.join("copy")).unwrap();
                            fs::rename(root.join("copy"), &destination).unwrap();
                        }
                    },
                )
            })
            .unwrap_or_else(|error| panic!("{label}: {error:?}"));
            assert_eq!(fs::read(&destination).unwrap(), b"after", "{label}");
        }
    }

    #[test]
    fn delete_leaves_other_content_and_accepts_a_missing_file() {
        let root = scratch_dir("fs-delete-current");
        let path = root.join("file");
        let gone = root.join("missing").join("file");
        let expected = sha256_hex(b"created");
        for (label, policy) in write_policies(&root) {
            fs::write(&path, b"saved").unwrap();
            let error = delete_current(&policy, &path, &expected).expect_err("other content stays");
            assert!(is_destination_conflict(&error), "{label}: {error:?}");
            assert_eq!(fs::read(&path).unwrap(), b"saved", "{label}");

            fs::remove_file(&path).unwrap();
            for missing in [&path, &gone] {
                delete_current(&policy, missing, &expected)
                    .unwrap_or_else(|error| panic!("{label}: {error:?}"));
            }
        }
    }

    thread_local! {
        static WARNINGS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    fn unsupported() -> std::io::Result<()> {
        Err(std::io::ErrorKind::Unsupported.into())
    }

    /// [`NATIVE_NO_REPLACE`], keeping what it would write to the runtime log in
    /// `WARNINGS`.
    const RECORDED: NoReplacePublication = NoReplacePublication {
        warn: |message| WARNINGS.with_borrow_mut(|warnings| warnings.push(message.to_owned())),
        ..NATIVE_NO_REPLACE
    };

    const RECORDED_BY_LINK: NoReplacePublication = NoReplacePublication {
        rename: |_, _, _, _, _| unsupported(),
        ..RECORDED
    };

    /// Links, and then has another writer take the old name.
    const RECORDED_BY_LINK_THAT_STAYS: NoReplacePublication = NoReplacePublication {
        link: |dir, from, to_dir, to| {
            capability::link_child(dir, from, to_dir, to)?;
            dir.remove_file(from)?;
            dir.write(from, b"another writer")
        },
        ..RECORDED_BY_LINK
    };

    const RECORDED_WITHOUT_NO_REPLACE: NoReplacePublication = NoReplacePublication {
        link: |_, _, _, _| unsupported(),
        ..RECORDED_BY_LINK
    };

    /// A save that took the name over goes back, whatever the file system
    /// offers for that.
    #[test]
    fn a_save_over_a_deleted_file_goes_back_on_every_file_system() {
        for (label, publication) in [
            ("rename", RECORDED),
            ("link", RECORDED_BY_LINK),
            ("neither", RECORDED_WITHOUT_NO_REPLACE),
        ] {
            let root = scratch_dir("fs-delete-put-back");
            let path = root.join("file");
            fs::write(&path, b"older").unwrap();
            let error = delete_current_with_hook(
                &unrestricted(),
                &path,
                &sha256_hex(b"older"),
                &publication,
                |phase| {
                    if phase == RemovalHookPhase::Checked {
                        Save::RenamedOver.run(&path);
                    }
                },
            )
            .expect_err("a save is a conflict");

            assert!(is_destination_conflict(&error), "{label}: {error:?}");
            assert_eq!(fs::read(&path).unwrap(), b"saved", "{label}");
            assert_eq!(entry_names(&root), ["file"], "{label}");
            assert_eq!(WARNINGS.take(), [""; 0], "{label}");
        }
    }

    #[test]
    fn putting_a_file_back_never_replaces_another() {
        for publication in [RECORDED, RECORDED_BY_LINK, RECORDED_WITHOUT_NO_REPLACE] {
            let root = scratch_dir("fs-put-back");
            fs::write(root.join("private"), b"moved away").unwrap();
            fs::write(root.join("file"), b"newer").unwrap();

            let error = put_back_in(&root, &publication).unwrap_err();

            assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(fs::read(root.join("private")).unwrap(), b"moved away");
            assert_eq!(fs::read(root.join("file")).unwrap(), b"newer");
        }
    }

    /// The file has its name again, so this is not a failure to put it back.
    #[test]
    fn a_file_put_back_with_a_second_name_left_is_only_logged() {
        let root = scratch_dir("fs-put-back-second-name");
        fs::write(root.join("private"), b"moved away").unwrap();

        put_back_in(&root, &RECORDED_BY_LINK_THAT_STAYS).unwrap();

        assert_eq!(fs::read(root.join("file")).unwrap(), b"moved away");
        assert_eq!(
            WARNINGS.take(),
            [format!(
                "put \"{}\" back, but could not remove its other name \"{}\"",
                root.join("file").display(),
                root.join("private").display()
            )]
        );
    }

    #[test]
    fn a_file_that_cannot_go_back_is_logged_with_both_names() {
        const TAKEN_BEFORE_IT_GOES_BACK: NoReplacePublication = NoReplacePublication {
            rename: |_, _, dir, to, _| {
                dir.write(to, b"newer still")?;
                Err(std::io::ErrorKind::AlreadyExists.into())
            },
            ..RECORDED
        };
        let root = scratch_dir("fs-put-back-taken");
        let path = root.join("file");
        fs::write(&path, b"older").unwrap();

        let error = delete_current_with_hook(
            &unrestricted(),
            &path,
            &sha256_hex(b"older"),
            &TAKEN_BEFORE_IT_GOES_BACK,
            |phase| {
                if phase == RemovalHookPhase::Checked {
                    Save::RenamedOver.run(&path);
                }
            },
        )
        .unwrap_err();

        assert_eq!(fs::read(&path).unwrap(), b"newer still");
        let names = entry_names(&root);
        let private = root.join(names.iter().find(|name| *name != "file").unwrap());
        assert_eq!(fs::read(&private).unwrap(), b"saved");
        assert_eq!(WARNINGS.take(), std::slice::from_ref(&error.message));
        for name in [&path, &private] {
            let name = name.display().to_string();
            assert!(
                error.message.contains(&name),
                "expected {name} | received: {error:?}"
            );
        }
        assert_eq!(detail_flag(&error, "pathsMayHaveChanged"), Some(true));
    }

    /// Where no rename refuses a taken name, a move links the new name and then
    /// removes the old one.
    #[test]
    fn a_move_without_a_no_replace_rename_goes_through_a_link() {
        let root = scratch_dir("fs-move-by-link");
        let [from, to] = ["from", "to"].map(|name| root.join("nested").join(name));
        fs::create_dir(root.join("nested")).unwrap();
        for (label, policy) in write_policies(&root) {
            let to = to.with_file_name(format!("to-{label}"));
            let move_by_link = || {
                move_no_overwrite_bound_with_hooks(
                    &policy,
                    &from,
                    &to,
                    None,
                    &RECORDED_BY_LINK,
                    || {},
                    || {},
                )
            };
            fs::write(&from, b"content").unwrap();
            let hash = move_by_link().unwrap_or_else(|error| panic!("{label}: {error:?}"));
            assert_eq!(hash, sha256_hex(b"content"), "{label}");
            assert_eq!(fs::read(&to).unwrap(), b"content", "{label}");
            assert!(!from.exists(), "{label}");

            fs::write(&from, b"second").unwrap();
            let error = move_by_link().expect_err("a taken name is never replaced");
            assert_eq!(detail_flag(&error, "alreadyExists"), Some(true), "{label}");
            assert_eq!(fs::read(&from).unwrap(), b"second", "{label}");
            assert_eq!(fs::read(&to).unwrap(), b"content", "{label}");
        }
    }

    /// Another writer's file has the old name by then, and must stay.
    #[test]
    fn a_move_that_cannot_remove_the_old_name_says_so() {
        let save_before_the_link: fn(&Path) = |from| {
            fs::remove_file(from).unwrap();
            fs::write(from, b"another writer").unwrap();
        };
        for (label, publication, before_commit, moved) in [
            (
                "after the link",
                RECORDED_BY_LINK_THAT_STAYS,
                (|_| {}) as fn(&Path),
                b"content".as_slice(),
            ),
            (
                "before the link",
                RECORDED_BY_LINK,
                save_before_the_link,
                b"another writer",
            ),
        ] {
            let root = scratch_dir("fs-move-both-names");
            let [from, to] = ["from", "to"].map(|name| root.join(name));
            fs::write(&from, b"content").unwrap();

            let error = move_no_overwrite_bound_with_hooks(
                &unrestricted(),
                &from,
                &to,
                None,
                &publication,
                || before_commit(&from),
                || {},
            )
            .unwrap_err();

            let expected = move_both_names_error(&from, &to);
            assert_eq!(error.message, expected.message, "{label}");
            assert_eq!(detail_flag(&error, "pathsMayHaveChanged"), Some(true));
            assert_eq!(fs::read(&to).unwrap(), moved, "{label}");
            assert_eq!(fs::read(&from).unwrap(), b"another writer", "{label}");
        }
    }

    /// On a Windows drive in WSL the new name cannot be opened while a handle
    /// from before the rename is open, and the check that follows would fail.
    #[cfg(target_os = "linux")]
    #[test]
    fn replacement_closes_its_temporary_before_the_rename() {
        let root = scratch_dir("fs-replacement-closed");
        let destination = root.join("destination");
        for (label, policy) in write_policies(&root) {
            fs::write(&destination, b"before").unwrap();
            with_write_parent(&policy, &destination, |dir, leaf| {
                write_replacement_in_with_hook(
                    dir,
                    leaf,
                    &destination,
                    &temporary_name()?,
                    Replacement {
                        bytes: Payload::Bytes(b"after"),
                        mode: None,
                        destination: Destination::Holding(&sha256_hex(b"before")),
                        reread: Reread::for_policy(&policy),
                    },
                    |phase, _| {
                        if phase == ReplacementHookPhase::Published {
                            let open = fs::read_dir("/proc/self/fd").unwrap().any(|fd| {
                                fs::read_link(fd.unwrap().path())
                                    .is_ok_and(|target| target == *destination)
                            });
                            assert!(!open, "{label} policy: the renamed file is still open");
                        }
                    },
                )
            })
            .unwrap();
        }
    }

    fn put_back_in(root: &Path, publication: &NoReplacePublication) -> std::io::Result<()> {
        let path = root.join("file");
        with_write_parent(&unrestricted(), &path, |dir, leaf| {
            Ok(put_back(
                dir,
                Path::new("private"),
                leaf,
                &path,
                publication,
            ))
        })
        .unwrap()
    }

    /// A policy never reports content that another process put in place of a
    /// file that should have been absent, however it was published.
    #[test]
    fn confined_restore_of_an_absent_file_checks_what_was_published() {
        let root = scratch_dir("fs-restore-absent-checked");
        let path = root.join("file");
        let policy = copy_fallback_policy(&root);
        let by_link = NoReplacePublication {
            rename: |_, _, _, _, _| Err(std::io::ErrorKind::Unsupported.into()),
            ..NATIVE_NO_REPLACE
        };
        let by_exclusive_create = NoReplacePublication {
            link: |_, _, _, _| Err(std::io::ErrorKind::Unsupported.into()),
            ..by_link
        };
        for (label, publication) in [
            ("rename", NATIVE_NO_REPLACE),
            ("link", by_link),
            ("exclusive create", by_exclusive_create),
        ] {
            for save in [Save::Nothing, Save::InPlace, Save::RenamedOver] {
                let result = with_write_parent(&policy, &path, |dir, leaf| {
                    let replacement = Replacement {
                        bytes: Payload::Bytes(b"restored"),
                        mode: None,
                        destination: Destination::Absent(&publication),
                        reread: Reread::for_policy(&policy),
                    };
                    let temp = temporary_name()?;
                    write_replacement_in_with_hook(
                        dir,
                        leaf,
                        &path,
                        &temp,
                        replacement,
                        |phase, _| {
                            if phase == ReplacementHookPhase::Published {
                                save.run(&path);
                            }
                        },
                    )
                });

                let case = format!("{label}, {save:?}");
                assert_eq!(
                    fs::read(&path).ok().as_deref(),
                    save.leaves(Some(b"restored")),
                    "{case}"
                );
                match result {
                    Ok(modified) => {
                        assert_eq!(save, Save::Nothing, "{case}");
                        assert_eq!(modified, mtime(&fs::metadata(&path).unwrap()), "{case}");
                    }
                    Err(error) => {
                        assert_ne!(save, Save::Nothing, "{case}: {error:?}");
                        assert_eq!(detail_flag(&error, "pathsMayHaveChanged"), Some(true));
                    }
                }
                fs::remove_file(&path).unwrap();
            }
        }
    }

    #[test]
    fn failed_exclusive_create_removes_only_the_file_it_created() {
        let root = scratch_dir("fs-exclusive-cleanup");
        let path = root.join("created");
        let disk_full = || std::io::Error::from(std::io::ErrorKind::StorageFull);

        for (label, policy) in write_policies(&root) {
            let create = |write_content: &dyn Fn(&mut File) -> std::io::Result<()>| {
                with_write_parent(&policy, &path, |dir, leaf| {
                    write_exclusive_in(dir, leaf, &path, create_error, write_content)
                })
                .expect_err("the content write fails")
            };

            let error = create(&|file| {
                file.write_all(b"partial")?;
                Err(disk_full())
            });
            assert!(
                !path.exists(),
                "{label} policy: expected no partial file | received: {error:?}"
            );
            assert_eq!(error.message, disk_full().to_string(), "{label} policy");
            assert_eq!(detail_flag(&error, "alreadyExists"), Some(false));

            let error = create(&|_| {
                fs::remove_file(&path).unwrap();
                fs::write(&path, b"another writer").unwrap();
                Err(disk_full())
            });
            assert_eq!(
                fs::read(&path).unwrap(),
                b"another writer",
                "{label} policy"
            );
            assert_eq!(
                detail_flag(&error, "pathsMayHaveChanged"),
                Some(true),
                "{label} policy | received: {error:?}"
            );
            fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn every_write_names_a_regular_file_that_blocks_its_parent() {
        let root = scratch_dir("fs-write-blocked-parent");
        let blocker = root.join("blocker");
        let source_path = root.join("source");
        let path = blocker.join("nested/file");
        fs::write(&blocker, b"file").unwrap();
        fs::write(&source_path, b"content").unwrap();

        for (label, policy) in write_policies(&root) {
            let mut source = File::open(&source_path).unwrap();
            for (operation, result) in [
                ("create", create_new(&policy, &path, b"content")),
                ("exclusive", write_atomic(&policy, &path, b"content", true)),
                ("replace", write_atomic(&policy, &path, b"content", false)),
                (
                    "stream",
                    write_atomic_stream(&policy, &path, &mut source, &sha256_hex(b"content")),
                ),
            ] {
                let error = result.expect_err("a regular file cannot hold children");
                assert_eq!(
                    detail_str(&error, "notDirectoryParent"),
                    blocker.to_str(),
                    "{label} policy, {operation} | received: {error:?}"
                );
            }
        }
    }

    #[test]
    fn write_parent_refuses_a_path_without_a_filename() {
        let policy = unrestricted();
        let error = with_write_parent(&policy, Path::new("/"), |_, _| Ok(()))
            .expect_err("the filesystem root names no file");
        assert_eq!(
            error.message,
            "Cannot use \"/\" as a filesystem target: it has no filename."
        );
    }

    /// A replacement renames over the file, which Linux allows for a running
    /// executable although it refuses to open one for writing.
    #[cfg(target_os = "linux")]
    #[test]
    fn replacement_restores_a_running_executable_but_not_a_read_only_one() {
        use std::os::unix::fs::PermissionsExt as _;

        let root = scratch_dir("fs-write-running-executable");
        for (label, policy) in write_policies(&root) {
            // A multi-call binary picks its program from this name.
            let program = root.join(label).join("sleep");
            fs::create_dir(program.parent().unwrap()).unwrap();
            fs::copy("/bin/sleep", &program).unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
            let mut running = std::process::Command::new(&program)
                .arg("60")
                .spawn()
                .unwrap();
            let open_error = OpenOptions::new().write(true).open(&program).err();

            fs::set_permissions(&program, fs::Permissions::from_mode(0o555)).unwrap();
            let read_only = write_atomic(&policy, &program, b"refused", false);
            fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
            let writable = write_atomic(&policy, &program, b"restored", false);
            running.kill().unwrap();
            running.wait().unwrap();

            assert_eq!(
                open_error.map(|error| error.kind()),
                Some(std::io::ErrorKind::ExecutableFileBusy),
                "the fixture must be a running executable"
            );
            assert_eq!(
                read_only.expect_err("mode 0555 is not writable").message,
                not_writable_error(&program).message,
                "{label} policy"
            );
            writable.unwrap_or_else(|error| panic!("{label} policy: {error:?}"));
            assert_eq!(fs::read(&program).unwrap(), b"restored", "{label} policy");
            assert_eq!(
                fs::metadata(&program).unwrap().permissions().mode() & 0o777,
                0o755,
                "{label} policy"
            );
        }
    }

    /// Windows' counterpart: another process reads the file without sharing
    /// writing, which stops a write open but not a rename over the name.
    #[cfg(windows)]
    #[test]
    fn replacement_works_while_a_reader_does_not_share_writing() {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};

        let root = scratch_dir("fs-write-reader-without-write-sharing");
        for (label, policy) in write_policies(&root) {
            let path = root.join(label);
            fs::write(&path, b"before").unwrap();
            let _reader = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
                .open(&path)
                .unwrap();
            OpenOptions::new()
                .write(true)
                .open(&path)
                .expect_err("the fixture must refuse a write open");

            write_atomic(&policy, &path, b"replaced", false)
                .unwrap_or_else(|error| panic!("{label} policy: {error:?}"));
            assert_eq!(fs::read(&path).unwrap(), b"replaced", "{label} policy");
        }
    }

    /// A formatter or a watcher may save the file as soon as it appears.
    #[test]
    fn save_right_after_publication_fails_only_a_confined_replacement() {
        let root = scratch_dir("fs-replacement-saved-after-publication");
        let destination = root.join("destination");
        let save_in_place = || fs::write(&destination, b"formatted").unwrap();
        let save_by_rename = || {
            fs::write(root.join("formatter"), b"formatted").unwrap();
            fs::rename(root.join("formatter"), &destination).unwrap();
        };

        for (label, policy) in write_policies(&root) {
            for save in [&save_in_place as &dyn Fn(), &save_by_rename] {
                fs::write(&destination, b"before").unwrap();
                let result = with_write_parent(&policy, &destination, |dir, leaf| {
                    write_replacement_in_with_hook(
                        dir,
                        leaf,
                        &destination,
                        &OsString::from("temporary"),
                        Replacement {
                            bytes: Payload::Bytes(b"restored"),
                            mode: None,
                            destination: Destination::Holding(&sha256_hex(b"before")),
                            reread: Reread::for_policy(&policy),
                        },
                        |phase, _| {
                            if phase == ReplacementHookPhase::Published {
                                assert_eq!(fs::read(&destination).unwrap(), b"restored");
                                save();
                            }
                        },
                    )
                });

                assert_eq!(fs::read(&destination).unwrap(), b"formatted");
                if policy.is_unrestricted() {
                    assert!(
                        result.is_ok(),
                        "{label} policy: expected the finished write to succeed | received: {result:?}"
                    );
                } else {
                    let error = result.expect_err("a confined write reads its content back");
                    assert_eq!(detail_flag(&error, "pathsMayHaveChanged"), Some(true));
                }
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn replacement_keeps_every_windows_file_attribute() {
        use std::os::windows::fs::MetadataExt as _;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NOT_CONTENT_INDEXED, FILE_ATTRIBUTE_SYSTEM,
        };

        let root = scratch_dir("fs-replacement-windows-attributes");
        let attributes =
            FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED;

        for (label, policy) in write_policies(&root) {
            let path = root.join(label);
            fs::write(&path, b"before").unwrap();
            let attrib = std::process::Command::new("attrib")
                .args(["+h", "+s", "+i"])
                .arg(&path)
                .status()
                .unwrap();
            assert!(attrib.success(), "attrib exited with {attrib}");
            let before = fs::metadata(&path).unwrap().file_attributes();
            assert_eq!(before & attributes, attributes, "fixture attributes");

            write_atomic(&policy, &path, b"replaced", false).unwrap();

            let after = fs::metadata(&path).unwrap().file_attributes();
            assert_eq!(
                after, before,
                "{label} policy: expected attributes {before:#x} | received: {after:#x}"
            );
            assert_eq!(fs::read(&path).unwrap(), b"replaced", "{label} policy");
        }
    }

    /// `std::fs` writes below a directory another process may delete, so an
    /// unrestricted write has to as well.
    #[cfg(windows)]
    #[test]
    fn unrestricted_writes_work_while_the_parent_is_open_for_deletion() {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_FLAG_BACKUP_SEMANTICS};

        let root = scratch_dir("fs-write-parent-open-for-deletion");
        let parent = root.join("parent");
        fs::create_dir(&parent).unwrap();
        let _deleter = OpenOptions::new()
            .access_mode(DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&parent)
            .unwrap();
        fs::write(parent.join("fixture"), b"std::fs can write here").unwrap();

        let path = parent.join("file");
        create_new(&unrestricted(), &path, b"created").unwrap();
        write_atomic(&unrestricted(), &path, b"replaced", false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"replaced");
    }

    /// Reaches the scratch directory through the drive's administrative share,
    /// the one network path every Windows host may offer. A host that refuses it
    /// (no administrator, no server service) has nothing to test here.
    #[cfg(windows)]
    #[test]
    fn unrestricted_writes_work_on_a_network_share() {
        let root = scratch_dir("fs-write-network-share");
        let local = root.to_str().unwrap();
        let (drive, below) = local.split_once(":\\").unwrap();
        let share = PathBuf::from(format!(r"\\localhost\{drive}$\{below}"));
        if fs::read_dir(&share).is_err() {
            eprintln!("skipped: {} is not reachable", share.display());
            return;
        }

        let path = share.join("file");
        create_new(&unrestricted(), &path, b"created").unwrap();
        write_atomic(&unrestricted(), &path, b"replaced", false).unwrap();
        assert_eq!(fs::read(root.join("file")).unwrap(), b"replaced");

        let blocked = share.join("directory");
        fs::create_dir(&blocked).unwrap();
        let error = with_write_parent(&unrestricted(), &blocked, |dir, leaf| {
            let replacement = Replacement {
                bytes: Payload::Bytes(b"unpublished"),
                mode: None,
                destination: Destination::Absent(&NATIVE_NO_REPLACE),
                reread: Reread::Nothing,
            };
            write_replacement_in(dir, leaf, &blocked, &temporary_name()?, replacement)
        })
        .expect_err("a directory is never replaced");
        assert_eq!(
            entry_names(&root),
            ["directory", "file"],
            "expected the unpublished temporary to be removed | received: {error:?}"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn unrestricted_writes_work_in_a_directory_that_cannot_be_listed() {
        use std::os::unix::fs::PermissionsExt as _;

        let root = scratch_dir("fs-write-unlistable-parent");
        let parent = root.join("drop-box");
        let path = parent.join("file");
        fs::create_dir(&parent).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o300)).unwrap();

        let created = create_new(&unrestricted(), &path, b"created");
        let replaced = write_atomic(&unrestricted(), &path, b"replaced", false);
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();

        created.unwrap();
        replaced.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"replaced");
    }

    #[test]
    fn atomic_move_never_replaces_an_existing_destination() {
        let dir = scratch_dir("fs-io-move");
        let from = dir.join("from");
        let to = dir.join("nested/to");
        let policy = unrestricted();
        fs::write(&from, b"bytes").unwrap();
        move_no_overwrite(&policy, &from, &to).unwrap();
        assert!(!from.exists());
        fs::write(&from, b"keep").unwrap();
        assert!(move_no_overwrite(&policy, &from, &to).is_err());
        assert_eq!(fs::read(&to).unwrap(), b"bytes");
        assert_eq!(fs::read(&from).unwrap(), b"keep");
        assert_eq!(
            hash_file(&policy, &to).unwrap(),
            "277089d91c0bdf4f2e6862ba7e4a07605119431f5d13f726dd352b06f1b206a9"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_and_readonly_writes_and_preserves_modes() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = scratch_dir("fs-io-mode");
        let path = dir.join("file");
        let policy = unrestricted();
        fs::write(&path, b"before").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write_atomic(&policy, &path, b"after", false).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o640
        );
        let link = dir.join("link");
        symlink(&path, &link).unwrap();
        assert!(assert_regular(&policy, &link, "delete").is_err());
        assert!(write_atomic(&policy, &link, b"wrong", false).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(write_atomic(&policy, &path, b"wrong", false).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"after");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    }

    fn streamed_bytes(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index * 31 % 253) as u8).collect()
    }

    fn assert_stream_writes_verified_bytes(policy: &CompiledPolicy, dir: &Path) {
        let source_path = dir.join("staged");
        let destination = dir.join("restored");
        let bytes = streamed_bytes(3 * 1024 * 1024 + 17);
        fs::write(&source_path, &bytes).unwrap();
        fs::write(&destination, b"existing").unwrap();

        let mut source = File::open(&source_path).unwrap();
        write_atomic_stream(policy, &destination, &mut source, &sha256_hex(&bytes)).unwrap();

        let written = fs::read(&destination).unwrap();
        assert!(
            written == bytes,
            "(write_atomic_stream): expected {} identical bytes | received {} bytes that differ",
            bytes.len(),
            written.len()
        );
    }

    fn assert_stream_refuses_a_digest_mismatch(policy: &CompiledPolicy, dir: &Path) {
        let source_path = dir.join("staged-bad");
        let destination = dir.join("untouched");
        fs::write(&source_path, streamed_bytes(2 * 1024 * 1024)).unwrap();
        fs::write(&destination, b"existing").unwrap();

        let mut source = File::open(&source_path).unwrap();
        let error = write_atomic_stream(
            policy,
            &destination,
            &mut source,
            &sha256_hex(b"some other content"),
        )
        .unwrap_err();

        assert_eq!(
            fs::read(&destination).unwrap(),
            b"existing",
            "(write_atomic_stream): a digest mismatch must leave the destination as it was | received: {error:?}"
        );
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name.to_string_lossy().contains("mango"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "(write_atomic_stream): expected no temporary file left behind | received: {leftovers:?}"
        );
    }

    #[test]
    fn write_atomic_stream_writes_verified_bytes_without_a_policy() {
        let dir = scratch_dir("fs-io-stream-open");
        assert_stream_writes_verified_bytes(&unrestricted(), &dir);
    }

    #[test]
    fn write_atomic_stream_writes_verified_bytes_under_a_policy() {
        let dir = scratch_dir("fs-io-stream-bound");
        assert_stream_writes_verified_bytes(&copy_fallback_policy(&dir), &dir);
    }

    #[test]
    fn write_atomic_stream_refuses_a_digest_mismatch_without_a_policy() {
        let dir = scratch_dir("fs-io-stream-open-bad");
        assert_stream_refuses_a_digest_mismatch(&unrestricted(), &dir);
    }

    #[test]
    fn write_atomic_stream_refuses_a_digest_mismatch_under_a_policy() {
        let dir = scratch_dir("fs-io-stream-bound-bad");
        assert_stream_refuses_a_digest_mismatch(&copy_fallback_policy(&dir), &dir);
    }
}
