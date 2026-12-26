//! The installer's child environment: an allowlist over the toolchain-adjusted host snapshot.
//!
//! Inheriting the whole environment would hand a third-party installer every credential this
//! runtime holds.

use std::collections::BTreeMap;

use crate::commands::environment::{NETWORK, allowlisted_entry};

/// Host keys an installer legitimately needs on every platform, besides [`NETWORK`].
const INSTALL_ENV_KEYS: [&str; 14] = [
    "PATH",
    "HOME",
    "SHELL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
    "NVM_DIR",
    "FNM_DIR",
    "BUN_INSTALL",
];

/// win32-only keys: what lets PowerShell start, plus what winget and vendor scripts read.
///
/// `PSModulePath` matters because every Windows recipe runs `powershell`: without it Windows
/// PowerShell 5.1 can hang in module autoload on its first pipeline output (`Write-Output`,
/// `irm … | iex`) until the recipe times out. The Windows CI runner showed this under the install
/// allowlist, and the same allowlist plus `PSModulePath` streamed at once. It names module
/// directories, not credentials.
///
/// The vendor scripts ask `OS` whether this is Windows and the two architecture names which build
/// to fetch: without them Codex's refuses to run, Antigravity's finds no supported processor and
/// Claude's takes the x64 build on ARM64. `PROCESSOR_ARCHITEW6432` is set in 32-bit processes only.
const WIN32_INSTALL_ENV_KEYS: [&str; 15] = [
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "PATHEXT",
    "SystemDrive",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramData",
    "PSModulePath",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_ARCHITEW6432",
];

/// The only keys a recipe's own `env` may set; anything else it sends is dropped.
const RECIPE_ENV_KEYS: [&str; 4] = ["NVM_DIR", "PROFILE", "CODEX_NON_INTERACTIVE", "FNM_DIR"];

