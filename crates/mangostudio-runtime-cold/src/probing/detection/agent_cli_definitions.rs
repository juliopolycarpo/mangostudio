//! The five agent-CLI definitions, mirroring
//! `apps/shared/src/environments/detection/agent-cli-definitions.ts`:
//! MangoStudio itself (`kind: 'self'`, no runtime scan of its own — it is
//! the process running this code) and Claude, Codex, Cursor and Antigravity
//! (`kind: 'cli'`, each with its own version-parse regex and an auth
//! probe definition).

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::binary_scan::RuntimeDefinition;
use super::path_env::{PathEnv, join_path};
use super::types::{RuntimeId, SemVer};

/// Which agent-CLI target a definition is about — this crate's mirror of
/// the five-variant `LibraryTargetId`, collapsed into one enum rather than
/// TypeScript's `LibraryTargetId`/`ExternalAgentTargetId` pair: Rust has
/// no structural "all of these except one" type the way `Exclude<>` gives
/// TypeScript, so [`AgentCliDefinition`]'s own `Cli`/`SelfTarget` split is
/// what keeps `mangostudio` from ever appearing where an external CLI is
/// expected, instead of a second, narrower id type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentTargetId {
    /// MangoStudio itself.
    Mangostudio,
    /// Claude Code.
    Claude,
    /// Codex.
    Codex,
    /// Cursor's `agent` CLI.
    Cursor,
    /// The Antigravity CLI, `agy`.
    Antigravity,
}

/// How an external agent CLI's sign-in state is probed.
#[derive(Debug, Clone, Copy)]
pub enum AgentAuthDefinition {
    /// A presence-only credential file. Claude may use a keychain instead,
    /// so a missing file is not necessarily a signed-out verdict — see
    /// `unknown_when_missing`.
    File {
        /// The credential file's name, under the CLI's config home.
        file_name: &'static str,
        /// Whether a missing file reads as [`super::types::AgentAuthSignal::Unknown`]
        /// (the CLI may keep credentials elsewhere) rather than a
        /// definite signed-out verdict.
        unknown_when_missing: bool,
    },
    /// A key inside the CLI's own JSON config.
    ConfigKey {
        /// The config file's name, under the CLI's config home.
        file_name: &'static str,
        /// The key whose presence signals sign-in.
        key: &'static str,
    },
    /// Sign-in state is never read: the CLI keeps its credentials in the OS
    /// keyring (Antigravity), and reading them, or the token file some
    /// installs fall back to, would use the vendor's OAuth material outside
    /// its runtime. The verdict is always
    /// [`super::types::AgentAuthSignal::Unknown`]; the host learns the real
    /// state when the vendor answers `session/new`.
    NotProbed,
}

/// One externally-hosted agent CLI: a target id, its runtime scan
/// definition, and how to probe its sign-in state.
#[derive(Debug, Clone, Copy)]
pub struct ExternalAgentCliDefinition {
    /// Which agent CLI this is.
    pub target_id: AgentTargetId,
    /// How to find and version-probe this CLI's binary.
    pub runtime: RuntimeDefinition,
    /// How to probe this CLI's sign-in state.
    pub auth: AgentAuthDefinition,
}

/// Every agent CLI this crate can report on.
#[derive(Debug, Clone, Copy)]
pub enum AgentCliDefinition {
    /// An externally-hosted vendor CLI.
    Cli(ExternalAgentCliDefinition),
    /// MangoStudio itself — no runtime scan, no auth probe: it is the
    /// process running this code.
    SelfTarget,
}

impl AgentCliDefinition {
    /// This definition's target id, for either variant — mirrors
    /// `selectById`'s own `idOf` callback in `service.ts`, which reads
    /// `definition.targetId` off either shape uniformly.
    #[must_use]
    pub fn target_id(&self) -> AgentTargetId {
        match self {
            AgentCliDefinition::Cli(cli) => cli.target_id,
            AgentCliDefinition::SelfTarget => AgentTargetId::Mangostudio,
        }
    }
}

