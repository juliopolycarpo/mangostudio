//! The filesystem seam every library mutation goes through, mirroring the
//! `BackupStoreFs`, `ResourceWriterFs` and `TreeRemovalFs` interfaces the
//! TypeScript engines inject, so a test can fault one rename in the middle
//! of a multi-destination apply and watch the compensation run.
//!
//! [`NativeMutationFs`] reproduces the Node primitives those interfaces wrap:
//! `cp(..., { recursive, force: false, errorOnExist: true,
//! preserveTimestamps: true })`, `rm(..., { recursive, force: true })`,
//! `mkdir(..., { recursive: true })`, `rename`, `lstat` answering `null` for
//! a missing path, and the symlink-following `writeLibraryFileAtomic`. None
//! of them fsyncs, exactly as the TypeScript host does not: the durability
//! promise is atomic replacement by rename, nothing stronger.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use super::paths::{ResourceKind, node_basename, node_dirname, resolve_through_existing_ancestor};
use crate::hex::hex;
use crate::lossy_utf8::lossy_string_from_bytes;
use crate::runtime_home::atomic::{RenameRetryPolicy, StdRename, rename_with_retry};

/// Why a copy is being made. Only a fault fixture reads it: the TypeScript
/// writer's `copyTree` takes the same tag so a test can fail staging without
/// failing the backup taken just before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyPurpose {
    Backup,
    Stage,
    Restore,
}

/// A directory entry's own type, never following a symlink (a `Dirent`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntryType {
    File,
    Directory,
    Other,
}

/// Why [`swap_into_place`] did not put the staged tree in place.
#[derive(Debug)]
pub(crate) enum SwapFailure {
    /// The destination is as it was before.
    Kept(io::Error),
    /// Nothing is at the destination; the message names where its content is.
    Stranded(String),
}

/// Replaces `destination`, which exists, with `stage`: the old tree is renamed
/// to `previous` and removed only once the new one is in place, so no failure
/// leaves partial content. A `previous` that cannot be removed stays as a stale
/// sibling.
///
/// ```ignore
/// swap_into_place(fs, &stage, &destination, &previous)?;
/// ```
pub(crate) fn swap_into_place(
    fs: &dyn MutationFs,
    stage: &Path,
    destination: &Path,
    previous: &Path,
) -> Result<(), SwapFailure> {
    fs.rename(destination, previous)
        .map_err(SwapFailure::Kept)?;
    if let Err(swap_error) = fs.rename(stage, destination) {
        return Err(match fs.rename(previous, destination) {
            Ok(()) => SwapFailure::Kept(swap_error),
            Err(rollback_error) => SwapFailure::Stranded(format!(
                "Could not replace \"{}\" ({swap_error}) or put it back ({rollback_error}). Its previous content is in \"{}\".",
                destination.display(),
                previous.display()
            )),
        });
    }
    if let Err(error) = fs.remove_all(previous) {
        eprintln!(
            "[library] Could not clean up \"{}\": {error}",
            previous.display()
        );
    }
    Ok(())
}

/// The seam; see the module docs.
pub(crate) trait MutationFs: Send + Sync {
    /// `cp` of a file, directory tree or symlink to a destination that must
    /// not exist yet.
    fn copy_tree(&self, source: &Path, destination: &Path, purpose: CopyPurpose) -> io::Result<()>;
    /// `lstat` reduced to "is anything there": `Ok(false)` only for a
    /// genuinely absent path.
    fn exists(&self, path: &Path) -> io::Result<bool>;
    /// `mkdir -p`.
    fn create_dir_all(&self, path: &Path) -> io::Result<()>;
    /// `rename`.
    fn rename(&self, source: &Path, destination: &Path) -> io::Result<()>;
    /// `symlink(target, link)`, the target text kept as given. The target may
    /// be absent, so the kind of link Windows needs is the caller's to say.
    fn create_link(&self, target: &str, link: &Path, kind: ResourceKind) -> io::Result<()>;
    /// `rm -rf`: a missing path is success.
    fn remove_all(&self, path: &Path) -> io::Result<()>;
    /// `writeLibraryFileAtomic`: a same-directory temporary file renamed
    /// over the symlink-resolved destination, keeping the target's mode.
    fn write_file_atomic(&self, path: &str, contents: &[u8]) -> io::Result<()>;
    /// `chmod +x`: everyone who may read the file may execute it. Nothing on
    /// Windows, where no such bit exists.
    fn make_executable(&self, path: &Path) -> io::Result<()>;
    /// `writeFile(path, contents, 'utf8')`, used only for manifests.
    fn write_text(&self, path: &Path, contents: &str) -> io::Result<()>;
    /// `readFile(path, 'utf8')`.
    fn read_text(&self, path: &Path) -> io::Result<String>;
    /// `readdir(path, { withFileTypes: true })`.
    fn read_dir(&self, path: &Path) -> io::Result<Vec<(String, EntryType)>>;
    /// `stat(path)`: `(size, mtimeMs)`, following symlinks.
    fn stat(&self, path: &Path) -> io::Result<(u64, f64)>;
}

