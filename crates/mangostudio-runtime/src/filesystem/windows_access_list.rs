//! The access list of a file on Windows.

#![allow(
    unsafe_code,
    reason = "Windows reads and sets access lists only through these calls"
)]

use std::fs::File;
use std::os::windows::io::AsRawHandle as _;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;
use windows_sys::Wdk::System::SystemServices::RtlValidRelativeSecurityDescriptor;
use windows_sys::Win32::Foundation::{
    ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, GetKernelObjectSecurity, INHERITED_ACE, SE_DACL_AUTO_INHERIT_REQ,
    SE_DACL_AUTO_INHERITED, SE_DACL_PRESENT, SE_DACL_PROTECTED, SetKernelObjectSecurity,
};

/// Room for the list of almost every file. A longer one is read in a second
/// call; a network share refuses a buffer for the longest one possible.
const USUAL_BYTES: u32 = 1024;

/// An access list that somebody gave the file itself, as the self-relative
/// security descriptor that Windows returns, without the owner.
///
/// A file whose entries all come from its directory has none: a new file there
/// gets the same ones. Where the directory hands down none, the entries that
/// Windows gave the file instead count as its own. A checkpoint carries it in
/// base64.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub(super) struct WindowsAccessList(Vec<u8>);

impl TryFrom<String> for WindowsAccessList {
    type Error = String;

    fn try_from(recorded: String) -> Result<Self, Self::Error> {
        STANDARD
            .decode(&recorded)
            .ok()
            .filter(|descriptor| is_valid(descriptor))
            .map(Self)
            .ok_or_else(|| {
                format!(
                    "expected owner as a security descriptor in base64 | received: {recorded:?}"
                )
            })
    }
}

impl std::fmt::Display for WindowsAccessList {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&STANDARD.encode(&self.0))
    }
}

impl WindowsAccessList {
    /// The list of the open `file`, or `None` if it has none of its own or the
    /// file system has no lists.
    pub(super) fn of(file: &File) -> std::io::Result<Option<Self>> {
        let mut length = USUAL_BYTES;
        loop {
            let room = length;
            let mut buffer = aligned(room as usize);
            // SAFETY: the handle is live for the call, and `buffer` is writable,
            // aligned and at least `room` bytes long.
            let read = unsafe {
                GetKernelObjectSecurity(
                    file.as_raw_handle(),
                    DACL_SECURITY_INFORMATION,
                    buffer.as_mut_ptr().cast(),
                    room,
                    &mut length,
                )
            };
            if read != 0 {
                let descriptor: Vec<u8> = buffer
                    .iter()
                    .flat_map(|word| word.to_ne_bytes())
                    .take(length as usize)
                    .collect();
                return Ok(has_own_entries(&descriptor).then_some(Self(descriptor)));
            }
            let error = std::io::Error::last_os_error();
            match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_INSUFFICIENT_BUFFER) if length > room => {}
                Some(ERROR_INVALID_FUNCTION | ERROR_NOT_SUPPORTED) => return Ok(None),
                _ => return Err(error),
            }
        }
    }

    /// Gives the list to `file`, whose handle needs the right to change it.
    pub(super) fn give_to(&self, file: &File) -> std::io::Result<()> {
        let mut descriptor = self.0.clone();
        if let Some([low, high]) = descriptor.get_mut(2..4) {
            // Without the request Windows drops the mark that the entries from the
            // directory are kept up to date.
            let mut control = u16::from_le_bytes([*low, *high]);
            if control & SE_DACL_AUTO_INHERITED != 0 {
                control |= SE_DACL_AUTO_INHERIT_REQ;
            }
            [*low, *high] = control.to_le_bytes();
        }
        let mut buffer = copied(&descriptor);
        // SAFETY: the handle is live for the call, and `buffer` holds a valid
        // self-relative descriptor: Windows returned it, or `is_valid` checked it.
        let given = unsafe {
            SetKernelObjectSecurity(
                file.as_raw_handle(),
                DACL_SECURITY_INFORMATION,
                buffer.as_mut_ptr().cast(),
            )
        };
        if given == 0 {
            let cause = std::io::Error::last_os_error();
            return Err(std::io::Error::new(
                cause.kind(),
                format!("the file's own access list could not be kept: {cause}"),
            ));
        }
        Ok(())
    }
}

