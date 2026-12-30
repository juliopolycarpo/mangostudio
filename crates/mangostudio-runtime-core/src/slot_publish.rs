//! Publishes immutable runtime binaries and the stable slot launcher.
//!
//! Callers hold the slot update lock across publication, activation, and the
//! matching `runtime.json` write. A failed config write can then restore the
//! previous pointer. Unix uses `current`; Windows uses an atomic `.cmd` shim, whose text
//! `windows_shim` owns.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use mangostudio_runtime_contract::strings::runtime_home::CURRENT_LINK_NAME;

#[cfg(windows)]
use crate::runtime_home::atomic::{RenameRetryPolicy, StdRename, rename_with_retry};
use crate::runtime_home::binary_name;

#[cfg(any(windows, test))]
mod windows_shim;

const WINDOWS_SHIM_NAME: &str = "mangostudio-runtime.cmd";

static NEXT_STAGE: AtomicU64 = AtomicU64::new(0);

/// Result of publishing binary bytes into an immutable version directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryPublication {
    /// This version did not have a binary before the call.
    Published,
    /// This version already held exactly the same bytes.
    Unchanged,
}

/// Rejects a version that cannot be one safe slot path segment.
///
/// ```
/// use mangostudio_runtime_core::slot_publish::validate_slot_version;
/// assert!(validate_slot_version("1.2.0-canary.4").is_ok());
/// assert!(validate_slot_version("../other").is_err());
/// ```
pub fn validate_slot_version(version: &str) -> io::Result<()> {
    let bytes = version.as_bytes();
    let valid = (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'-'));
    if valid {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "invalid slot version {version:?}: expected 1-64 ASCII letters, digits, dots, plus signs, or hyphens, starting with a letter or digit"
            ),
        ))
    }
}

/// Copies a binary into `<slot>/<version>/<binary_name>` without replacing existing bytes.
///
/// The temporary file is in the destination directory. A hard link publishes
/// it without replacement, including when another writer gets there first.
/// Callers still need the slot update lock to serialize config and pointer writes.
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::publish_slot_binary;
/// # fn example() -> std::io::Result<()> {
/// publish_slot_binary(Path::new("/tmp/slot"), "1.2.0", Path::new("/tmp/runtime"))?;
/// # Ok(()) }
/// ```
pub fn publish_slot_binary(
    slot_dir: &Path,
    version: &str,
    source: &Path,
) -> io::Result<BinaryPublication> {
    validate_slot_version(version)?;
    fs::create_dir_all(slot_dir)?;
    let version_dir = slot_dir.join(version);
    match fs::create_dir(&version_dir) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    require_directory(&version_dir)?;
    let destination = version_dir.join(binary_name());
    match fs::symlink_metadata(&destination) {
        Ok(_) => return compare_existing(source, &destination),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    let stage = unique_stage_path(&version_dir, &binary_name());
    let result = (|| {
        let mut input = File::open(source)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&stage)?;
        io::copy(&mut input, &mut output)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            output.set_permissions(fs::Permissions::from_mode(0o755))?;
        }
        output.flush()?;
        output.sync_all()?;
        #[cfg(windows)]
        let link = retry_windows_sharing(|| fs::hard_link(&stage, &destination));
        #[cfg(unix)]
        let link = fs::hard_link(&stage, &destination);
        match link {
            Ok(()) => {
                #[cfg(unix)]
                File::open(&version_dir)?.sync_all()?;
                Ok(BinaryPublication::Published)
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                compare_existing(&stage, &destination)
            }
            Err(error) => Err(error),
        }
    })();
    let _ = fs::remove_file(stage);
    result
}

/// Reads the version named by `current` on Unix or the root `.cmd` shim on Windows.
///
/// Returns `None` when no launcher exists. Rejects an absolute, nested,
/// missing, or otherwise invalid Windows shim target before rollback.
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::read_slot_current;
/// # fn example() -> std::io::Result<()> {
/// let _previous = read_slot_current(Path::new("/tmp/slot"))?;
/// # Ok(()) }
/// ```
pub fn read_slot_current(slot_dir: &Path) -> io::Result<Option<String>> {
    #[cfg(windows)]
    return read_windows_shim(slot_dir);

    #[cfg(unix)]
    {
        let path = slot_dir.join(CURRENT_LINK_NAME);
        let target = match fs::read_link(&path) {
            Ok(target) => target,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let Some(version) = target.to_str() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "invalid current pointer at {}: target is not UTF-8",
                    path.display()
                ),
            ));
        };
        validate_slot_version(version).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "invalid current pointer at {}: target {version:?} must be one safe version name",
                    path.display()
                ),
            )
        })?;
        Ok(Some(version.to_owned()))
    }
}