/// The real machine.
pub(crate) struct NativeMutationFs;

impl MutationFs for NativeMutationFs {
    fn copy_tree(
        &self,
        source: &Path,
        destination: &Path,
        _purpose: CopyPurpose,
    ) -> io::Result<()> {
        copy_entry(source, destination, LinkText::FullPath)
    }

    fn exists(&self, path: &Path) -> io::Result<bool> {
        match fs::symlink_metadata(path) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn create_dir_all(&self, path: &Path) -> io::Result<()> {
        fs::create_dir_all(path)
    }

    fn rename(&self, source: &Path, destination: &Path) -> io::Result<()> {
        rename_past_hold(source, destination)
    }

    fn create_link(&self, target: &str, link: &Path, kind: ResourceKind) -> io::Result<()> {
        let target = Path::new(target);
        // A removed junction comes back as one, which needs no privilege. The
        // target of a junction is always absolute, and an absolute symlink to
        // a folder reads the same as a junction. A junction cannot lead to a
        // network folder, which leaves the symlink.
        #[cfg(windows)]
        if kind == ResourceKind::Directory
            && target.is_absolute()
            && junction::create(target, link).is_ok()
        {
            return Ok(());
        }
        make_symlink(target, link, kind == ResourceKind::Directory)
    }

    fn remove_all(&self, path: &Path) -> io::Result<()> {
        remove_all(path)
    }

    fn write_file_atomic(&self, path: &str, contents: &[u8]) -> io::Result<()> {
        write_library_file_atomic(path, contents)
    }

    fn make_executable(&self, path: &Path) -> io::Result<()> {
        make_executable(path)
    }

    fn write_text(&self, path: &Path, contents: &str) -> io::Result<()> {
        fs::write(path, contents)
    }

    fn read_text(&self, path: &Path) -> io::Result<String> {
        let mut bytes = Vec::new();
        File::open(path)?.read_to_end(&mut bytes)?;
        // `readFile(path, 'utf8')` replaces invalid sequences rather than
        // failing; JSON.parse then decides.
        Ok(lossy_string_from_bytes(bytes))
    }

    fn read_dir(&self, path: &Path) -> io::Result<Vec<(String, EntryType)>> {
        let mut entries = Vec::new();
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let file_type = entry.file_type()?;
            let kind = if file_type.is_dir() {
                EntryType::Directory
            } else if file_type.is_file() {
                EntryType::File
            } else {
                EntryType::Other
            };
            entries.push((entry.file_name().to_string_lossy().into_owned(), kind));
        }
        Ok(entries)
    }

    fn stat(&self, path: &Path) -> io::Result<(u64, f64)> {
        let metadata = fs::metadata(path)?;
        Ok((metadata.len(), super::super::fs::mtime_ms(&metadata)))
    }
}

/// `rm(path, { recursive: true, force: true })`, which also takes a tree whose
/// folders its owner made read-only.
pub(crate) fn remove_all(path: &Path) -> io::Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let result = if metadata.is_dir() {
        match fs::remove_dir_all(path) {
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                unlock_folders(path);
                fs::remove_dir_all(path)
            }
            other => other,
        }
    } else {
        remove_link_or_file(path, &metadata)
    };
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Lets the owner empty every folder of the tree at `path`, itself included.
/// A folder that refuses stays as it is, and the removal reports it. Links are
/// neither entered nor changed: the listing gives an entry's own type, and the
/// mode is set without following one that replaced a folder since.
#[cfg(unix)]
fn unlock_folders(path: &Path) {
    use nix::sys::stat::{FchmodatFlags, Mode, fchmodat};
    use std::os::unix::fs::PermissionsExt;

    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if !metadata.is_dir() {
        return;
    }
    let mode = metadata.permissions().mode() & 0o7777;
    if mode & 0o700 != 0o700 {
        let unlocked = Mode::from_bits_truncate((mode | 0o700) as nix::libc::mode_t);
        let _ = fchmodat(
            nix::fcntl::AT_FDCWD,
            path,
            unlocked,
            FchmodatFlags::NoFollowSymlink,
        );
    }
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            unlock_folders(&entry.path());
        }
    }
}