static CLAUDE_VERSION_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d+)\.(\d+)\.(\d+)(?:\s+\(Claude Code\))?$")
        .expect("a fixed, hand-checked pattern")
});

/// Parses `claude --version` output: `2.1.220 (Claude Code)`.
#[must_use]
pub fn parse_claude_version(raw: &str) -> Option<SemVer> {
    SemVer::parse_trimmed(raw, &CLAUDE_VERSION_PATTERN)
}

static CODEX_VERSION_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^codex-cli\s+(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$")
        .expect("a fixed, hand-checked pattern")
});

/// Parses `codex --version` output: `codex-cli 0.145.0`.
#[must_use]
pub fn parse_codex_version(raw: &str) -> Option<SemVer> {
    SemVer::parse_trimmed(raw, &CODEX_VERSION_PATTERN)
}

static CURSOR_AGENT_VERSION_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$")
        .expect("a fixed, hand-checked pattern")
});

/// Parses `cursor-agent --version`/`agent --version` output, e.g.
/// `2026.07.16-899851b`.
#[must_use]
pub fn parse_cursor_agent_version(raw: &str) -> Option<SemVer> {
    SemVer::parse_trimmed(raw, &CURSOR_AGENT_VERSION_PATTERN)
}

/// Recognizes Cursor's date-based release version for a shared `agent`.
///
/// For example, `2026.09.10-fd3934a` qualifies and `1.2.3` does not.
pub(crate) fn parse_cursor_shared_agent_version(raw: &str) -> Option<SemVer> {
    let version = parse_cursor_agent_version(raw)?;
    ((2024..=9999).contains(&version.major)
        && (1..=12).contains(&version.minor)
        && (1..=31).contains(&version.patch))
    .then_some(version)
}

static ANTIGRAVITY_VERSION_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+)\.(\d+)\.(\d+)$").expect("a fixed, hand-checked pattern"));

/// Parses `agy --version` output: the bare `1.5.25` (verified on `agy` 1.5.25,
/// 2026-12-06).
#[must_use]
pub fn parse_antigravity_version(raw: &str) -> Option<SemVer> {
    SemVer::parse_trimmed(raw, &ANTIGRAVITY_VERSION_PATTERN)
}

fn no_well_known_directories(_env: &PathEnv) -> Vec<String> {
    Vec::new()
}

/// Where Cursor's Windows installer puts its CLI: `%LOCALAPPDATA%\cursor-agent`, holding
/// `agent.ps1` and `cursor-agent.ps1` (some installs also add `.cmd` shims that run those
/// scripts). Searched after `PATH`, so a CLI the installer did not put on `PATH` is still found
/// and reported as installed but not on `PATH`. Nothing on other platforms.
///
/// # Example
///
/// ```ignore
/// assert_eq!(cursor_well_known_directories(&windows_env), [r"C:\Users\me\AppData\Local\cursor-agent"]);
/// ```
fn cursor_well_known_directories(env: &PathEnv) -> Vec<String> {
    if env.platform != "win32" {
        return Vec::new();
    }
    env.env_var("LOCALAPPDATA")
        .filter(|value| !value.trim().is_empty())
        .map(|localappdata| vec![join_path("win32", &[localappdata, "cursor-agent"])])
        .unwrap_or_default()
}

/// Where Antigravity's Windows installer puts its CLI: `%LOCALAPPDATA%\agy\bin`, holding
/// `agy.exe` (confirmed on a Windows host, 2026-12-06). Searched after `PATH`, so a CLI the
/// installer did not put on `PATH` is still found and reported as installed but not on `PATH`.
/// Nothing on other platforms: the Linux and macOS installer uses `~/.local/bin`, which the
/// scan already covers.
///
/// # Example
///
/// ```ignore
/// assert_eq!(antigravity_well_known_directories(&windows_env), [r"C:\Users\me\AppData\Local\agy\bin"]);
/// ```
fn antigravity_well_known_directories(env: &PathEnv) -> Vec<String> {
    if env.platform != "win32" {
        return Vec::new();
    }
    env.env_var("LOCALAPPDATA")
        .filter(|value| !value.trim().is_empty())
        .map(|localappdata| vec![join_path("win32", &[localappdata, "agy", "bin"])])
        .unwrap_or_default()
}