/// A buffer of at least `bytes` bytes, aligned for a security descriptor.
fn aligned(bytes: usize) -> Vec<u64> {
    vec![0; bytes.div_ceil(size_of::<u64>())]
}

fn copied(descriptor: &[u8]) -> Vec<u64> {
    let mut buffer = aligned(descriptor.len());
    for (word, bytes) in buffer.iter_mut().zip(descriptor.chunks(size_of::<u64>())) {
        let mut padded = [0; size_of::<u64>()];
        padded[..bytes.len()].copy_from_slice(bytes);
        *word = u64::from_ne_bytes(padded);
    }
    buffer
}

/// Whether every part of the descriptor lies within it.
fn is_valid(descriptor: &[u8]) -> bool {
    let Ok(length) = u32::try_from(descriptor.len()) else {
        return false;
    };
    let mut buffer = copied(descriptor);
    // SAFETY: `buffer` is aligned and at least `length` bytes long, and the
    // function reads no further than `length`.
    unsafe {
        RtlValidRelativeSecurityDescriptor(
            buffer.as_mut_ptr().cast(),
            length,
            DACL_SECURITY_INFORMATION,
        )
    }
}

/// Whether the list is closed to entries from the directory, or has one that did
/// not come from there. Without any list everybody may do everything, and a new
/// file cannot be opened wider than that.
fn has_own_entries(descriptor: &[u8]) -> bool {
    let number = |at: usize| {
        let bytes = descriptor.get(at..at + 2)?;
        Some(u16::from_le_bytes([bytes[0], bytes[1]]))
    };
    // Revision, a padding byte, the control bits, then four offsets, the last of
    // which is the list's.
    let control = number(2).unwrap_or_default();
    let list = usize::from(number(16).unwrap_or_default());
    if control & SE_DACL_PRESENT == 0 || list == 0 {
        return false;
    }
    if control & SE_DACL_PROTECTED != 0 {
        return true;
    }
    // The list starts with revision, padding, size and the number of entries; an
    // entry with type, flags and size.
    let mut entry = list + 8;
    for _ in 0..number(list + 4).unwrap_or_default() {
        let (Some(flags), Some(size)) = (descriptor.get(entry + 1), number(entry + 2)) else {
            return true;
        };
        if u32::from(*flags) & INHERITED_ACE == 0 {
            return true;
        }
        entry += usize::from(size);
    }
    false
}