#[cfg(windows)]
fn read_windows_shim(slot_dir: &Path) -> io::Result<Option<String>> {
    retry_windows_sharing(|| read_windows_shim_once(slot_dir))
}

#[cfg(windows)]
fn read_windows_shim_once(slot_dir: &Path) -> io::Result<Option<String>> {
    let path = slot_dir.join(WINDOWS_SHIM_NAME);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !metadata.file_type().is_file() || metadata.len() > windows_shim::MAX_LENGTH {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "invalid current shim at {}: expected a regular generated .cmd file of at most {} bytes",
                path.display(),
                windows_shim::MAX_LENGTH
            ),
        ));
    }
    let body = fs::read(&path)?;
    let Some(raw_version) = windows_shim::version_in(&body) else {
        return Err(invalid_windows_shim(
            &path,
            "expected the generated slot-relative launcher format",
        ));
    };
    let version = std::str::from_utf8(raw_version)
        .map_err(|_| invalid_windows_shim(&path, "version is not UTF-8"))?;
    validate_slot_version(version).map_err(|_| {
        invalid_windows_shim(
            &path,
            &format!("version {version:?} is not one safe path segment"),
        )
    })?;
    let version_dir = slot_dir.join(version);
    require_directory(&version_dir).map_err(|error| {
        invalid_windows_shim(
            &path,
            &format!("target version {version:?} is missing or unsafe: {error}"),
        )
    })?;
    let binary = version_dir.join(binary_name());
    match fs::symlink_metadata(&binary) {
        Ok(meta) if meta.file_type().is_file() => Ok(Some(version.to_owned())),
        Ok(_) => Err(invalid_windows_shim(
            &path,
            &format!("target {} is not a regular file", binary.display()),
        )),
        Err(error) => Err(invalid_windows_shim(
            &path,
            &format!("target {} is unavailable: {error}", binary.display()),
        )),
    }
}

#[cfg(windows)]
fn invalid_windows_shim(path: &Path, reason: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("invalid current shim at {}: {reason}", path.display()),
    )
}

/// Atomically points the slot launcher at a published version and returns its old target.
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::activate_slot_current;
/// # fn example() -> std::io::Result<()> {
/// let previous = activate_slot_current(Path::new("/tmp/slot"), "1.2.0")?;
/// # Ok(()) }
/// ```
pub fn activate_slot_current(slot_dir: &Path, version: &str) -> io::Result<Option<String>> {
    activate_slot_current_with_sync(slot_dir, version, sync_slot_dir)
}

fn activate_slot_current_with_sync(
    slot_dir: &Path,
    version: &str,
    sync: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<Option<String>> {
    activate_slot_current_with_read(slot_dir, version, sync, read_slot_current)
}

fn activate_slot_current_with_read(
    slot_dir: &Path,
    version: &str,
    sync: impl FnOnce(&Path) -> io::Result<()>,
    read_previous: impl FnOnce(&Path) -> io::Result<Option<String>>,
) -> io::Result<Option<String>> {
    validate_slot_version(version)?;
    let version_dir = slot_dir.join(version);
    require_directory(&version_dir)?;
    let binary = version_dir.join(binary_name());
    if !fs::symlink_metadata(&binary)?.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "cannot activate slot version {version:?}: expected regular binary at {}",
                binary.display()
            ),
        ));
    }
    let previous = read_previous(slot_dir)?;
    if let Err(error) = write_pointer_with_sync(slot_dir, version, sync) {
        if let Err(restore_error) = restore_slot_current(slot_dir, previous.as_deref()) {
            return Err(io::Error::other(format!(
                "could not activate {version:?} ({error}) or restore previous current pointer ({restore_error}); inspect {}",
                slot_dir.display()
            )));
        }
        return Err(io::Error::other(format!(
            "could not activate {version:?} ({error}); restored previous current pointer"
        )));
    }
    Ok(previous)
}

fn require_directory(path: &Path) -> io::Result<()> {
    if fs::symlink_metadata(path)?.file_type().is_dir() {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        format!(
            "version directory {} must be a real directory",
            path.display()
        ),
    ))
}