/// Claude Code. Verified on Linux 2026-07-26: `claude --version` printed
/// `2.1.220 (Claude Code)`.
pub const CLAUDE_AGENT_CLI_DEFINITION: ExternalAgentCliDefinition = ExternalAgentCliDefinition {
    target_id: AgentTargetId::Claude,
    runtime: RuntimeDefinition {
        id: RuntimeId::Claude,
        binary_names: &["claude"],
        version_args: &["--version"],
        parse_version: parse_claude_version,
        keep_unparsed_version: true,
        well_known_dirs: no_well_known_directories,
        include_bare_binary_names: false,
        shared_binary_names: &[],
        parse_shared_version: None,
        windows_powershell_script_names: &[],
    },
    auth: AgentAuthDefinition::File {
        file_name: ".credentials.json",
        unknown_when_missing: true,
    },
};

/// Codex. Verified on Linux 2026-07-26: `codex --version` printed
/// `codex-cli 0.145.0`.
pub const CODEX_AGENT_CLI_DEFINITION: ExternalAgentCliDefinition = ExternalAgentCliDefinition {
    target_id: AgentTargetId::Codex,
    runtime: RuntimeDefinition {
        id: RuntimeId::Codex,
        binary_names: &["codex"],
        version_args: &["--version"],
        parse_version: parse_codex_version,
        keep_unparsed_version: true,
        well_known_dirs: no_well_known_directories,
        include_bare_binary_names: false,
        shared_binary_names: &[],
        parse_shared_version: None,
        windows_powershell_script_names: &[],
    },
    auth: AgentAuthDefinition::File {
        file_name: "auth.json",
        unknown_when_missing: false,
    },
};

/// Cursor. Verified against docs.cursor.com 2026-09-03: the CLI is
/// documented and installed as `agent`. `cursor-agent` stays second for
/// an install laid down before the rename — Cursor has not said the old
/// name is ever removed.
///
/// On Windows the installer's entry points are PowerShell scripts
/// (`cursor-agent.ps1`, verified 2026-09-25 on Windows 11), so a
/// `cursor-agent.ps1` candidate is searched after the `PATHEXT` ones and
/// launched through `powershell.exe -File` (see `mangostudio_runtime_core::subprocess`'s
/// `powershell_script`). `agent.ps1` is never searched: `agent` is a shared
/// name, and a probe runs whatever script it finds.
pub const CURSOR_AGENT_CLI_DEFINITION: ExternalAgentCliDefinition = ExternalAgentCliDefinition {
    target_id: AgentTargetId::Cursor,
    runtime: RuntimeDefinition {
        id: RuntimeId::Cursor,
        binary_names: &["agent", "cursor-agent"],
        version_args: &["--version"],
        parse_version: parse_cursor_agent_version,
        keep_unparsed_version: true,
        well_known_dirs: cursor_well_known_directories,
        include_bare_binary_names: false,
        // Grok Build also installs `agent`.
        shared_binary_names: &["agent"],
        parse_shared_version: Some(parse_cursor_shared_agent_version),
        // Only the vendor-specific name: `agent` is shared with other CLIs,
        // so an unrelated `agent.ps1` on PATH must never be probed.
        windows_powershell_script_names: &["cursor-agent"],
    },
    auth: AgentAuthDefinition::ConfigKey {
        file_name: "cli-config.json",
        key: "authInfo",
    },
};

