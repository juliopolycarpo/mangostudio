//! Who may use a file. A replacement is a new file under the old name, so it
//! has to be given what the old one had.

use std::fs::{self, File};

#[cfg(unix)]
use base64::Engine as _;
#[cfg(unix)]
use base64::engine::general_purpose::STANDARD;
#[cfg(unix)]
use serde::Deserialize;

#[cfg(windows)]
pub(super) use super::windows_access_list::WindowsAccessList as Ownership;

/// The permissions of a file and whose it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Access {
    /// Unknown for a checkpoint on Windows, where they are the attributes.
    permissions: Option<fs::Permissions>,
    /// Unknown for a checkpoint from before it was recorded. On Windows it is
    /// the access list, and `None` means the one the directory hands down.
    ownership: Option<Ownership>,
}

/// The owner, the group and, on Linux, the POSIX access list as the kernel
/// stores it.
///
/// A checkpoint carries it as `uid:gid` or `uid:gid:<list in base64>`, which
/// nothing but the runtime reads.
#[cfg(unix)]
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub(super) struct Ownership {
    uid: u32,
    gid: u32,
    list: Option<Vec<u8>>,
}

#[cfg(unix)]
impl TryFrom<String> for Ownership {
    type Error = String;

    fn try_from(recorded: String) -> Result<Self, Self::Error> {
        let mut parts = recorded.splitn(3, ':');
        let mut id = || parts.next().and_then(|id| id.parse().ok());
        let (uid, gid) = (id(), id());
        let list = parts.next().map(|list| STANDARD.decode(list)).transpose();
        match (uid, gid, list) {
            (Some(uid), Some(gid), Ok(list)) => Ok(Self { uid, gid, list }),
            _ => Err(format!(
                "expected owner as uid:gid or uid:gid:<base64> | received: {recorded:?}"
            )),
        }
    }
}

#[cfg(unix)]
impl std::fmt::Display for Ownership {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}:{}", self.uid, self.gid)?;
        match &self.list {
            Some(list) => write!(formatter, ":{}", STANDARD.encode(list)),
            None => Ok(()),
        }
    }
}

impl Access {
    /// What the open `file` has.
    pub(super) fn of(file: &File) -> std::io::Result<Self> {
        let metadata = file.metadata()?;
        #[cfg(unix)]
        let ownership = {
            use std::os::unix::fs::MetadataExt as _;

            Some(Ownership {
                uid: metadata.uid(),
                gid: metadata.gid(),
                list: access_list::read(file)?,
            })
        };
        #[cfg(windows)]
        let ownership = Ownership::of(file)?;
        Ok(Self {
            permissions: Some(metadata.permissions()),
            ownership,
        })
    }

    /// What a checkpoint recorded, or `None` where there is nothing to apply.
    pub(super) fn recorded(mode: Option<u32>, ownership: Option<Ownership>) -> Option<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;

            mode.map(|mode| Self {
                permissions: Some(fs::Permissions::from_mode(mode & 0o7777)),
                ownership,
            })
        }
        #[cfg(windows)]
        {
            let _ = mode;
            ownership.map(|ownership| Self {
                permissions: None,
                ownership: Some(ownership),
            })
        }
    }

    /// The same with what `other` has wherever this one's is unknown.
    pub(super) fn or_else_of(mut self, other: Option<&Self>) -> Self {
        if let Some(other) = other {
            self.permissions = self.permissions.or_else(|| other.permissions.clone());
            self.ownership = self.ownership.or_else(|| other.ownership.clone());
        }
        self
    }

    /// The permission bits a checkpoint records, set-ID and sticky included.
    /// `None` on Windows, which has none.
    pub(super) fn mode(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;

            Some(self.permissions.as_ref()?.mode() & 0o7777)
        }
        #[cfg(not(unix))]
        None
    }

    /// The [`Ownership`] a checkpoint records.
    pub(super) fn ownership(&self) -> Option<String> {
        self.ownership.as_ref().map(ToString::to_string)
    }

    /// Gives this access to `file`. On POSIX only its owner may open it so far;
    /// on Windows it already has the access list, see `create_with` in `io.rs`.
    ///
    /// Only root may give a file away, and others only to a group they are in.
    /// What cannot be kept is left out, and [`narrowed`] then makes sure that
    /// nobody is let in who was not before.
    pub(super) fn apply(&self, file: &File) -> std::io::Result<()> {
        let Some(permissions) = self.permissions.clone() else {
            return Ok(());
        };
        #[cfg(unix)]
        if let Some(ownership) = &self.ownership {
            use std::os::unix::fs::PermissionsExt as _;

            let mode = apply_ownership(ownership, permissions.mode() & 0o7777, file)?;
            return file.set_permissions(fs::Permissions::from_mode(mode));
        }
        file.set_permissions(permissions)
    }

    /// The access list a new file has to be given, if its directory does not
    /// hand down the right one.
    #[cfg(windows)]
    pub(super) fn windows_list(&self) -> Option<&Ownership> {
        self.ownership.as_ref()
    }
}

