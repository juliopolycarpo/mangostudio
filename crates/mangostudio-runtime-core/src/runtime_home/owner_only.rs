//! Making one file readable by this account and nobody else.
//!
//! POSIX spells that `chmod 0600`. Windows has no mode bits to set — `chmod` there sets the
//! read-only attribute and reports success, which would make a caller
//! trust a file it never actually protected — so the real mechanism there
//! is a DACL rewrite; see this module's private `platform` implementation
//! (`owner_only/windows.rs`) for how this crate does it without spawning
//! `icacls.exe`.
//!
//! The answer is a `bool` rather than a `Result`, on both platforms: the
//! caller has
//! somewhere honest to put a `false` — a warning that this machine's
//! credentials file is readable by other accounts on it — and a hard
//! failure here would take down a write that otherwise succeeded.

use std::path::Path;

#[cfg(unix)]
#[path = "owner_only/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "owner_only/windows.rs"]
mod platform;

/// Restricts `path` to this account, reporting whether it actually
/// happened.
///
/// # Example
/// ```
/// use mangostudio_runtime_core::runtime_home::owner_only::restrict_to_owner;
///
/// let path = std::env::temp_dir().join(format!("mango-owner-only-doctest-{}", std::process::id()));
/// std::fs::write(&path, b"example").unwrap();
/// let restricted = restrict_to_owner(&path);
/// # #[cfg(unix)]
/// assert!(restricted);
/// std::fs::remove_file(&path).ok();
/// ```
#[must_use]
pub fn restrict_to_owner(path: &Path) -> bool {
    #[cfg(unix)]
    {
        platform::restrict_to_owner(path)
    }
    #[cfg(windows)]
    {
        platform::restrict_to_owner(path).is_ok()
    }
}

/// Whether `path` is closed to every account but its owner.
///
/// On Unix that is "no group or other permission bits". On Windows it is
/// stricter: the DACL must be protected and hold only allow entries for this
/// process's own account, which is exactly what [`restrict_to_owner`] writes.
///
/// Unlike [`restrict_to_owner`] this returns a `Result`: a caller deciding
/// whether to keep a secret must tell "readable by others" (`Ok(false)`) from
/// "could not tell" (`Err`), and treating the second as the first would
/// discard a good secret on a transient failure.
///
/// # Errors
/// The `io::Error` from reading the file's permissions or security
/// descriptor, a missing file included.
///
/// # Example
/// ```
/// use mangostudio_runtime_core::runtime_home::owner_only::{is_owner_only, restrict_to_owner};
///
/// let path = std::env::temp_dir().join(format!("mango-is-owner-only-doctest-{}", std::process::id()));
/// std::fs::write(&path, b"example").unwrap();
/// assert!(restrict_to_owner(&path));
/// assert!(is_owner_only(&path).unwrap());
/// std::fs::remove_file(&path).ok();
/// ```
pub fn is_owner_only(path: &Path) -> std::io::Result<bool> {
    platform::is_owner_only(path)
}

/// Takes the access of other accounts from an existing file or folder, for content an older
/// version made readable for everybody. The group keeps its access: somebody may have given it
/// to a backup account on purpose.
///
/// Leaves alone a link, an entry of another account and a sticky folder such as `/tmp`. A missing
/// entry, and a disk without permissions, change nothing: whoever writes there goes on. Does
/// nothing on Windows, where the folder's inherited access list decides.
///
/// # Example
/// ```
/// use mangostudio_runtime_core::runtime_home::owner_only::close_to_other_accounts;
///
/// let path = std::env::temp_dir().join(format!("mango-close-doctest-{}", std::process::id()));
/// std::fs::write(&path, b"example").unwrap();
/// close_to_other_accounts(&path);
/// # #[cfg(unix)]
/// # {
/// use std::os::unix::fs::PermissionsExt as _;
/// assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o007, 0);
/// # }
/// std::fs::remove_file(&path).ok();
/// ```
pub fn close_to_other_accounts(path: &Path) {
    #[cfg(unix)]
    platform::close_to_other_accounts(path);
    #[cfg(windows)]
    let _ = path;
}

/// Creates `directory` and the missing folders above it for this account only. A folder that
/// exists keeps its permissions. On Windows a new folder inherits its access list.
///
/// # Errors
/// The `io::Error` from creating a folder.
///
/// # Example
/// ```
/// use mangostudio_runtime_core::runtime_home::owner_only::create_private_dir_all;
///
/// let root = std::env::temp_dir().join(format!("mango-private-dir-doctest-{}", std::process::id()));
/// create_private_dir_all(&root.join("logs")).unwrap();
/// assert!(root.join("logs").is_dir());
/// std::fs::remove_dir_all(&root).ok();
/// ```
pub fn create_private_dir_all(directory: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(directory)
}

/// Options that create a missing file for this account only. A file that exists keeps its
/// permissions. The caller says whether to append or to truncate.
///
/// # Example
/// ```
/// use mangostudio_runtime_core::runtime_home::owner_only::private_file_options;
/// use std::io::Write as _;
///
/// let path = std::env::temp_dir().join(format!("mango-private-doctest-{}", std::process::id()));
/// let mut log = private_file_options().append(true).open(&path).unwrap();
/// log.write_all(b"line\n").unwrap();
/// assert_eq!(std::fs::read(&path).unwrap(), b"line\n");
/// std::fs::remove_file(&path).ok();
/// ```
#[must_use]
pub fn private_file_options() -> std::fs::OpenOptions {
    let mut options = std::fs::OpenOptions::new();
    options.create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options
}
