//! The installer script a hub sends with `install.run`: decoding it, and the private temporary
//! file it lives in while its step runs.

use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use mango_protocol::error::RemoteError;
use serde::Deserialize;

use crate::filesystem::{create_private_dir, open_new_private};
use crate::hex::hex;
use crate::tool_argument::invalid_argument;

/// `INSTALL_SCRIPT_MAX_BYTES`: the largest script one run may carry.
pub(super) const MAX_SCRIPT_BYTES: usize = 2 * 1024 * 1024;

const SCRIPT_DIR_PREFIX: &str = "mangostudio-installer-";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ScriptParams {
    content_base64: String,
    extension: ScriptExtension,
}

/// A closed set, so no part of the file's name comes from the request as text.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ScriptExtension {
    Sh,
    Ps1,
}

/// A decoded script that is not on disk yet.
pub(super) struct InstallScript {
    bytes: Vec<u8>,
    extension: ScriptExtension,
}

impl InstallScript {
    /// Decodes and bounds the script. Errors name sizes only, never the content.
    pub(super) fn decode(params: &ScriptParams) -> Result<Self, RemoteError> {
        let encoded = params.content_base64.len();
        let bytes = STANDARD.decode(&params.content_base64).map_err(|_| {
            invalid_argument(
                &format!("script.contentBase64 of {encoded} characters"),
                "standard base64 with padding",
            )
        })?;
        if bytes.is_empty() || bytes.len() > MAX_SCRIPT_BYTES {
            return Err(invalid_argument(
                &format!("script of {} bytes", bytes.len()),
                &format!("a script of 1 to {MAX_SCRIPT_BYTES} bytes"),
            ));
        }
        Ok(Self {
            bytes,
            extension: params.extension,
        })
    }

    /// Writes the script to a new directory under `parent` that only this account can enter.
    /// The file is removed with the returned [`ScriptFile`].
    ///
    /// ```ignore
    /// let file = script.write_private(&std::env::temp_dir())?;
    /// request.args.push(file.path().into());
    /// ```
    pub(super) fn write_private(&self, parent: &Path) -> io::Result<ScriptFile> {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
        let dir = parent.join(format!("{SCRIPT_DIR_PREFIX}{}", hex(&random)));
        // Creation fails on an existing name, so a directory planted there is never used.
        create_private_dir(&dir)?;
        let name = match self.extension {
            ScriptExtension::Sh => "installer.sh",
            ScriptExtension::Ps1 => "installer.ps1",
        };
        // Owned before the write, so a failed write removes the directory too.
        let file = ScriptFile {
            path: dir.join(name),
            dir,
        };
        open_new_private(&file.path)?.write_all(&self.bytes)?;
        Ok(file)
    }
}

/// A script on disk; dropping it removes the file and its directory.
pub(super) struct ScriptFile {
    dir: PathBuf,
    path: PathBuf,
}

impl ScriptFile {
    pub(super) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ScriptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use mangostudio_runtime_contract::schemas::validate_params;
    use serde_json::{Value, json};

    use super::{InstallScript, MAX_SCRIPT_BYTES, ScriptParams};
    use crate::test_support::ScratchDir;

    fn wire(bytes: &[u8], extension: &str) -> Value {
        json!({ "contentBase64": STANDARD.encode(bytes), "extension": extension })
    }

    fn decode(value: Value) -> Result<InstallScript, String> {
        let params: ScriptParams = serde_json::from_value(value).expect("well-formed params");
        InstallScript::decode(&params).map_err(|error| error.message)
    }

    #[test]
    fn a_script_is_written_privately_under_its_extension_and_removed_on_drop() {
        let parent = ScratchDir::created("install-script-write");
        for extension in ["sh", "ps1"] {
            let file = decode(wire(b"echo hi\n", extension))
                .unwrap()
                .write_private(&parent)
                .unwrap();

            assert_eq!(std::fs::read(file.path()).unwrap(), b"echo hi\n");
            assert_eq!(file.path().extension().unwrap(), extension);
            for private in [file.path(), file.path().parent().unwrap()] {
                assert!(
                    crate::runtime_home::owner_only::is_owner_only(private).unwrap(),
                    "expected {} closed to other accounts | received: open",
                    private.display()
                );
            }

            drop(file);
            assert_eq!(
                std::fs::read_dir(parent.path()).unwrap().count(),
                0,
                "expected the script and its directory removed with the handle"
            );
        }
    }

    #[test]
    fn the_size_limit_is_the_contract_schemas_limit() {
        let run = |bytes: usize| {
            json!({
                "runId": "run-1",
                "argv": ["bash"],
                "timeoutMs": 1000,
                "logPath": "install.log",
                "script": wire(&vec![b'#'; bytes], "sh"),
            })
        };
        assert!(decode(wire(&vec![b'#'; MAX_SCRIPT_BYTES], "sh")).is_ok());
        assert!(
            validate_params("install.run", &run(MAX_SCRIPT_BYTES)).is_ok(),
            "expected the schema to accept {MAX_SCRIPT_BYTES} bytes"
        );
        // The schema counts base64 characters, four for every three bytes.
        assert!(
            validate_params("install.run", &run(MAX_SCRIPT_BYTES + 3)).is_err(),
            "expected the schema to refuse {} bytes",
            MAX_SCRIPT_BYTES + 3
        );
    }

    #[test]
    fn a_refused_script_is_described_by_size_and_never_by_content() {
        let malformed = json!({ "contentBase64": "s3cret!", "extension": "sh" });
        let cases = [
            (malformed, "script.contentBase64 of 7 characters"),
            (wire(b"", "sh"), "script of 0 bytes"),
            (
                wire(&vec![b'#'; MAX_SCRIPT_BYTES + 1], "sh"),
                "script of 2097153 bytes",
            ),
        ];
        for (value, expected) in cases {
            let message = decode(value).err().expect("expected a refusal");
            assert!(
                message.contains(expected) && !message.contains("s3cret"),
                "expected a refusal naming {expected:?} without the content | received {message:?}"
            );
        }
    }
}