/// Gives `file` the owner, group and access list as far as that is allowed, and
/// returns the mode it may have then. That has to be set last: a new owner
/// clears the set-ID bits, and an access list replaces the others.
#[cfg(unix)]
fn apply_ownership(ownership: &Ownership, mode: u32, file: &File) -> std::io::Result<u32> {
    use std::os::unix::fs::{MetadataExt as _, fchown};

    let Ownership { uid, gid, list } = ownership;
    let created = file.metadata()?;
    // The metadata read afterwards says what a refusal left.
    if created.gid() != *gid {
        let _ = fchown(file, None, Some(*gid));
    }
    if created.uid() != *uid {
        let _ = fchown(file, Some(*uid), None);
    }
    let given = file.metadata()?;
    let (keeps_owner, keeps_group) = (given.uid() == *uid, given.gid() == *gid);
    let keeps_list = match list {
        Some(list) if keeps_group && access_list::write(file, list) => true,
        // The directory may have given the new file a list of its own.
        _ => {
            access_list::remove(file)?;
            list.is_none()
        }
    };
    let mut mode = mode;
    if !keeps_group || !keeps_list {
        mode = narrowed(mode, list.as_deref());
    }
    if !keeps_owner {
        mode &= !0o4000;
    }
    if !keeps_group {
        mode &= !0o2000;
    }
    Ok(mode)
}

/// The mode for a file that lost its group or its access list. Whoever they
/// named is now one of the others, and somebody else is the group, so both get
/// only what everybody had.
#[cfg(unix)]
fn narrowed(mode: u32, list: Option<&[u8]>) -> u32 {
    let listed = list.map_or(0o7, access_list::common_permissions);
    let common = (mode >> 3) & mode & 0o7 & listed;
    (mode & 0o7700) | (common << 3) | common
}

/// The POSIX access list in the extended attribute where Linux keeps it.
#[cfg(target_os = "linux")]
mod access_list {
    use std::fs::File;

    use rustix::fs::{XattrFlags, fgetxattr, fremovexattr, fsetxattr};
    use rustix::io::Errno;

    const NAME: &str = "system.posix_acl_access";
    /// The largest value an extended attribute can have.
    const MAX_BYTES: usize = 64 * 1024;
    /// Version number, then entries of tag, permissions (both `u16`) and id.
    const HEADER_BYTES: usize = 4;
    const ENTRY_BYTES: usize = 8;
    const TAG_OWNER: u16 = 1;

    /// Whether the error says that there is no list, or that there cannot be one.
    fn has_none(error: Errno) -> bool {
        matches!(error, Errno::NODATA | Errno::OPNOTSUPP | Errno::NOSYS)
    }