/// Restores a previous version or removes the slot launcher when it was absent.
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::restore_slot_current;
/// # fn example() -> std::io::Result<()> {
/// restore_slot_current(Path::new("/tmp/slot"), Some("1.1.0"))?;
/// # Ok(()) }
/// ```
pub fn restore_slot_current(slot_dir: &Path, previous: Option<&str>) -> io::Result<()> {
    match previous {
        Some(version) => {
            validate_slot_version(version)?;
            write_pointer(slot_dir, version)
        }
        None => {
            #[cfg(windows)]
            {
                let path = slot_dir.join(WINDOWS_SHIM_NAME);
                if read_windows_shim(slot_dir)?.is_some() {
                    fs::remove_file(path)?;
                }
                Ok(())
            }
            #[cfg(unix)]
            {
                let path = slot_dir.join(CURRENT_LINK_NAME);
                match fs::symlink_metadata(&path) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        fs::remove_file(path)?;
                        File::open(slot_dir)?.sync_all()
                    }
                    Ok(_) => Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!(
                            "cannot remove current pointer at {}: expected a symlink",
                            path.display()
                        ),
                    )),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                    Err(error) => Err(error),
                }
            }
        }
    }
}

/// Keeps the active and previous immutable versions, removing older versions and abandoned stages.
///
/// Call while holding the slot update lock, after the pointer and config both commit. Individual
/// deletion failures are harmless: the next publication tries again. Only a directory that holds
/// a runtime binary counts as a version: a serving runtime keeps others in the slot, such as
/// `external-agents`, whose name would pass [`validate_slot_version`].
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::prune_slot_versions;
/// # fn example() -> std::io::Result<()> {
/// prune_slot_versions(Path::new("/tmp/slot"), "1.2.0", Some("1.1.0"))?;
/// # Ok(()) }
/// ```
pub fn prune_slot_versions(
    slot_dir: &Path,
    current: &str,
    previous: Option<&str>,
) -> io::Result<()> {
    validate_slot_version(current)?;
    if let Some(previous) = previous {
        validate_slot_version(previous)?;
    }
    sweep_abandoned_stages(slot_dir)?;
    for entry in fs::read_dir(slot_dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_dir()
            && name != current
            && Some(name) != previous
            && fs::symlink_metadata(path.join(binary_name())).is_ok()
        {
            let _ = fs::remove_dir_all(path);
        }
    }
    // Runtimes up to 0.1.1 gave each agent session a directory in here that nothing read, and left
    // it behind when they were killed.
    let _ = fs::remove_dir_all(slot_dir.join("external-agents").join("scratch"));
    Ok(())
}

/// Clears stages left by a killed writer after acquiring the exclusive slot lock.
///
/// ```no_run
/// use std::path::Path;
/// use mangostudio_runtime_core::slot_publish::sweep_abandoned_stages;
/// # fn example() -> std::io::Result<()> {
/// sweep_abandoned_stages(Path::new("/tmp/slot"))?;
/// # Ok(()) }
/// ```
pub fn sweep_abandoned_stages(slot_dir: &Path) -> io::Result<()> {
    for entry in fs::read_dir(slot_dir)? {
        let entry = entry?;
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if is_abandoned_stage(name, &meta) {
            let _ = fs::remove_file(path);
        } else if meta.file_type().is_dir() && validate_slot_version(name).is_ok() {
            sweep_version_stages(&path);
        }
    }
    Ok(())
}

fn sweep_version_stages(version_dir: &Path) {
    let Ok(entries) = fs::read_dir(version_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_file()
            && entry
                .file_name()
                .to_str()
                .is_some_and(is_abandoned_binary_stage)
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn is_abandoned_binary_stage(name: &str) -> bool {
    if name == format!("{}.incoming", binary_name()) {
        return true;
    }
    is_stage_of(name, &binary_name())
}

/// Whether `name` is one [`unique_stage_path`] gives `final_name`: `.<final_name>.<pid>.<sequence>`.
///
/// Usage: `is_stage_of(".current.41.0", "current")` is `true`.
fn is_stage_of(name: &str, final_name: &str) -> bool {
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    name.strip_prefix('.')
        .and_then(|rest| rest.strip_prefix(final_name))
        .and_then(|rest| rest.strip_prefix('.'))
        .and_then(|suffix| suffix.split_once('.'))
        .is_some_and(|(pid, sequence)| is_number(pid) && is_number(sequence))
}

fn is_abandoned_stage(name: &str, meta: &fs::Metadata) -> bool {
    (meta.file_type().is_symlink() && name.starts_with(&format!(".{CURRENT_LINK_NAME}.")))
        || (cfg!(windows) && meta.file_type().is_file() && is_stage_of(name, WINDOWS_SHIM_NAME))
        || (meta.file_type().is_file() && name.starts_with(".mangostudio-runtime.incoming-"))
}

fn compare_existing(source: &Path, destination: &Path) -> io::Result<BinaryPublication> {
    if !fs::symlink_metadata(destination)?.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "version binary {} must be a regular file",
                destination.display()
            ),
        ));
    }
    let mut input = File::open(source)?;
    let mut existing = File::open(destination)?;
    let mut left = [0; 8192];
    let mut right = [0; 8192];
    loop {
        let left_count = input.read(&mut left)?;
        let right_count = existing.read(&mut right)?;
        if left_count != right_count || left[..left_count] != right[..right_count] {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!(
                    "version binary {} already exists with different bytes",
                    destination.display()
                ),
            ));
        }
        if left_count == 0 {
            return Ok(BinaryPublication::Unchanged);
        }
    }
}