/// Filters `source` (the toolchain-adjusted host environment) down to the install allowlist and
/// overlays the constant recipe keys from `recipe`.
///
/// `platform` is the host's `process.platform` value, injected so the win32 allowlist is
/// reachable from tests on any host. A differently-cased `PATH` key (Windows' `Path`) is read
/// case-insensitively and always written back as `PATH`.
///
/// # Example
///
/// ```ignore
/// let source = BTreeMap::from([("Path".into(), "C:\\nodejs".into()), ("TOKEN".into(), "x".into())]);
/// let env = install_environment(&source, &BTreeMap::new(), "win32");
/// assert_eq!(env, BTreeMap::from([("PATH".into(), "C:\\nodejs".into())]));
/// ```
pub(crate) fn install_environment(
    source: &BTreeMap<String, String>,
    recipe: &BTreeMap<String, String>,
    platform: &str,
) -> BTreeMap<String, String> {
    let windows = platform == "win32";
    let win32: &[&str] = if windows {
        &WIN32_INSTALL_ENV_KEYS
    } else {
        &[]
    };
    let path_key = source
        .keys()
        .find(|key| key.eq_ignore_ascii_case("PATH"))
        .map_or("PATH", String::as_str);
    let mut env = BTreeMap::new();
    for key in INSTALL_ENV_KEYS.iter().chain(NETWORK).chain(win32) {
        if *key == "PATH" {
            if let Some(value) = source.get(path_key) {
                env.insert("PATH".to_owned(), value.clone());
            }
            continue;
        }
        // Windows spells some of these its own way (`windir`, not `WINDIR`),
        // and a Windows child environment may not carry two spellings of one
        // name, so each is copied under the name the host uses.
        if let Some((name, value)) = allowlisted_entry(source, key, windows) {
            env.insert(name.clone(), value.clone());
        }
    }
    for key in RECIPE_ENV_KEYS {
        if let Some(value) = recipe.get(key) {
            if windows {
                env.retain(|name, _| !name.eq_ignore_ascii_case(key));
            }
            env.insert(key.to_owned(), value.clone());
        }
    }
    env
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::install_environment;

    fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    /// TS: "passes only allowlisted environment keys plus constant recipe overrides".
    #[test]
    fn passes_only_allowlisted_keys_plus_constant_recipe_overrides() {
        let env = install_environment(
            &map(&[
                ("PATH", "/bin"),
                ("HOME", "/home/tester"),
                ("XDG_CONFIG_HOME", "/home/tester/.config"),
                ("HTTPS_PROXY", "https://proxy.test"),
                ("ANTHROPIC_API_KEY", "secret"),
                ("GITHUB_TOKEN", "secret"),
                ("FNM_DIR", "/home/tester/.local/share/fnm"),
            ]),
            &map(&[
                ("PROFILE", "/dev/null"),
                ("NVM_DIR", "/home/tester/.nvm"),
                ("ANTHROPIC_API_KEY", "still-secret"),
            ]),
            "linux",
        );

        assert_eq!(
            env,
            map(&[
                ("PATH", "/bin"),
                ("HOME", "/home/tester"),
                ("XDG_CONFIG_HOME", "/home/tester/.config"),
                ("HTTPS_PROXY", "https://proxy.test"),
                ("FNM_DIR", "/home/tester/.local/share/fnm"),
                ("PROFILE", "/dev/null"),
                ("NVM_DIR", "/home/tester/.nvm"),
            ]),
            "expected only allowlisted host keys and constant recipe keys"
        );
    }

    #[test]
    fn an_installer_gets_the_proxy_and_the_certificates() {
        let source = map(&[
            ("ALL_PROXY", "socks5h://proxy.test"),
            ("SSL_CERT_DIR", "/etc/company/certs"),
            ("SSL_CERT_FILE", "/etc/company/ca.pem"),
            ("https_proxy", "http://proxy.test"),
        ]);
        assert_eq!(
            install_environment(&source, &BTreeMap::new(), "linux"),
            source,
            "expected every proxy and certificate variable of the host"
        );
    }

    /// TS: "accepts CODEX_NON_INTERACTIVE and FNM_DIR as constant recipe overrides".
    #[test]
    fn accepts_codex_non_interactive_and_fnm_dir_recipe_overrides() {
        let env = install_environment(
            &map(&[("PATH", "/bin")]),
            &map(&[
                ("CODEX_NON_INTERACTIVE", "1"),
                ("FNM_DIR", "/home/tester/.fnm"),
                ("ANTHROPIC_API_KEY", "secret"),
            ]),
            "linux",
        );

        assert_eq!(
            env,
            map(&[
                ("PATH", "/bin"),
                ("CODEX_NON_INTERACTIVE", "1"),
                ("FNM_DIR", "/home/tester/.fnm"),
            ])
        );
    }

    /// TS: "forwards the win32-only keys PowerShell and its installers need, only on win32" and
    /// "selects the win32 environment allowlist from the injected platform".
    #[test]
    fn forwards_win32_keys_only_for_an_injected_win32_platform() {
        let source = map(&[
            ("PATH", "C:\\bin"),
            ("SystemRoot", "C:\\Windows"),
            ("WINDIR", "C:\\Windows"),
            ("ComSpec", "C:\\Windows\\System32\\cmd.exe"),
            ("PATHEXT", ".EXE;.BAT"),
            ("SystemDrive", "C:"),
            ("USERPROFILE", "C:\\Users\\tester"),
            ("LOCALAPPDATA", "C:\\Users\\tester\\AppData\\Local"),
            ("APPDATA", "C:\\Users\\tester\\AppData\\Roaming"),
            ("ProgramFiles", "C:\\Program Files"),
            ("ProgramFiles(x86)", "C:\\Program Files (x86)"),
            ("ProgramData", "C:\\ProgramData"),
            (
                "PSModulePath",
                "C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules",
            ),
            ("OS", "Windows_NT"),
            ("PROCESSOR_ARCHITECTURE", "x86"),
            ("PROCESSOR_ARCHITEW6432", "AMD64"),
        ]);

        assert_eq!(
            install_environment(&source, &BTreeMap::new(), "win32"),
            source,
            "expected every win32 key forwarded on win32"
        );
        assert_eq!(
            install_environment(&source, &BTreeMap::new(), "linux"),
            map(&[("PATH", "C:\\bin")]),
            "expected only PATH forwarded off win32"
        );
    }

    /// Regression: the win32 allowlist was matched by exact name, so Windows'
    /// own `windir` spelling never matched `WINDIR` and the installer ran
    /// without it. Each variable is copied once, under the host's spelling.
    #[test]
    fn win32_keys_match_the_hosts_own_spelling_once() {
        let source = map(&[
            ("PATH", "C:\\bin"),
            ("windir", "C:\\Windows"),
            ("Http_Proxy", "http://proxy.test"),
            ("Nvm_Dir", "C:\\nvm-host"),
        ]);
        let recipe = map(&[("NVM_DIR", "C:\\nvm-recipe")]);

        let env = install_environment(&source, &recipe, "win32");

        assert_eq!(
            env,
            map(&[
                ("PATH", "C:\\bin"),
                ("windir", "C:\\Windows"),
                ("Http_Proxy", "http://proxy.test"),
                ("NVM_DIR", "C:\\nvm-recipe"),
            ]),
            "expected each variable forwarded once: windir and the proxy under the host's \
             spelling, the recipe's NVM_DIR replacing the host's Nvm_Dir"
        );
        assert_eq!(
            install_environment(&source, &BTreeMap::new(), "linux"),
            map(&[("PATH", "C:\\bin")]),
            "expected exact-name matching off win32"
        );
    }

    /// Regression on the real host, through the chain `install.run` builds its
    /// environment with: Windows defines `windir` in lowercase, so the exact
    /// `WINDIR` allowlist entry dropped it from every installer.
    #[cfg(windows)]
    #[test]
    fn the_real_windows_host_forwards_windir_to_an_installer() {
        use crate::commands::toolchain::{NativeToolchainFs, build};

        let host = crate::probing::host::build_runtime_path_env(None);
        let source = build(&host, None, &NativeToolchainFs);
        let env = install_environment(&source, &BTreeMap::new(), &host.platform);

        let spelled = |env: &BTreeMap<String, String>| -> Vec<String> {
            env.keys()
                .filter(|name| name.eq_ignore_ascii_case("WINDIR"))
                .cloned()
                .collect()
        };
        assert_eq!(
            spelled(&env),
            spelled(&source),
            "expected the host's windir forwarded once, under its own spelling | received \
             installer keys {:?}",
            env.keys().collect::<Vec<_>>()
        );
        assert_eq!(
            spelled(&source).len(),
            1,
            "expected a Windows host to define windir once | received host keys {:?}",
            source.keys().collect::<Vec<_>>()
        );
    }

    /// What Codex's and Antigravity's scripts test before they install anything.
    #[cfg(windows)]
    #[test]
    fn a_real_installer_can_tell_that_it_runs_on_windows() {
        use crate::commands::toolchain::{NativeToolchainFs, build};

        let host = crate::probing::host::build_runtime_path_env(None);
        let source = build(&host, None, &NativeToolchainFs);
        let env = install_environment(&source, &BTreeMap::new(), &host.platform);
        let output = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Write-Output \"$env:OS $env:PROCESSOR_ARCHITECTURE\"",
            ])
            .env_clear()
            .envs(&env)
            .output()
            .expect("PowerShell starts under the install environment");

        let shown = String::from_utf8_lossy(&output.stdout);
        let words: Vec<_> = shown.split_whitespace().collect();
        assert!(
            matches!(words[..], ["Windows_NT", "AMD64" | "ARM64"]),
            "expected `Windows_NT` and a 64-bit processor | received {shown:?}"
        );
    }

    /// TS: "reads a differently-cased PATH key and normalizes it to PATH".
    #[test]
    fn reads_a_differently_cased_path_key_and_normalizes_it() {
        let env = install_environment(
            &map(&[("Path", "C:\\nodejs"), ("HOME", "C:\\Users\\tester")]),
            &BTreeMap::new(),
            "linux",
        );

        assert_eq!(
            env,
            map(&[("PATH", "C:\\nodejs"), ("HOME", "C:\\Users\\tester")]),
            "expected the Path value written back under PATH and no Path key"
        );
    }
}