/// The Antigravity CLI. Verified on Linux 2026-12-06 with `agy` 1.5.25: the
/// binary is `agy` and `agy --version` prints the bare `1.5.25`. The release
/// archives name the executable `antigravity`, but every install puts `agy` on
/// `PATH`, so only `agy` is searched.
///
/// Auth is [`AgentAuthDefinition::NotProbed`]: the sign-in lives in the OS
/// keyring, which MangoStudio never reads.
pub const ANTIGRAVITY_AGENT_CLI_DEFINITION: ExternalAgentCliDefinition =
    ExternalAgentCliDefinition {
        target_id: AgentTargetId::Antigravity,
        runtime: RuntimeDefinition {
            id: RuntimeId::Antigravity,
            binary_names: &["agy"],
            version_args: &["--version"],
            parse_version: parse_antigravity_version,
            keep_unparsed_version: true,
            well_known_dirs: antigravity_well_known_directories,
            include_bare_binary_names: false,
            shared_binary_names: &[],
            parse_shared_version: None,
            windows_powershell_script_names: &[],
        },
        auth: AgentAuthDefinition::NotProbed,
    };

/// MangoStudio itself, as an agent-CLI target.
pub const MANGOSTUDIO_AGENT_CLI_DEFINITION: AgentCliDefinition = AgentCliDefinition::SelfTarget;

