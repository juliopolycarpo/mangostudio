//! The text of the Windows slot shim, `<slot>\mangostudio-runtime.cmd`.
//!
//! cmd.exe reads a batch file line by line, reopening it after each command and going on at the
//! old byte offset. An update replaces the shim while the runtime it started still runs, so what
//! cmd.exe reads next comes from the new file.
//!
//! The guarded form is safe on both sides of that:
//!
//! - Its command line ends the batch itself (`call exit /b %errorlevel%`), so cmd.exe never
//!   reopens it. A plain `exit /b` on that line reports 0 to `cmd /c`.
//! - A cmd.exe still running the one-line legacy form resumes inside the padding of the guarded
//!   one, reads `@exit /b %errorlevel%` and leaves with the runtime's exit code.
//!
//! Runtimes that predate the guarded form accept only the legacy text, so it is still written
//! for a binary without [`READER_MARKER`].

use std::hint::black_box;

use crate::runtime_home::binary_name;

/// Spaces ahead of the resume line. The offset cmd.exe resumes at is the length of the legacy
/// shim it was running, at most 111 bytes with a 64-byte version.
const PADDING: usize = 128;

/// A shim longer than this is not one this runtime wrote.
pub(super) const MAX_LENGTH: u64 = 512;

/// A runtime binary that holds these bytes reads the guarded form.
static READER_MARKER: [u8; 41] = *b"mangostudio-runtime:reads-guarded-shim:v1";

/// The text older runtimes write, and the only one they read.
pub(super) fn legacy_body(version: &str) -> Vec<u8> {
    format!("@echo off\r\n\"%~dp0{version}\\{}\" %*\r\n", binary_name()).into_bytes()
}

pub(super) fn guarded_body(version: &str) -> Vec<u8> {
    format!(
        "{}\"%~dp0{version}\\{}\" %* & call exit /b %%errorlevel%%\r\n",
        guarded_head(),
        binary_name()
    )
    .into_bytes()
}

fn guarded_head() -> String {
    format!(
        "@echo off\r\n@goto run\r\n{:PADDING$}@exit /b %errorlevel%\r\n:run\r\n",
        ""
    )
}

/// The version bytes of either form, or `None` when `body` is neither.
pub(super) fn version_in(body: &[u8]) -> Option<&[u8]> {
    // Also what keeps the marker in every binary that can read a shim.
    black_box(&READER_MARKER);
    let guarded = format!("{}\"%~dp0", guarded_head());
    let (rest, tail) = match body.strip_prefix(guarded.as_bytes()) {
        Some(rest) => (rest, " & call exit /b %%errorlevel%%"),
        None => (body.strip_prefix(b"@echo off\r\n\"%~dp0")?, ""),
    };
    rest.strip_suffix(format!("\\{}\" %*{tail}\r\n", binary_name()).as_bytes())
}

/// Whether the runtime in `binary` reads the guarded form.
pub(super) fn reads_guarded_form(binary: &[u8]) -> bool {
    let marker: &[u8] = black_box(&READER_MARKER);
    binary.windows(marker.len()).any(|window| window == marker)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONGEST_VERSION: &str =
        "1234567890123456789012345678901234567890123456789012345678901234";

    #[test]
    fn both_forms_name_their_version() {
        for body in [legacy_body("1.2.0"), guarded_body("1.2.0")] {
            assert_eq!(
                version_in(&body),
                Some(&b"1.2.0"[..]),
                "expected version 1.2.0 | received shim: {:?}",
                String::from_utf8_lossy(&body)
            );
        }
    }

    #[test]
    fn an_edited_shim_names_no_version() {
        let guarded = String::from_utf8(guarded_body("1.2.0")).unwrap();
        for edited in [
            guarded.replace(" & call exit /b %%errorlevel%%", " & exit /b"),
            guarded.replace("@goto run", "@goto other"),
            "@echo off\r\n\"C:\\elsewhere\\runtime.exe\" %*\r\n".to_owned(),
        ] {
            assert_eq!(
                version_in(edited.as_bytes()),
                None,
                "expected no version | received shim: {edited:?}"
            );
        }
    }

    /// cmd.exe goes on at the length of the legacy shim it was running: that byte has to fall in
    /// the padding, so the next thing it runs is the line that keeps the exit code.
    #[test]
    fn every_legacy_length_resumes_in_the_padding() {
        let body = guarded_body("1.2.0");
        let exit_line = b"@exit /b %errorlevel%";
        let exit_at = body
            .windows(exit_line.len())
            .position(|window| window == exit_line)
            .unwrap();
        for version in ["1", "0.2.0", LONGEST_VERSION] {
            let resume = legacy_body(version).len();
            assert!(
                resume <= exit_at
                    && body[resume..exit_at].iter().all(|byte| *byte == b' ')
                    && body[exit_at - PADDING] == b' ',
                "expected offset {resume} inside the padding that ends at {exit_at}"
            );
        }
        let longest = guarded_body(LONGEST_VERSION).len() as u64;
        assert!(
            longest <= MAX_LENGTH,
            "expected at most {MAX_LENGTH} bytes | received {longest}"
        );
    }

    #[test]
    fn only_a_binary_holding_the_marker_reads_the_guarded_form() {
        assert!(!reads_guarded_form(b"an older runtime"));
        let mut newer = b"a newer runtime ".to_vec();
        newer.extend_from_slice(&READER_MARKER);
        assert!(reads_guarded_form(&newer));
    }
}
