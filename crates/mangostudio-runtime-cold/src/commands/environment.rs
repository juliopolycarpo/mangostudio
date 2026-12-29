//! Explicit child environments; no process-global environment reads here.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;

/// The proxy and the certificates a child needs to reach a server from this machine's network. Git,
/// GitHub CLI and installers all get them.
pub const NETWORK: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

/// What Git and GitHub CLI both need to run, besides [`NETWORK`].
///
/// Nothing here may name a command or another repository: `GIT_SSH_COMMAND`, `GIT_ASKPASS`,
/// `GIT_PROXY_COMMAND`, `GIT_CONFIG_COUNT`, `GIT_DIR` and `GIT_WORK_TREE` stay out.
const COMMON: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SystemRoot",
    "SYSTEMROOT",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CONFIG_HOME",
    "SSH_AUTH_SOCK",
];
const GIT: &[&str] = &[
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "PROGRAMDATA",
    "GNUPGHOME",
    "GPG_TTY",
    "GIT_SSL_CAINFO",
    "GIT_SSL_CAPATH",
    "GIT_PROXY_SSL_CAINFO",
    // Credential helpers: the libsecret ones find the session bus at `$XDG_RUNTIME_DIR/bus`, and
    // `git credential-cache` keeps its socket under `XDG_CACHE_HOME`. `DBUS_SESSION_BUS_ADDRESS`
    // stays out: libdbus runs the program that a `unixexec:` address names.
    "XDG_RUNTIME_DIR",
    "XDG_CACHE_HOME",
];
const GH: &[&str] = &["APPDATA", "GH_CONFIG_DIR", "GH_HOST"];

/// Exact-name shell overrides. An explicit deny always wins.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct ShellEnvPolicy {
    /// Credential-looking names the operator explicitly allows.
    #[serde(default)]
    pub allow: Vec<String>,
    /// Names withheld even when explicitly allowed.
    #[serde(default)]
    pub deny: Vec<String>,
}

/// Filters a captured environment before invoking a user shell.
///
/// # Example
///
/// ```
/// use std::collections::BTreeMap;
/// use mangostudio_runtime_cold::commands::environment::{shell, ShellEnvPolicy};
/// let source = BTreeMap::from([("API_KEY".into(), "private".into())]);
/// assert!(shell(&source, &ShellEnvPolicy::default()).is_empty());
/// ```
pub fn shell(
    source: &BTreeMap<String, String>,
    policy: &ShellEnvPolicy,
) -> BTreeMap<String, String> {
    source
        .iter()
        .filter(|(key, value)| {
            !policy.deny.contains(key) && (policy.allow.contains(key) || !secret(key, value))
        })
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

fn secret(key: &str, value: &str) -> bool {
    static KEY: OnceLock<Regex> = OnceLock::new();
    static URL: OnceLock<Regex> = OnceLock::new();
    let key_pattern = KEY.get_or_init(|| {
        Regex::new(
        "(?i:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)"
    ).expect("constant credential-name regex")
    });
    let url_pattern = URL.get_or_init(|| {
        // Match ECMAScript whitespace: it includes BOM and excludes NEL.
        Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://[^/?#@[\s--\u{0085}]\u{feff}]*:[^/?#@[\s--\u{0085}]\u{feff}]*@")
            .expect("constant credential-URL regex")
    });
    key_pattern.is_match(key) || url_pattern.is_match(value)
}

/// Keeps Git's configuration, signing, and SSH context without other credentials.
///
/// # Example
///
/// ```
/// let env = mangostudio_runtime_cold::commands::environment::git(&Default::default());
/// assert_eq!(env["GIT_TERMINAL_PROMPT"], "0");
/// ```
pub fn git(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = selected(source, GIT);
    env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    env.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());
    env
}

/// Keeps GitHub CLI's own login configuration and omits injected token variables.
///
/// # Example
///
/// ```
/// let env = mangostudio_runtime_cold::commands::environment::gh(&Default::default());
/// assert_eq!(env["GH_PROMPT_DISABLED"], "1");
/// ```
pub fn gh(source: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut env = selected(source, GH);
    for key in ["GH_PROMPT_DISABLED", "GH_NO_UPDATE_NOTIFIER", "NO_COLOR"] {
        env.insert(key.into(), "1".into());
    }
    env
}

fn selected(source: &BTreeMap<String, String>, extra: &[&str]) -> BTreeMap<String, String> {
    selected_with_case(source, extra, cfg!(windows))
}

/// Copies each allowlisted variable under the name `source` spells it.
///
/// Windows names are case-insensitive and keep their own casing, so
/// `%ProgramData%` arrives as `ProgramData`, never `PROGRAMDATA`. With
/// `fold_case`, an exact name wins and a case-insensitive one is the fallback;
/// both resolve to the source's single entry, so `SystemRoot` and `SYSTEMROOT`
/// never become two variables in the child's environment block.
fn selected_with_case(
    source: &BTreeMap<String, String>,
    extra: &[&str],
    fold_case: bool,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in COMMON.iter().chain(NETWORK).chain(extra) {
        if let Some((name, value)) = allowlisted_entry(source, key, fold_case) {
            env.insert(name.clone(), value.clone());
        }
    }
    env.insert("LC_ALL".into(), "C".into());
    env
}