/// Every agent CLI this crate can report on, in publication order.
pub const AGENT_CLI_DEFINITIONS: &[AgentCliDefinition] = &[
    MANGOSTUDIO_AGENT_CLI_DEFINITION,
    AgentCliDefinition::Cli(CLAUDE_AGENT_CLI_DEFINITION),
    AgentCliDefinition::Cli(CODEX_AGENT_CLI_DEFINITION),
    AgentCliDefinition::Cli(CURSOR_AGENT_CLI_DEFINITION),
    AgentCliDefinition::Cli(ANTIGRAVITY_AGENT_CLI_DEFINITION),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_version_with_and_without_the_claude_code_suffix() {
        assert_eq!(
            parse_claude_version("2.1.220 (Claude Code)"),
            Some(SemVer {
                major: 2,
                minor: 1,
                patch: 220
            })
        );
        assert_eq!(
            parse_claude_version("2.1.220"),
            Some(SemVer {
                major: 2,
                minor: 1,
                patch: 220
            })
        );
        assert_eq!(parse_claude_version("not a version"), None);
    }

    #[test]
    fn parses_codex_version_dropping_a_prerelease_suffix() {
        assert_eq!(
            parse_codex_version("codex-cli 0.145.0"),
            Some(SemVer {
                major: 0,
                minor: 145,
                patch: 0
            })
        );
        assert_eq!(
            parse_codex_version("codex-cli 0.145.0-beta.1"),
            Some(SemVer {
                major: 0,
                minor: 145,
                patch: 0
            })
        );
        assert_eq!(parse_codex_version("0.145.0"), None);
    }

    #[test]
    fn parses_cursor_agent_version_with_a_build_suffix() {
        assert_eq!(
            parse_cursor_agent_version("2026.7.16-899851b"),
            Some(SemVer {
                major: 2026,
                minor: 7,
                patch: 16
            })
        );
        assert_eq!(
            parse_cursor_agent_version("2026.7.16"),
            Some(SemVer {
                major: 2026,
                minor: 7,
                patch: 16
            })
        );
    }

    #[test]
    fn claude_and_codex_and_cursor_definitions_keep_unparsed_versions() {
        // Every one of these is a `const` literal, so clippy sees the
        // assertion's value at compile time — wrapping it in a `const`
        // block is what it asks for, and still fails the build (not just
        // this test) the moment one of these three definitions regresses.
        const {
            assert!(CLAUDE_AGENT_CLI_DEFINITION.runtime.keep_unparsed_version);
            assert!(CODEX_AGENT_CLI_DEFINITION.runtime.keep_unparsed_version);
            assert!(CURSOR_AGENT_CLI_DEFINITION.runtime.keep_unparsed_version);
        }
    }

    #[test]
    fn cursor_searches_the_renamed_binary_before_the_legacy_one() {
        assert_eq!(
            CURSOR_AGENT_CLI_DEFINITION.runtime.binary_names,
            &["agent", "cursor-agent"]
        );
    }

    #[test]
    fn agent_cli_definitions_lists_mangostudio_first_then_the_four_external_clis() {
        assert_eq!(AGENT_CLI_DEFINITIONS.len(), 5);
        assert!(
            matches!(AGENT_CLI_DEFINITIONS[4], AgentCliDefinition::Cli(definition) if definition.target_id == AgentTargetId::Antigravity),
            "expected Antigravity to publish last"
        );
        assert!(matches!(
            AGENT_CLI_DEFINITIONS[0],
            AgentCliDefinition::SelfTarget
        ));
        assert!(
            matches!(AGENT_CLI_DEFINITIONS[1], AgentCliDefinition::Cli(definition) if definition.target_id == AgentTargetId::Claude)
        );
    }

    #[test]
    fn parses_the_bare_version_agy_prints() {
        assert_eq!(
            parse_antigravity_version("1.5.25"),
            Some(SemVer {
                major: 1,
                minor: 5,
                patch: 25
            })
        );
        assert_eq!(
            parse_antigravity_version("1.5.25\n"),
            Some(SemVer {
                major: 1,
                minor: 5,
                patch: 25
            })
        );
    }

    #[test]
    fn refuses_agy_output_that_is_not_a_bare_version() {
        for raw in [
            "agy 1.5.25",
            "v1.5.25",
            "1.5",
            "1.5.25-beta",
            "",
            "not a version",
        ] {
            assert_eq!(
                parse_antigravity_version(raw),
                None,
                "expected no version for {raw:?}"
            );
        }
    }

    fn path_env(platform: &str, vars: &[(&str, &str)]) -> PathEnv {
        PathEnv {
            platform: platform.into(),
            home_dir: "/home/tester".into(),
            env: vars
                .iter()
                .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                .collect(),
        }
    }

    #[test]
    fn antigravity_searches_agy_only_and_names_the_windows_install_directory() {
        let definition = ANTIGRAVITY_AGENT_CLI_DEFINITION;
        assert_eq!(definition.runtime.binary_names, &["agy"]);
        assert_eq!(definition.runtime.version_args, &["--version"]);
        assert!(definition.runtime.shared_binary_names.is_empty());
        let windows = path_env(
            "win32",
            &[("LOCALAPPDATA", r"C:\Users\tester\AppData\Local")],
        );
        assert_eq!(
            (definition.runtime.well_known_dirs)(&windows),
            [r"C:\Users\tester\AppData\Local\agy\bin"]
        );
    }

    #[test]
    fn antigravity_has_no_well_known_directory_off_windows_or_without_localappdata() {
        let linux = path_env("linux", &[("LOCALAPPDATA", "/ignored")]);
        let bare_windows = path_env("win32", &[]);
        let blank_windows = path_env("win32", &[("LOCALAPPDATA", "  ")]);
        for env in [&linux, &bare_windows, &blank_windows] {
            assert!(
                antigravity_well_known_directories(env).is_empty(),
                "expected no directory for {env:?}"
            );
        }
    }

    #[test]
    fn antigravity_never_probes_sign_in() {
        assert!(
            matches!(
                ANTIGRAVITY_AGENT_CLI_DEFINITION.auth,
                AgentAuthDefinition::NotProbed
            ),
            "expected NotProbed: the credentials live in the OS keyring"
        );
    }

    #[test]
    fn claude_auth_is_unknown_when_missing_but_codex_is_not() {
        let AgentAuthDefinition::File {
            unknown_when_missing: claude_unknown,
            ..
        } = CLAUDE_AGENT_CLI_DEFINITION.auth
        else {
            panic!("claude uses a file auth definition")
        };
        let AgentAuthDefinition::File {
            unknown_when_missing: codex_unknown,
            ..
        } = CODEX_AGENT_CLI_DEFINITION.auth
        else {
            panic!("codex uses a file auth definition")
        };
        assert!(claude_unknown);
        assert!(!codex_unknown);
    }
}