/// Windows has no folder permission bits; the standard library's removal
/// ignores the read-only attribute.
#[cfg(not(unix))]
fn unlock_folders(_path: &Path) {}

/// A file, or a symlink — which on Windows must be removed as whatever kind
/// of link it is (a directory symlink is not a file there).
fn remove_link_or_file(path: &Path, metadata: &fs::Metadata) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if cfg!(windows) && metadata.is_symlink() => {
            fs::remove_dir(path).map_err(|_| error)
        }
        other => other,
    }
}

/// What a copied link says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LinkText {
    /// The path the source link leads to. For the copied path itself, whose
    /// copy lies somewhere else, so a relative text would lead elsewhere.
    FullPath,
    /// The text of the source link. For a link inside the copied tree: one to
    /// a neighbour leads to the copy of that neighbour.
    Own,
}

/// Recreates the link at `source`. Windows needs to know whether it leads to a
/// folder; a target that is not there, such as one outside a backed up tree,
/// leaves the kind of the source link.
fn copy_link(
    source: &Path,
    metadata: &fs::Metadata,
    destination: &Path,
    link_text: LinkText,
) -> io::Result<()> {
    let own = fs::read_link(source)?;
    let full_path = source.parent().unwrap_or(Path::new("")).join(&own);
    let directory = fs::metadata(&full_path)
        .map_or_else(|_| is_directory_link(metadata), |target| target.is_dir());
    let text = match link_text {
        LinkText::Own => &own,
        LinkText::FullPath => &full_path,
    };
    make_symlink(text, destination, directory)
}

#[cfg(windows)]
fn is_directory_link(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::FileTypeExt;
    metadata.file_type().is_symlink_dir()
}

/// Links have one kind here.
#[cfg(not(windows))]
fn is_directory_link(_metadata: &fs::Metadata) -> bool {
    false
}

/// One step of `cp`'s recursive copy. The source is inspected with
/// `lstat` (`dereference: false`): a symlink is recreated as a symlink, see
/// [`copy_link`]. Anything that is neither a file, a directory nor a symlink
/// is refused, as `cp` refuses a FIFO or socket.
fn copy_entry(source: &Path, destination: &Path, link_text: LinkText) -> io::Result<()> {
    let metadata = fs::symlink_metadata(source)?;
    if fs::symlink_metadata(destination).is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "Refusing to copy onto an existing path: {}",
                destination.display()
            ),
        ));
    }
    if metadata.is_symlink() {
        return copy_link(source, &metadata, destination, link_text);
    }
    if metadata.is_dir() {
        fs::create_dir(destination)?;
        for entry in fs::read_dir(source)? {
            let name = entry?.file_name();
            copy_entry(&source.join(&name), &destination.join(&name), LinkText::Own)?;
        }
        return fs::set_permissions(destination, metadata.permissions());
    }
    if metadata.is_file() {
        fs::copy(source, destination)?;
        return preserve_times(destination, &metadata);
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
            "Cannot copy {}: it is not a regular file, directory or symlink.",
            source.display()
        ),
    ))
}

/// `preserveTimestamps`: the copy keeps the source's access and
/// modification times, which is what makes a restored skill scan with the
/// timestamps it had before the apply. Stamping needs a writable handle, so
/// a read-only copy is made writable for that one step and then given its
/// source's permissions back — `cp`'s own `makeFileWritable` dance.
fn preserve_times(destination: &Path, source: &fs::Metadata) -> io::Result<()> {
    let mut times = fs::FileTimes::new();
    if let Ok(modified) = source.modified() {
        times = times.set_modified(modified);
    }
    if let Ok(accessed) = source.accessed() {
        times = times.set_accessed(accessed);
    }
    let original = source.permissions();
    let mut writable = original.clone();
    // Only the owner's write bit is added on Unix (`mode | 0o200`), as `cp`
    // does; on Windows this clears the read-only attribute.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        writable.set_mode(original.mode() | 0o200);
    }
    #[cfg(not(unix))]
    #[allow(clippy::permissions_set_readonly_false)]
    writable.set_readonly(false);
    let changed = writable != original;
    if changed {
        fs::set_permissions(destination, writable)?;
    }
    let stamped = OpenOptions::new()
        .write(true)
        .open(destination)
        .and_then(|file| file.set_times(times));
    if changed {
        fs::set_permissions(destination, original)?;
    }
    stamped
}

