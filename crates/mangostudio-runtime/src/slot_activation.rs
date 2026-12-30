//! Making one published version the slot's `current` and recording it, shared by
//! `install` and the live update commit.

use std::io;
use std::path::Path;

use serde_json::Value;

use crate::runtime_home::{
    RuntimeSlot, WriteError, slot_dir, slot_version_binary_path, write_runtime_slot_config,
};
use crate::slot_publish::{activate_slot_current, prune_slot_versions, restore_slot_current};

/// The published binary a slot is about to run.
pub(crate) struct PublishedVersion<'a> {
    pub version: &'a str,
    pub digest: &'a str,
    /// The commit the binary was built from. `None` clears the one an earlier binary recorded.
    pub source_sha: Option<&'a str>,
}

/// Why [`activate_and_record`] did not leave the new version recorded.
#[derive(Debug)]
pub(crate) enum ActivationError {
    /// `current` could not be moved; nothing was recorded.
    Activate(io::Error),
    /// `runtime.json` could not be written, so `current` was put back.
    Record(WriteError),
    /// `runtime.json` could not be written and neither could the old `current`.
    RecordAndRestore {
        record: WriteError,
        restore: io::Error,
        slot_dir: std::path::PathBuf,
    },
}

impl std::fmt::Display for ActivationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Activate(error) => write!(formatter, "could not activate the version: {error}"),
            Self::Record(error) => write!(
                formatter,
                "could not write runtime.json ({error}); restored the previous current pointer."
            ),
            Self::RecordAndRestore {
                record,
                restore,
                slot_dir,
            } => write!(
                formatter,
                "could not write runtime.json ({record}) and could not restore current \
                 ({restore}); inspect {} before retrying.",
                slot_dir.display()
            ),
        }
    }
}

impl std::error::Error for ActivationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Activate(error) => Some(error),
            Self::Record(record) | Self::RecordAndRestore { record, .. } => Some(record),
        }
    }
}

/// Points `current` at an already published version, records it in `runtime.json`, and prunes
/// what neither it nor the version it replaced needs. The caller holds the slot update lock.
///
/// # Errors
/// See [`ActivationError`]. The previous `current` is back in place unless it says otherwise.
///
/// ```ignore
/// let published = PublishedVersion { version: "1.2.0", digest: &digest, source_sha: None };
/// activate_and_record(RuntimeSlot::Remote, home, &published)?;
/// ```
pub(crate) fn activate_and_record(
    slot: RuntimeSlot,
    mango_home: &Path,
    published: &PublishedVersion<'_>,
) -> Result<(), ActivationError> {
    let root = slot_dir(slot, mango_home);
    let previous =
        activate_slot_current(&root, published.version).map_err(ActivationError::Activate)?;
    let binary = slot_version_binary_path(slot, published.version, mango_home);
    let updates = [
        ("version", Some(Value::from(published.version))),
        ("binaryPath", Some(Value::from(binary.to_string_lossy()))),
        ("digest", Some(Value::from(published.digest))),
        ("sourceSha", published.source_sha.map(Value::from)),
    ];
    if let Err(record) = write_runtime_slot_config(slot, mango_home, &updates) {
        return Err(match restore_slot_current(&root, previous.as_deref()) {
            Ok(()) => ActivationError::Record(record),
            Err(restore) => ActivationError::RecordAndRestore {
                record,
                restore,
                slot_dir: root,
            },
        });
    }
    let _ = prune_slot_versions(&root, published.version, previous.as_deref());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::slot_publish::{publish_slot_binary, read_slot_current};
    use crate::test_support::scratch_dir;

    fn publish(slot_root: &Path, version: &str) {
        std::fs::create_dir_all(slot_root).unwrap();
        let source = slot_root.join("source");
        std::fs::write(&source, version).unwrap();
        publish_slot_binary(slot_root, version, &source).unwrap();
    }

    #[test]
    fn a_failed_record_puts_the_previous_version_back_and_says_so() {
        let home = scratch_dir("activation-rollback");
        let root = slot_dir(RuntimeSlot::Remote, &home);
        publish(&root, "1.0.0");
        publish(&root, "1.1.0");
        activate_slot_current(&root, "1.0.0").unwrap();
        // A directory at the config path makes its atomic replacement fail.
        std::fs::create_dir(root.join("runtime.json")).unwrap();

        let published = PublishedVersion {
            version: "1.1.0",
            digest: "sha256:00",
            source_sha: None,
        };
        let error = activate_and_record(RuntimeSlot::Remote, &home, &published)
            .expect_err("runtime.json cannot be written");

        assert!(
            matches!(error, ActivationError::Record(_)),
            "expected Record | received: {error:?}"
        );
        assert_eq!(
            read_slot_current(&root).unwrap().as_deref(),
            Some("1.0.0"),
            "expected current back at 1.0.0 | received the version above"
        );
    }

    #[test]
    fn a_failed_restore_reports_both_failures() {
        let error = ActivationError::RecordAndRestore {
            record: WriteError::Io(io::Error::other("config disk full")),
            restore: io::Error::other("pointer refused"),
            slot_dir: "slots/remote".into(),
        };
        let message = error.to_string();
        for part in ["config disk full", "pointer refused", "slots/remote"] {
            assert!(
                message.contains(part),
                "expected {part:?} in the message | received: {message:?}"
            );
        }
    }
}