/// The entry of `source` an allowlisted `key` names, under the name `source`
/// spells it: the exact name first and, with `fold_case` (Windows, where
/// variable names are case-insensitive), a case-insensitive match as the
/// fallback. Callers insert the returned name, so two allowlist spellings of
/// one variable (`SystemRoot`, `SYSTEMROOT`) still yield a single entry.
///
/// Usage: with `source = {"windir": "C:\\Windows"}`,
/// `allowlisted_entry(&source, "WINDIR", true)` is `Some(("windir", "C:\\Windows"))`
/// and `allowlisted_entry(&source, "WINDIR", false)` is `None`.
pub fn allowlisted_entry<'a>(
    source: &'a BTreeMap<String, String>,
    key: &str,
    fold_case: bool,
) -> Option<(&'a String, &'a String)> {
    source.get_key_value(key).or_else(|| {
        fold_case
            .then(|| {
                source
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case(key))
            })
            .flatten()
    })
}

/// Sets `entries` in a child environment, a later one winning.
///
/// With `fold_case`, for a Windows child, an entry also replaces every other
/// spelling of its name (`Path` and `PATH`): Windows reads them as one
/// variable, and the runtime refuses to start a child that is given both.
///
/// # Example
///
/// ```
/// use std::collections::BTreeMap;
/// use mangostudio_runtime_cold::commands::environment::overlay;
/// let mut env = BTreeMap::from([("PATH".to_string(), "C:\\host".to_string())]);
/// overlay(&mut env, [("Path".to_string(), "C:\\mine".to_string())], true);
/// assert_eq!(env, BTreeMap::from([("Path".to_string(), "C:\\mine".to_string())]));
/// ```
pub fn overlay(
    env: &mut BTreeMap<String, String>,
    entries: impl IntoIterator<Item = (String, String)>,
    fold_case: bool,
) {
    for (key, value) in entries {
        if fold_case {
            env.retain(|name, _| !name.eq_ignore_ascii_case(&key));
        }
        env.insert(key, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_replaces_other_spellings_only_when_asked_to_fold_case() {
        let host = BTreeMap::from([("PATH".to_string(), "host".to_string())]);
        let rows = [
            ("Path".to_string(), "row".to_string()),
            ("path".to_string(), "secret".to_string()),
        ];
        let mut folded = host.clone();
        overlay(&mut folded, rows.clone(), true);
        assert_eq!(
            folded,
            BTreeMap::from([("path".to_string(), "secret".to_string())]),
            "expected one spelling, the last one set"
        );
        let mut exact = host;
        overlay(&mut exact, rows, false);
        assert_eq!(
            exact.len(),
            3,
            "expected every spelling kept | received {exact:?}"
        );
    }

    #[test]
    fn shell_removes_credentials_and_applies_exact_overrides() {
        let source = BTreeMap::from([
            ("PATH".into(), "/bin".into()),
            ("API_KEY".into(), "secret".into()),
            (
                "DATABASE_URL".into(),
                "postgres://user:password@host/db".into(),
            ),
            ("BASE_URL".into(), "https://host/".into()),
        ]);
        let sanitized = shell(&source, &ShellEnvPolicy::default());
        assert_eq!(
            sanitized.keys().map(String::as_str).collect::<Vec<_>>(),
            ["BASE_URL", "PATH"]
        );
        let policy = ShellEnvPolicy {
            allow: vec!["API_KEY".into(), "DATABASE_URL".into()],
            deny: vec!["API_KEY".into()],
        };
        let overridden = shell(&source, &policy);
        assert!(!overridden.contains_key("API_KEY"));
        assert_eq!(overridden["DATABASE_URL"], source["DATABASE_URL"]);
    }

    #[test]
    fn allowlisted_entry_prefers_the_exact_name_and_folds_case_only_when_asked() {
        let source = BTreeMap::from([
            ("windir".to_string(), "C:\\Windows".to_string()),
            ("HTTP_PROXY".to_string(), "http://upper".to_string()),
            ("http_proxy".to_string(), "http://lower".to_string()),
        ]);
        let found = |key, fold| {
            allowlisted_entry(&source, key, fold)
                .map(|(name, value)| (name.as_str(), value.as_str()))
        };
        assert_eq!(
            [
                found("WINDIR", true),
                found("WINDIR", false),
                found("http_proxy", true),
            ],
            [
                Some(("windir", "C:\\Windows")),
                None,
                Some(("http_proxy", "http://lower")),
            ],
            "expected a folded match only with fold_case, and an exact name winning"
        );
    }

    #[test]
    fn windows_names_are_matched_whatever_their_case() {
        let source = BTreeMap::from([
            ("PATH".into(), "C:\\bin".into()),
            ("Path".into(), "C:\\bin".into()),
            ("ProgramData".into(), "C:\\ProgramData".into()),
            ("SystemRoot".into(), "C:\\Windows".into()),
        ]);

        let folded = selected_with_case(&source, GIT, true);

        assert_eq!(
            folded.keys().map(String::as_str).collect::<Vec<_>>(),
            ["LC_ALL", "PATH", "ProgramData", "SystemRoot"],
            "expected one entry per variable, spelled as the host spells it"
        );
        assert_eq!(folded["ProgramData"], "C:\\ProgramData");
        assert!(
            !selected_with_case(&source, GIT, false).contains_key("ProgramData"),
            "expected exact-case matching off Windows"
        );
    }

    #[test]
    fn fixed_cli_environments_preserve_configuration_but_not_tokens() {
        let source = BTreeMap::from([
            ("PATH".into(), "/bin".into()),
            ("SSH_AUTH_SOCK".into(), "/agent".into()),
            ("GNUPGHOME".into(), "/keys".into()),
            ("APPDATA".into(), "C:\\config".into()),
            ("GH_TOKEN".into(), "private".into()),
            ("GITHUB_TOKEN".into(), "private".into()),
            ("GH_ENTERPRISE_TOKEN".into(), "private".into()),
            ("LC_ALL".into(), "pt_BR".into()),
        ]);
        let git_env = git(&source);
        assert_eq!(git_env["GNUPGHOME"], "/keys");
        assert_eq!(git_env["GIT_OPTIONAL_LOCKS"], "0");
        let gh_env = gh(&source);
        assert_eq!(gh_env["APPDATA"], "C:\\config");
        assert_eq!(gh_env["GH_NO_UPDATE_NOTIFIER"], "1");
        for env in [git_env, gh_env] {
            assert_eq!(env["LC_ALL"], "C");
            assert_eq!(env["SSH_AUTH_SOCK"], "/agent");
            assert!(!env.values().any(|value| value == "private"));
        }
    }

    #[test]
    fn git_keeps_the_hosts_choice_to_skip_system_configuration() {
        let source = BTreeMap::from([
            ("GIT_CONFIG_GLOBAL".into(), "/home/.gitconfig".into()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        ]);
        let git_env = git(&source);
        assert_eq!(git_env["GIT_CONFIG_GLOBAL"], "/home/.gitconfig");
        assert_eq!(git_env["GIT_CONFIG_NOSYSTEM"], "1");
        assert!(!gh(&source).contains_key("GIT_CONFIG_NOSYSTEM"));
    }

    #[test]
    fn git_and_gh_get_the_same_proxy_and_certificates() {
        let network = [
            "ALL_PROXY",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "SSL_CERT_DIR",
            "SSL_CERT_FILE",
            "all_proxy",
            "http_proxy",
            "https_proxy",
            "no_proxy",
        ];
        let source: BTreeMap<String, String> = network
            .into_iter()
            .map(|name| (name.to_owned(), format!("value of {name}")))
            .collect();
        for (program, env) in [("git", git(&source)), ("gh", gh(&source))] {
            let received: Vec<_> = env
                .iter()
                .filter(|(name, value)| source.get(*name) == Some(value))
                .map(|(name, _)| name.as_str())
                .collect();
            assert_eq!(received, network, "network variables {program} receives");
        }
    }

    #[test]
    fn git_gets_credential_helper_locations_but_nothing_that_runs_a_command_or_moves_the_repository()
     {
        let kept = [
            "GIT_PROXY_SSL_CAINFO",
            "GIT_SSL_CAINFO",
            "GIT_SSL_CAPATH",
            "XDG_CACHE_HOME",
            "XDG_RUNTIME_DIR",
        ];
        let withheld = [
            "DBUS_SESSION_BUS_ADDRESS",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_ASKPASS",
            "GIT_COMMON_DIR",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_PARAMETERS",
            "GIT_DIR",
            "GIT_EDITOR",
            "GIT_EXEC_PATH",
            "GIT_EXTERNAL_DIFF",
            "GIT_INDEX_FILE",
            "GIT_NAMESPACE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_PAGER",
            "GIT_PROXY_COMMAND",
            "GIT_SSH",
            "GIT_SSH_COMMAND",
            "GIT_SSL_NO_VERIFY",
            "GIT_WORK_TREE",
            "SSH_ASKPASS",
        ];
        let source: BTreeMap<String, String> = kept
            .into_iter()
            .chain(withheld)
            .map(|name| (name.to_owned(), "host value".to_owned()))
            .collect();
        let git_env = git(&source);
        let received: Vec<_> = git_env
            .iter()
            .filter(|(_, value)| *value == "host value")
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(received, kept, "host variables git receives");
    }

    #[test]
    fn secret_patterns_cover_names_and_credential_urls() {
        for key in [
            "api-key",
            "PASSWORD",
            "private_key",
            "accesskey",
            "credentials",
        ] {
            assert!(secret(key, "value"));
        }
        assert!(secret("DATABASE_URL", "redis://:pw@localhost"));
        assert!(secret("DATABASE_URL", "https://user:pw\u{85}@host"));
        assert!(!secret("DATABASE_URL", "https://user:pw\u{feff}@host"));
        assert!(!secret("HTTP_PROXY", "https://proxy:8080"));
        assert!(!secret("PATH", "/bin"));
    }
}