#[cfg(unix)]
fn make_symlink(target: &Path, link: &Path, _directory: bool) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn make_symlink(target: &Path, link: &Path, directory: bool) -> io::Result<()> {
    if directory {
        std::os::windows::fs::symlink_dir(target, link)
    } else {
        std::os::windows::fs::symlink_file(target, link)
    }
}

/// Sixteen lowercase hex characters from the OS CSPRNG —
/// `randomBytes(8).toString('hex')`.
pub(crate) fn random_suffix() -> String {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).expect("the operating system's CSPRNG must be available");
    hex(&bytes)
}

/// `rename` that waits out a file held open on Windows: a skill directory moves right after its
/// files were written, which is when a virus scanner reads them.
fn rename_past_hold(source: &Path, destination: &Path) -> io::Result<()> {
    rename_with_retry(
        &StdRename,
        source,
        destination,
        &RenameRetryPolicy::default(),
    )
}

/// `writeLibraryFileAtomic`. Library file resources are often symlinked
/// into a dotfiles repository, so the write resolves the link and replaces
/// its *target*; the general `fs.write-file` writer refuses symlinks for
/// tool mutations, which is why this path has its own.
pub(crate) fn write_library_file_atomic(path: &str, contents: &[u8]) -> io::Result<()> {
    let (target, mode) = resolve_write_target(path)?;
    let parent = PathBuf::from(node_dirname(crate::health::node_platform(), &target));
    fs::create_dir_all(&parent)?;
    let temp = parent.join(format!(
        ".{}.{}.tmp",
        node_basename(&target),
        random_suffix()
    ));
    let outcome = write_temp_file(&temp, contents, mode).and_then(|()| {
        restore_mode(&temp, mode)?;
        rename_past_hold(&temp, Path::new(&target))
    });
    if outcome.is_err() {
        let _ = fs::remove_file(&temp);
    }
    outcome
}

/// `resolveWriteTarget`: the symlink-resolved path and, when a file is
/// already there, its permission bits. A non-regular or non-writable
/// target is refused.
fn resolve_write_target(path: &str) -> io::Result<(String, Option<u32>)> {
    let resolved = resolve_through_existing_ancestor(path).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Cannot safely resolve \"{path}\"."),
        )
    })?;
    let metadata = match fs::symlink_metadata(&resolved) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((resolved, None)),
        Err(error) => return Err(error),
    };
    let describe = || {
        if resolved == path {
            format!("\"{path}\"")
        } else {
            format!("\"{path}\": it resolves to \"{resolved}\"")
        }
    };
    if !metadata.is_file() {
        return Err(io::Error::other(format!(
            "Cannot write {}, which is not a regular file.",
            describe()
        )));
    }
    if !is_writable(&resolved, &metadata) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Cannot write {}, which is not writable.", describe()),
        ));
    }
    Ok((resolved, permission_bits(&metadata)))
}

#[cfg(unix)]
fn permission_bits(metadata: &fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(metadata.permissions().mode() & 0o7777)
}

#[cfg(not(unix))]
fn permission_bits(_metadata: &fs::Metadata) -> Option<u32> {
    None
}

/// Derived from the read bits, so a file the umask kept private stays private.
#[cfg(unix)]
fn make_executable(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)?.permissions().mode();
    let wanted = mode | ((mode & 0o444) >> 2);
    // A volume without permission bits shows every file as executable and
    // refuses a change.
    if wanted == mode {
        return Ok(());
    }
    fs::set_permissions(path, fs::Permissions::from_mode(wanted))
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// `isWritable`: on POSIX a file with no write bit is refused before
/// `access(W_OK)` is asked (root would otherwise pass it); on Windows the
/// read-only attribute decides.
fn is_writable(path: &str, metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o222 != 0
            && nix::unistd::access(path, nix::unistd::AccessFlags::W_OK).is_ok()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        !metadata.permissions().readonly()
    }
}