/// Gives a test file a list of its own: only its owner may use it, and with
/// `inherits` also those the directory lets in.
#[cfg(test)]
pub(super) fn give_an_own_list(path: &std::path::Path, inherits: bool) {
    let mut command = std::process::Command::new("icacls");
    command.arg(path);
    if !inherits {
        command.arg("/inheritance:r");
    }
    // `S-1-3-4` is whoever owns the file, `S-1-5-19` a system account.
    let output = command
        .args(["/grant", "*S-1-3-4:(F)", "*S-1-5-19:(R)"])
        .output()
        .unwrap();
    assert!(output.status.success(), "(icacls): {output:?}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::scratch_dir;

    #[test]
    fn only_a_list_of_its_own_is_recorded_and_it_is_read_back() {
        let root = scratch_dir("fs-windows-access-list");
        // A directory that hands down nothing gives a new file the entries of the
        // account instead, and those count as the file's own. The temporary
        // directory of a CI runner is one.
        let shared = std::process::Command::new("icacls")
            .arg(&*root)
            .args(["/grant", "*S-1-1-0:(OI)(CI)(F)"])
            .output()
            .unwrap();
        assert!(shared.status.success(), "(icacls): {shared:?}");
        let [plain, added, closed] = ["plain", "added", "closed"].map(|name| root.join(name));
        for path in [&plain, &added, &closed] {
            std::fs::write(path, b"content").unwrap();
        }
        give_an_own_list(&added, true);
        give_an_own_list(&closed, false);
        let list_of = |path| WindowsAccessList::of(&File::open(path).unwrap()).unwrap();

        assert_eq!(list_of(&plain), None);
        for path in [&added, &closed] {
            let list = list_of(path).expect("the file has a list of its own");
            assert_eq!(WindowsAccessList::try_from(list.to_string()), Ok(list));
        }
        assert_ne!(list_of(&added), list_of(&closed));
    }

    /// A closed list that lets the owner do everything and `readers` made-up
    /// accounts read.
    fn long_list(readers: u32) -> WindowsAccessList {
        let entry = |rights: u32, account: &[u32]| {
            let size = 16 + 4 * account.len() as u16;
            let mut entry = vec![0, 0];
            entry.extend(size.to_le_bytes());
            entry.extend(rights.to_le_bytes());
            // Revision, number of parts, then the authority in big endian.
            entry.extend([1, account.len() as u8, 0, 0, 0, 0, 0]);
            entry.push(if account.len() == 1 { 3 } else { 5 });
            entry.extend(account.iter().flat_map(|part| part.to_le_bytes()));
            entry
        };
        let mut entries = entry(0x001F_01FF, &[4]);
        for reader in 0..readers {
            entries.extend(entry(0x0012_0089, &[21, 1, 2, 3, 5000 + reader]));
        }
        let control = 0x8000 | SE_DACL_PRESENT | SE_DACL_PROTECTED;
        let mut descriptor = vec![1, 0];
        descriptor.extend(control.to_le_bytes());
        descriptor.extend([0, 0, 0, 20].map(u32::to_le_bytes).concat());
        descriptor.extend([2, 0]);
        descriptor.extend((entries.len() as u16 + 8).to_le_bytes());
        descriptor.extend((readers as u16 + 1).to_le_bytes());
        descriptor.extend([0, 0]);
        descriptor.extend(entries);
        WindowsAccessList::try_from(STANDARD.encode(descriptor)).unwrap()
    }

    #[test]
    fn a_long_list_is_given_and_read_whole() {
        use std::os::windows::fs::OpenOptionsExt as _;
        use windows_sys::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};

        let root = scratch_dir("fs-windows-access-list-long");
        let path = root.join("file");
        std::fs::write(&path, b"content").unwrap();
        let list = long_list(60);
        assert!(list.0.len() > USUAL_BYTES as usize);
        let file = File::options()
            .access_mode(READ_CONTROL | WRITE_DAC)
            .open(&path)
            .unwrap();
        list.give_to(&file).unwrap();
        assert_eq!(WindowsAccessList::of(&file).unwrap(), Some(list));
    }

    #[test]
    fn a_damaged_list_is_refused() {
        let root = scratch_dir("fs-windows-access-list-damaged");
        let path = root.join("file");
        std::fs::write(&path, b"content").unwrap();
        give_an_own_list(&path, false);
        let WindowsAccessList(whole) = WindowsAccessList::of(&File::open(&path).unwrap())
            .unwrap()
            .unwrap();
        let mut beyond = whole.clone();
        beyond[16..20].copy_from_slice(&0xFFFF_u32.to_le_bytes());
        for damaged in [
            "1000:33".to_owned(),
            String::new(),
            STANDARD.encode(&whole[..whole.len() - 4]),
            STANDARD.encode(beyond),
        ] {
            let refusal = WindowsAccessList::try_from(damaged.clone()).unwrap_err();
            assert!(refusal.contains(&damaged), "{refusal}");
        }
    }
}