    pub(super) fn read(file: &File) -> std::io::Result<Option<Vec<u8>>> {
        let mut list = vec![0; MAX_BYTES];
        match fgetxattr(file, NAME, list.as_mut_slice()) {
            Ok(length) => {
                list.truncate(length);
                list.shrink_to_fit();
                Ok(Some(list))
            }
            Err(error) if has_none(error) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn write(file: &File, list: &[u8]) -> bool {
        fsetxattr(file, NAME, list, XattrFlags::empty()).is_ok()
    }

    pub(super) fn remove(file: &File) -> std::io::Result<()> {
        match fremovexattr(file, NAME) {
            Err(error) if !has_none(error) => Err(error.into()),
            _ => Ok(()),
        }
    }

    /// The permissions that every entry but the owner's has.
    pub(super) fn common_permissions(list: &[u8]) -> u32 {
        let entries = list.get(HEADER_BYTES..).unwrap_or_default();
        entries
            .as_chunks::<ENTRY_BYTES>()
            .0
            .iter()
            .filter(|entry| u16::from_le_bytes([entry[0], entry[1]]) != TAG_OWNER)
            .fold(0o7, |common, entry| {
                common & u32::from(u16::from_le_bytes([entry[2], entry[3]]))
            })
    }
}

/// macOS has access lists of another kind, which are not copied.
#[cfg(all(unix, not(target_os = "linux")))]
mod access_list {
    use std::fs::File;

    pub(super) fn read(_: &File) -> std::io::Result<Option<Vec<u8>>> {
        Ok(None)
    }

    pub(super) fn write(_: &File, _: &[u8]) -> bool {
        false
    }

    pub(super) fn remove(_: &File) -> std::io::Result<()> {
        Ok(())
    }

    pub(super) fn common_permissions(_: &[u8]) -> u32 {
        0
    }
}

/// `owner rw-, user 12345 <named>, group ---, mask rw-, other <other>`, as
/// `setfacl` stores it.
#[cfg(all(test, target_os = "linux"))]
fn example_list(named: u16, other: u16) -> Vec<u8> {
    const UNNAMED: u32 = u32::MAX;

    let entries = [
        (1, 6, UNNAMED),
        (2, named, 12345),
        (4, 0, UNNAMED),
        (0x10, 6, UNNAMED),
        (0x20, other, UNNAMED),
    ];
    let mut list = 2_u32.to_le_bytes().to_vec();
    for (tag, permissions, id) in entries {
        list.extend(u16::to_le_bytes(tag));
        list.extend(permissions.to_le_bytes());
        list.extend(id.to_le_bytes());
    }
    list
}

/// Gives a test file another group than new files get, if this process is in
/// one, and an access list, if the file system has them.
#[cfg(all(test, target_os = "linux"))]
pub(super) fn give_a_group_and_a_list(path: &std::path::Path) {
    let file = File::open(path).unwrap();
    if nix::unistd::geteuid().is_root() {
        std::os::unix::fs::fchown(&file, Some(12345), Some(12345)).unwrap();
    }
    let own = nix::unistd::getegid();
    let groups = nix::unistd::getgroups().unwrap();
    if let Some(other) = groups.into_iter().find(|group| *group != own) {
        std::os::unix::fs::fchown(&file, None, Some(other.as_raw())).unwrap();
    } else {
        eprintln!("not covered: this process is in one group only");
    }
    if !access_list::write(&file, &example_list(6, 0)) {
        eprintln!("not covered: the scratch directory cannot hold access lists");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn ownership_is_read_back_as_recorded_and_anything_else_is_refused() {
        for list in [None, Some(vec![2, 0, 0, 0])] {
            let ownership = Ownership {
                uid: 1000,
                gid: 33,
                list,
            };
            assert_eq!(Ownership::try_from(ownership.to_string()), Ok(ownership));
        }
        for malformed in ["", "1000", "1000:", "me:33", "1000:33:not base64", "-1:33"] {
            let refusal = Ownership::try_from(malformed.to_owned()).unwrap_err();
            assert!(refusal.contains(malformed), "{refusal}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_lost_group_leaves_only_what_everybody_had() {
        for (before, after) in [
            (0o644, 0o644),
            (0o664, 0o644),
            (0o640, 0o600),
            (0o775, 0o755),
            (0o604, 0o600),
        ] {
            let received = narrowed(before, None);
            assert_eq!(
                received, after,
                "(mode {before:o}): expected {after:o} | received: {received:o}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::*;
        use crate::test_support::scratch_dir;

        #[test]
        fn a_lost_list_leaves_only_what_everybody_had() {
            // Without the list the mask in the group bits would let the group in.
            assert_eq!(narrowed(0o660, Some(&example_list(6, 0))), 0o600);
            assert_eq!(narrowed(0o664, Some(&example_list(0, 4))), 0o600);
        }

        #[test]
        fn a_list_the_directory_hands_down_is_removed() {
            let root = scratch_dir("fs-access-inherited-list");
            let [plain, listed] = ["plain", "listed"].map(|name| root.join(name));
            let plain = File::create(&plain).unwrap();
            let listed = File::create(&listed).unwrap();
            if !access_list::write(&listed, &example_list(6, 0)) {
                eprintln!("skipped: the scratch directory cannot hold access lists");
                return;
            }
            Access::of(&plain).unwrap().apply(&listed).unwrap();
            assert_eq!(Access::of(&listed).unwrap(), Access::of(&plain).unwrap());
        }

        #[test]
        fn a_group_this_process_may_not_give_lets_nobody_else_in() {
            if nix::unistd::geteuid().is_root() {
                eprintln!("skipped: root may give a file to every group");
                return;
            }
            let root = scratch_dir("fs-access-foreign-group");
            let file = File::create(root.join("file")).unwrap();
            for (recorded, expected) in [(None, 0o640), (Some(example_list(6, 4)), 0o664)] {
                let ownership = Ownership {
                    uid: 0,
                    gid: 0,
                    list: recorded,
                };
                let access = Access::recorded(Some(0o6000 | expected), Some(ownership)).unwrap();
                access.apply(&file).unwrap();
                let mode = Access::of(&file).unwrap().mode().unwrap();
                assert_eq!(mode, 0o600, "expected 600 | received: {mode:o}");
            }
        }
    }
}