fn write_temp_file(temp: &Path, contents: &[u8], mode: Option<u32>) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.open(temp)?;
    file.write_all(contents)
}

/// `chmodSync(temp, mode)`: `open`'s mode is filtered by the umask, the
/// explicit chmod is not.
fn restore_mode(temp: &Path, mode: Option<u32>) -> io::Result<()> {
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        return fs::set_permissions(temp, fs::Permissions::from_mode(mode));
    }
    let _ = (temp, mode);
    Ok(())
}

/// The kind a mutation expects, hashed the way `hashResourceAt` hashes it —
/// the verification and undo seam, so a fixture can report a mismatch.
pub(crate) trait ResourceHasher: Send + Sync {
    /// The resource's content hash, or why it has none.
    fn hash_at(&self, path: &str, kind: ResourceKind) -> Result<String, super::hashing::HashError>;
}

/// The production hasher.
pub(crate) struct NativeHasher;

impl ResourceHasher for NativeHasher {
    fn hash_at(&self, path: &str, kind: ResourceKind) -> Result<String, super::hashing::HashError> {
        super::hashing::hash_resource_at(path, kind, crate::health::node_platform())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copy_tree_refuses_an_existing_destination_and_keeps_timestamps() {
        let scratch = crate::test_support::scratch_dir("library-copy-tree");
        let source = scratch.join("source");
        std::fs::create_dir_all(source.join("nested")).unwrap();
        std::fs::write(source.join("nested").join("a.md"), "a").unwrap();
        let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        OpenOptions::new()
            .write(true)
            .open(source.join("nested").join("a.md"))
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(old))
            .unwrap();
        let destination = scratch.join("copy");
        NativeMutationFs
            .copy_tree(&source, &destination, CopyPurpose::Backup)
            .unwrap();
        let copied = destination.join("nested").join("a.md");
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "a");
        assert_eq!(
            std::fs::metadata(&copied).unwrap().modified().unwrap(),
            old,
            "expected the copy to keep the source mtime"
        );
        let again = NativeMutationFs.copy_tree(&source, &destination, CopyPurpose::Backup);
        assert_eq!(
            again.map_err(|error| error.kind()),
            Err(io::ErrorKind::AlreadyExists),
            "errorOnExist: a second copy onto the same path must fail"
        );
    }

    /// A read-only file (a vendored skill, a locked instruction file) must
    /// back up like any other and keep its mode: `cp` makes the copy
    /// writable only long enough to stamp its timestamps.
    #[cfg(unix)]
    #[test]
    fn copy_tree_backs_up_a_read_only_file_and_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = crate::test_support::scratch_dir("library-copy-read-only");
        let source = scratch.join("source");
        std::fs::create_dir_all(&source).unwrap();
        let locked = source.join("SKILL.md");
        std::fs::write(&locked, "locked").unwrap();
        std::fs::set_permissions(&locked, fs::Permissions::from_mode(0o444)).unwrap();
        let destination = scratch.join("copy");
        let copied = NativeMutationFs.copy_tree(&source, &destination, CopyPurpose::Backup);
        assert!(
            copied.is_ok(),
            "expected a read-only file to back up | received {copied:?}"
        );
        assert_eq!(
            std::fs::metadata(destination.join("SKILL.md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o444
        );
    }

    /// The hold never ends here, so the time until the refusal shows the retries, whatever the
    /// load of the machine.
    #[cfg(windows)]
    #[test]
    fn a_rename_waits_for_a_file_held_open_before_it_gives_up() {
        use std::os::windows::fs::OpenOptionsExt as _;
        use std::time::Instant;
        const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;

        let scratch = crate::test_support::scratch_dir("library-held-file");
        let staged = scratch.join("staged");
        fs::create_dir_all(&staged).unwrap();
        let held = staged.join("SKILL.md");
        fs::write(&held, "old").unwrap();
        let _reader = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ_WRITE)
            .open(&held)
            .unwrap();
        let policy = RenameRetryPolicy::default();
        let shortest_wait = policy.backoff * (policy.attempts - 1);

        let started = Instant::now();
        let moved = NativeMutationFs.rename(&staged, &scratch.join("installed"));
        let move_took = started.elapsed();
        let started = Instant::now();
        let written = NativeMutationFs.write_file_atomic(held.to_str().unwrap(), b"new");
        let write_took = started.elapsed();

        for (operation, outcome, took) in [
            ("move of the directory", moved, move_took),
            ("write over the file", written, write_took),
        ] {
            assert!(
                outcome.is_err() && took >= shortest_wait,
                "expected the {operation} to retry for {shortest_wait:?} and then fail | \
                 received: {outcome:?} after {took:?}"
            );
        }
        assert_eq!(fs::read_to_string(&held).unwrap(), "old");
    }

    #[test]
    fn remove_all_treats_a_missing_path_as_done() {
        let scratch = crate::test_support::scratch_dir("library-remove-all");
        assert!(remove_all(&scratch.join("absent")).is_ok());
        std::fs::create_dir_all(scratch.join("tree").join("x")).unwrap();
        remove_all(&scratch.join("tree")).unwrap();
        assert!(!scratch.join("tree").exists());
    }

    /// Read-only folders go; what a link inside the tree leads to keeps its
    /// content and its permissions.
    #[cfg(unix)]
    #[test]
    fn remove_all_unlocks_the_folders_of_the_tree_and_nothing_a_link_leads_to() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = crate::test_support::scratch_dir("library-remove-read-only");
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let lock = |path: &Path, mode| {
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap()
        };
        let outside = scratch.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("kept.md"), "kept").unwrap();
        lock(&outside, 0o555);
        let tree = scratch.join("tree");
        let inner = tree.join("refs").join("inner");
        fs::create_dir_all(&inner).unwrap();
        fs::write(inner.join("a.md"), "a").unwrap();
        make_symlink(&outside, &tree.join("refs").join("link"), true).unwrap();
        for folder in [&inner, &tree.join("refs"), &tree] {
            lock(folder, 0o555);
        }

        let removed = remove_all(&tree);

        let (left, outside_mode) = (tree.exists(), mode(&outside));
        let kept = fs::read_to_string(outside.join("kept.md"));
        lock(&outside, 0o755);
        if left {
            for folder in [&tree, &tree.join("refs"), &inner] {
                lock(folder, 0o755);
            }
        }
        assert!(
            removed.is_ok() && !left,
            "expected a tree with read-only folders to go | received {removed:?}"
        );
        assert_eq!((outside_mode, kept.unwrap().as_str()), (0o555, "kept"));
    }

    #[cfg(windows)]
    #[test]
    fn remove_all_takes_read_only_folders_and_files() {
        let scratch = crate::test_support::scratch_dir("library-remove-read-only");
        let refs = scratch.join("tree").join("refs");
        fs::create_dir_all(&refs).unwrap();
        fs::write(refs.join("a.md"), "a").unwrap();
        for path in [refs.join("a.md"), refs.clone()] {
            let mut permissions = fs::metadata(&path).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&path, permissions).unwrap();
        }
        let removed = remove_all(&scratch.join("tree"));
        assert!(
            removed.is_ok() && !scratch.join("tree").exists(),
            "expected a tree with read-only entries to go | received {removed:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_atomic_writer_writes_through_a_symlink_and_keeps_the_mode() {
        use std::os::unix::fs::PermissionsExt;

        use crate::library::mutation::paths::path_string;
        let scratch = crate::test_support::scratch_dir("library-atomic-write");
        let target = scratch.join("dotfiles-CLAUDE.md");
        std::fs::write(&target, "old").unwrap();
        std::fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        let link = scratch.join("CLAUDE.md");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        write_library_file_atomic(&path_string(&link), b"new").unwrap();
        assert!(
            std::fs::symlink_metadata(&link).unwrap().is_symlink(),
            "expected the link to survive | received a regular file"
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o7777,
            0o640
        );
        std::fs::set_permissions(&target, fs::Permissions::from_mode(0o444)).unwrap();
        let refused = write_library_file_atomic(&path_string(&link), b"x").unwrap_err();
        assert!(
            refused.to_string().contains("which is not writable"),
            "received {refused}"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&scratch)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temporary file may remain");
    }

    #[test]
    fn random_suffixes_are_sixteen_hex_characters() {
        let suffix = random_suffix();
        assert_eq!(suffix.len(), 16);
        assert!(suffix.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(suffix, random_suffix());
    }
}