fn write_pointer(slot_dir: &Path, version: &str) -> io::Result<()> {
    write_pointer_with_sync(slot_dir, version, sync_slot_dir)
}

#[cfg(unix)]
fn sync_slot_dir(slot_dir: &Path) -> io::Result<()> {
    File::open(slot_dir)?.sync_all()
}

#[cfg(windows)]
fn sync_slot_dir(_slot_dir: &Path) -> io::Result<()> {
    // Windows does not allow opening directories as ordinary files for sync_all.
    Ok(())
}

#[cfg(unix)]
fn write_pointer_with_sync(
    slot_dir: &Path,
    version: &str,
    sync: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    use std::os::unix::fs::symlink;

    let current = slot_dir.join(CURRENT_LINK_NAME);
    match fs::symlink_metadata(&current) {
        Ok(meta) if !meta.file_type().is_symlink() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "cannot replace current pointer at {}: expected a symlink",
                    current.display()
                ),
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let stage = unique_stage_path(slot_dir, CURRENT_LINK_NAME);
    symlink(version, &stage)?;
    let result = fs::rename(&stage, &current);
    if result.is_err() {
        let _ = fs::remove_file(stage);
    }
    result?;
    sync(slot_dir)
}

#[cfg(windows)]
fn write_pointer_with_sync(
    slot_dir: &Path,
    version: &str,
    sync: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let current = slot_dir.join(WINDOWS_SHIM_NAME);
    match fs::symlink_metadata(&current) {
        Ok(meta) if !meta.file_type().is_file() => {
            return Err(invalid_windows_shim(
                &current,
                "expected a regular .cmd file before replacement",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let target = fs::read(slot_dir.join(version).join(binary_name()))?;
    let body = if windows_shim::reads_guarded_form(&target) {
        windows_shim::guarded_body(version)
    } else {
        windows_shim::legacy_body(version)
    };
    let stage = unique_stage_path(slot_dir, WINDOWS_SHIM_NAME);
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&stage)?;
        file.write_all(&body)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        rename_with_retry(&StdRename, &stage, &current, &RenameRetryPolicy::default())?;
        sync(slot_dir)
    })();
    if result.is_err() {
        let _ = fs::remove_file(stage);
    }
    result
}

fn unique_stage_path(dir: &Path, name: &str) -> PathBuf {
    let id = NEXT_STAGE.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(".{name}.{}.{}", std::process::id(), id))
}

#[cfg(windows)]
fn retry_windows_sharing<T>(operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    retry_windows_sharing_with_sleep(operation, std::thread::sleep)
}

#[cfg(windows)]
fn retry_windows_sharing_with_sleep<T>(
    mut operation: impl FnMut() -> io::Result<T>,
    mut sleep: impl FnMut(std::time::Duration),
) -> io::Result<T> {
    let policy = RenameRetryPolicy::default();
    for attempt in 1..=policy.attempts {
        match operation() {
            Ok(value) => return Ok(value),
            Err(error) if attempt < policy.attempts && error.raw_os_error() == Some(32) => {
                sleep(policy.backoff);
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("the final attempt returns")
}

/// Portable pruning guarantees that hold identically on every platform.
#[cfg(test)]
mod prune_tests {
    use super::*;
    use crate::test_support::scratch_dir;

    #[test]
    fn stage_sweep_recognizes_only_generated_names() {
        let generated = unique_stage_path(Path::new("slot"), WINDOWS_SHIM_NAME);
        let generated = generated.file_name().unwrap().to_str().unwrap();
        for (name, expected) in [
            (generated, true),
            (".mangostudio-runtime.cmd.42.7", true),
            (".mangostudio-runtime.cmd.backup", false),
            (".mangostudio-runtime.cmd.42.other", false),
            (".mangostudio-runtime.cmd.42.", false),
            (".mangostudio-runtime.cmd..7", false),
            (".mangostudio-runtime.exe.42.7", false),
            ("mangostudio-runtime.cmd.42.7", false),
        ] {
            assert_eq!(
                is_stage_of(name, WINDOWS_SHIM_NAME),
                expected,
                "({name}): expected a stage of {WINDOWS_SHIM_NAME}: {expected} | received: {}",
                !expected
            );
        }
    }

    /// Another process weighing whether our update lock is abandoned holds
    /// `runtime-update.lock.reclaim` while it decides; pruning inside a
    /// commit must leave that guard (and the lock it guards) in place, or two
    /// reclaimers could both conclude the lock is theirs. The version two
    /// releases back is still collected.
    #[test]
    fn pruning_keeps_another_processs_reclaim_guard_and_the_update_lock() {
        let dir = scratch_dir("slot-prune-reclaim");
        let source = dir.join("source");
        fs::write(&source, b"runtime").unwrap();
        for version in ["0.9.0", "1.0.0", "1.1.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        activate_slot_current(&dir, "1.1.0").unwrap();
        let reclaim = dir.join("runtime-update.lock.reclaim");
        let lock = dir.join("runtime-update.lock");
        fs::write(&reclaim, b"").unwrap();
        fs::write(&lock, b"{}").unwrap();

        prune_slot_versions(&dir, "1.1.0", Some("1.0.0")).unwrap();

        let survivors = [&reclaim, &lock].map(|path| path.exists());
        assert_eq!(
            survivors,
            [true, true],
            "expected [reclaim guard, update lock] to survive pruning | received: {survivors:?}"
        );
        let stale = dir.join("0.9.0");
        assert!(
            !stale.exists(),
            "expected the version two releases back pruned | received: {} present",
            stale.display()
        );
    }

    /// Regression: `external-agents`, where a runtime starts its agent probes, reads as a version
    /// name, so an update deleted it under a runtime that was still serving from the slot.
    #[test]
    fn pruning_keeps_a_directory_that_holds_no_runtime_binary() {
        let dir = scratch_dir("slot-prune-foreign");
        let source = dir.join("source");
        fs::write(&source, b"runtime").unwrap();
        for version in ["0.9.0", "1.0.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        fs::create_dir_all(dir.join("external-agents/probe")).unwrap();
        fs::create_dir_all(dir.join("external-agents/scratch/s-0011-22")).unwrap();

        prune_slot_versions(&dir, "1.0.0", None).unwrap();

        let left = [
            "external-agents/probe",
            "external-agents/scratch",
            "1.0.0",
            "0.9.0",
        ]
        .map(|name| (name, dir.join(name).exists()));
        assert_eq!(
            left,
            [
                ("external-agents/probe", true),
                ("external-agents/scratch", false),
                ("1.0.0", true),
                ("0.9.0", false)
            ],
            "expected the unused version and an older runtime's session directories pruned | \
             received the left (directory, present) list"
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn slot() -> crate::test_support::ScratchDir {
        crate::test_support::scratch_dir("mango-slot-publish")
    }

    #[test]
    fn version_validation_matches_typescript() {
        for version in ["1", "1.2.0+build-4", "a".repeat(64).as_str()] {
            validate_slot_version(version).unwrap();
        }
        for version in [
            "",
            ".hidden",
            "../other",
            "one/two",
            "one\\two",
            "é",
            "a".repeat(65).as_str(),
        ] {
            let error = validate_slot_version(version).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
            assert!(error.to_string().contains(&format!("{version:?}")));
        }
    }

    #[test]
    fn binary_is_immutable_and_pointer_can_roll_back() {
        let dir = slot();
        let source = dir.join("source");
        fs::write(&source, b"first").unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source).unwrap(),
            BinaryPublication::Published
        );
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source).unwrap(),
            BinaryPublication::Unchanged
        );
        assert_eq!(activate_slot_current(&dir, "1.0.0").unwrap(), None);
        fs::write(&source, b"second").unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source)
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(
            fs::read(dir.join("current").join(binary_name())).unwrap(),
            b"first"
        );
        publish_slot_binary(&dir, "2.0.0", &source).unwrap();
        assert_eq!(
            activate_slot_current(&dir, "2.0.0").unwrap(),
            Some("1.0.0".into())
        );
        assert_eq!(read_slot_current(&dir).unwrap(), Some("2.0.0".into()));
        restore_slot_current(&dir, Some("1.0.0")).unwrap();
        assert_eq!(
            fs::read(dir.join("current").join(binary_name())).unwrap(),
            b"first"
        );
        restore_slot_current(&dir, None).unwrap();
        assert_eq!(read_slot_current(&dir).unwrap(), None);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn activation_restores_previous_pointer_if_sync_fails_after_rename() {
        let dir = slot();
        let source = dir.join("source");
        fs::write(&source, b"runtime").unwrap();
        publish_slot_binary(&dir, "1.0.0", &source).unwrap();
        publish_slot_binary(&dir, "2.0.0", &source).unwrap();
        activate_slot_current(&dir, "1.0.0").unwrap();

        let error = activate_slot_current_with_sync(&dir, "2.0.0", |_| {
            Err(io::Error::other("injected directory sync failure"))
        })
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("injected directory sync failure")
        );
        assert!(
            error
                .to_string()
                .contains("restored previous current pointer")
        );
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("1.0.0"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pruning_keeps_current_and_previous_and_sweeps_abandoned_stages() {
        let dir = slot();
        let source = dir.join("source");
        fs::write(&source, b"runtime").unwrap();
        for version in ["1.0.0", "2.0.0", "3.0.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        activate_slot_current(&dir, "3.0.0").unwrap();
        std::os::unix::fs::symlink("1.0.0", dir.join(".current.abandoned")).unwrap();
        fs::write(
            dir.join(".mangostudio-runtime.incoming-abandoned"),
            b"partial",
        )
        .unwrap();
        fs::write(dir.join("3.0.0/.mangostudio-runtime.42.7"), b"partial").unwrap();
        fs::write(dir.join("2.0.0/mangostudio-runtime.incoming"), b"partial").unwrap();
        fs::write(dir.join("runtime.json"), b"{}").unwrap();

        prune_slot_versions(&dir, "3.0.0", Some("2.0.0")).unwrap();

        assert!(!dir.join("1.0.0").exists());
        assert!(dir.join("2.0.0").exists());
        assert!(dir.join("3.0.0").exists());
        assert!(!dir.join(".current.abandoned").exists());
        assert!(!dir.join(".mangostudio-runtime.incoming-abandoned").exists());
        assert!(!dir.join("3.0.0/.mangostudio-runtime.42.7").exists());
        assert!(!dir.join("2.0.0/mangostudio-runtime.incoming").exists());
        assert!(dir.join("runtime.json").exists());
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("3.0.0"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_external_or_directory_current_pointer() {
        use std::os::unix::fs::symlink;
        let dir = slot();
        symlink("../elsewhere", dir.join("current")).unwrap();
        assert_eq!(
            read_slot_current(&dir).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        let source = dir.join("source");
        fs::write(&source, b"binary").unwrap();
        publish_slot_binary(&dir, "1.0.0", &source).unwrap();
        assert_eq!(
            activate_slot_current(&dir, "1.0.0").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            fs::read_link(dir.join("current")).unwrap(),
            Path::new("../elsewhere")
        );
        restore_slot_current(&dir, Some("1.0.0")).unwrap();
        assert_eq!(read_slot_current(&dir).unwrap(), Some("1.0.0".into()));
        fs::remove_file(dir.join("current")).unwrap();
        fs::create_dir(dir.join("current")).unwrap();
        assert_eq!(
            restore_slot_current(&dir, None).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn publication_refuses_symlinked_version_directory_and_binary() {
        use std::os::unix::fs::symlink;

        let dir = slot();
        let outside = slot();
        let source = dir.join("source");
        fs::write(&source, b"binary").unwrap();
        symlink(&outside, dir.join("1.0.0")).unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            activate_slot_current(&dir, "1.0.0").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert!(!outside.join(binary_name()).exists());

        fs::remove_file(dir.join("1.0.0")).unwrap();
        fs::create_dir(dir.join("1.0.0")).unwrap();
        symlink(&source, dir.join("1.0.0").join(binary_name())).unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            activate_slot_current(&dir, "1.0.0").unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    fn slot() -> crate::test_support::ScratchDir {
        crate::test_support::scratch_dir("mango-windows-slot")
    }

    #[test]
    fn publishes_immutable_binary_and_activates_a_stable_shim() {
        let dir = slot();
        let source = dir.join("source.exe");
        fs::write(&source, b"first").unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source).unwrap(),
            BinaryPublication::Published
        );
        assert_eq!(activate_slot_current(&dir, "1.0.0").unwrap(), None);
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("1.0.0"));
        assert!(dir.join("mangostudio-runtime.cmd").is_file());
        fs::write(&source, b"second").unwrap();
        assert_eq!(
            publish_slot_binary(&dir, "1.0.0", &source)
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        publish_slot_binary(&dir, "2.0.0", &source).unwrap();
        assert_eq!(
            activate_slot_current(&dir, "2.0.0").unwrap().as_deref(),
            Some("1.0.0")
        );
        restore_slot_current(&dir, Some("1.0.0")).unwrap();
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("1.0.0"));
        fs::remove_dir_all(dir).unwrap();
    }

    /// Publishes a copy of cmd.exe as `version`, marked as a runtime that reads the guarded shim.
    fn publish_marked_cmd(dir: &Path, version: &str) {
        // Asked of cmd.exe itself: a runtime source file reads no environment variable.
        let comspec = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "echo %ComSpec%"])
            .output()
            .unwrap();
        let comspec = String::from_utf8(comspec.stdout).unwrap();
        let mut binary = fs::read(comspec.trim_end()).unwrap();
        binary.extend_from_slice(b"mangostudio-runtime:reads-guarded-shim:v1");
        let source = dir.join("source.exe");
        fs::write(&source, binary).unwrap();
        publish_slot_binary(dir, version, &source).unwrap();
    }

    /// Regression: cmd.exe goes on reading a replaced shim at the old byte offset, so an update
    /// to a longer version name exited 1 instead of 75 and the Scheduled Task stopped there.
    #[test]
    fn a_shim_replaced_while_it_runs_keeps_the_exit_code() {
        let (old, new) = ("0.2.0", "0.2.0-canary.abc1234");
        for (from, running) in [
            ("legacy", windows_shim::legacy_body(old)),
            ("guarded", windows_shim::guarded_body(old)),
        ] {
            let dir = slot();
            publish_marked_cmd(&dir, old);
            publish_marked_cmd(&dir, new);
            let shim = dir.join(WINDOWS_SHIM_NAME);
            activate_slot_current(&dir, new).unwrap();
            let replacement = dir.join("replacement.cmd");
            fs::copy(&shim, &replacement).unwrap();
            fs::write(&shim, running).unwrap();
            fs::write(
                dir.join("update.cmd"),
                format!("@copy /y replacement.cmd {WINDOWS_SHIM_NAME} >nul\r\n@exit 75\r\n"),
            )
            .unwrap();

            let output = std::process::Command::new(&shim)
                .args(["/d", "/c", "update.cmd"])
                .current_dir(&*dir)
                .output()
                .unwrap();

            assert_eq!(
                output.status.code(),
                Some(75),
                "({from} shim replaced while running): expected exit code 75 | received {:?}: {}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(fs::read(&shim).unwrap(), fs::read(&replacement).unwrap());
        }
    }

    #[test]
    fn a_runtime_without_the_marker_gets_the_shim_it_can_read() {
        let dir = slot();
        let source = dir.join("source.exe");
        fs::write(&source, b"an older runtime").unwrap();
        publish_slot_binary(&dir, "0.1.0", &source).unwrap();
        publish_marked_cmd(&dir, "0.2.0");
        let shim = dir.join(WINDOWS_SHIM_NAME);

        activate_slot_current(&dir, "0.2.0").unwrap();
        assert_eq!(
            fs::read(&shim).unwrap(),
            windows_shim::guarded_body("0.2.0")
        );
        activate_slot_current(&dir, "0.1.0").unwrap();
        assert_eq!(fs::read(&shim).unwrap(), windows_shim::legacy_body("0.1.0"));
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("0.1.0"));
    }

    #[test]
    fn rejects_corrupt_or_stale_shim_without_following_it() {
        let dir = slot();
        let shim = dir.join(WINDOWS_SHIM_NAME);
        fs::write(&shim, b"@echo off\r\n\"C:\\elsewhere\\runtime.exe\" %*\r\n").unwrap();
        let error = read_slot_current(&dir).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(
            error
                .to_string()
                .contains("generated slot-relative launcher")
        );

        fs::write(&shim, windows_shim::guarded_body("../elsewhere")).unwrap();
        assert_eq!(
            read_slot_current(&dir).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );

        fs::write(&shim, windows_shim::guarded_body("1.0.0")).unwrap();
        let error = read_slot_current(&dir).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("target version"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn activation_failure_restores_previous_shim_and_prune_keeps_previous_binary() {
        let dir = slot();
        let source = dir.join("source.exe");
        fs::write(&source, b"binary").unwrap();
        for version in ["1.0.0", "2.0.0", "3.0.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        activate_slot_current(&dir, "1.0.0").unwrap();
        let error = activate_slot_current_with_sync(&dir, "2.0.0", |_| {
            Err(io::Error::other("injected sync failure"))
        })
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("restored previous current pointer")
        );
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("1.0.0"));

        activate_slot_current(&dir, "3.0.0").unwrap();
        fs::write(dir.join(".mangostudio-runtime.cmd.42.7"), b"incomplete").unwrap();
        prune_slot_versions(&dir, "3.0.0", Some("2.0.0")).unwrap();
        assert!(!dir.join("1.0.0").exists());
        assert!(dir.join("2.0.0").is_dir());
        assert!(dir.join("3.0.0").is_dir());
        assert!(!dir.join(".mangostudio-runtime.cmd.42.7").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sharing_retry_is_bounded_and_only_retries_sharing_violations() {
        let mut calls = 0;
        let result = retry_windows_sharing(|| {
            calls += 1;
            if calls < 3 {
                Err(io::Error::from_raw_os_error(32))
            } else {
                Ok(7)
            }
        });
        assert_eq!(result.unwrap(), 7);
        assert_eq!(calls, 3);

        let mut calls = 0;
        let error = retry_windows_sharing(|| {
            calls += 1;
            Err::<(), _>(io::Error::from_raw_os_error(5))
        })
        .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(5));
        assert_eq!(calls, 1);
    }

    // A named backoff fake owns the real lock; filesystem reads remain real.
    // Releasing synchronously after OS32 makes readiness independent of threads.
    struct ShimLockBackoff {
        lock: Option<File>,
        delays: Vec<std::time::Duration>,
        release_on_backoff: bool,
    }

    impl ShimLockBackoff {
        fn wait(&mut self, delay: std::time::Duration) {
            self.delays.push(delay);
            if self.release_on_backoff {
                self.lock.take();
            }
        }
    }

    #[test]
    fn activation_waits_for_a_transient_shim_file_lock() {
        let dir = slot();
        let source = dir.join("source.exe");
        fs::write(&source, b"binary").unwrap();
        for version in ["1.0.0", "2.0.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        activate_slot_current(&dir, "1.0.0").unwrap();

        let shim = dir.join(WINDOWS_SHIM_NAME);
        let mut backoff = ShimLockBackoff {
            lock: Some(
                OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(&shim)
                    .unwrap(),
            ),
            delays: Vec::new(),
            release_on_backoff: true,
        };
        let mut reads = 0;
        let mut failures = Vec::new();
        let previous = activate_slot_current_with_read(&dir, "2.0.0", sync_slot_dir, |slot| {
            retry_windows_sharing_with_sleep(
                || {
                    reads += 1;
                    let result = read_windows_shim_once(slot);
                    if let Err(error) = &result {
                        failures.push(error.raw_os_error());
                    }
                    result
                },
                |delay| backoff.wait(delay),
            )
        })
        .unwrap();
        assert_eq!(
            failures,
            [Some(32)],
            "expected a real sharing violation before release"
        );
        assert_eq!(reads, 2);
        assert_eq!(backoff.delays, [std::time::Duration::from_millis(20)]);
        assert!(backoff.lock.is_none());
        assert_eq!(previous.as_deref(), Some("1.0.0"));
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("2.0.0"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn activation_refuses_a_shim_lock_held_through_the_retry_budget() {
        let dir = slot();
        let source = dir.join("source.exe");
        fs::write(&source, b"binary").unwrap();
        for version in ["1.0.0", "2.0.0"] {
            publish_slot_binary(&dir, version, &source).unwrap();
        }
        activate_slot_current(&dir, "1.0.0").unwrap();
        let mut backoff = ShimLockBackoff {
            lock: Some(
                OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(dir.join(WINDOWS_SHIM_NAME))
                    .unwrap(),
            ),
            delays: Vec::new(),
            release_on_backoff: false,
        };
        let mut reads = 0;
        let result = activate_slot_current_with_read(&dir, "2.0.0", sync_slot_dir, |slot| {
            retry_windows_sharing_with_sleep(
                || {
                    reads += 1;
                    read_windows_shim_once(slot)
                },
                |delay| backoff.wait(delay),
            )
        });
        // Always close the fixture handle before asserting the refusal or readback.
        backoff.lock.take();
        assert_eq!(result.unwrap_err().raw_os_error(), Some(32));
        assert_eq!(reads, 5);
        assert_eq!(
            backoff.delays,
            vec![std::time::Duration::from_millis(20); 4]
        );
        assert_eq!(read_slot_current(&dir).unwrap().as_deref(), Some("1.0.0"));
        fs::remove_dir_all(dir).unwrap();
    }
}
