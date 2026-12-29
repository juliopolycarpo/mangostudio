//! `detect_nvm`: root discovery, reading
//! `nvm.sh` for the manager's own version, the default alias, and the
//! installed-version scan. [`NvmDefaultWalk`] resolves the default alias here
//! and for the commands [`crate::commands::toolchain`] prepares.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::sync::LazyLock;
use std::time::SystemTime;

use regex::Regex;

use super::BoxFuture;
use super::lts_policy::{NodeReleaseSchedule, normalize_node_version, parse_exact_node_version};
use super::path_env::{PathEnv, join_path};
use super::types::{ManagedVersion, VersionManagerId, VersionManagerStatus};
use super::version_manager_support::{
    InstalledVersion, ManagedVersionFileSystem, ManagedVersionListOptions,
    create_managed_version_findings, find_current_version, list_optional_directory,
    prefer_newer_version, read_managed_versions, to_managed_versions,
};

/// nvm's own filesystem seam: [`ManagedVersionFileSystem`] plus reading a
/// file as text (`nvm.sh`, an `alias/*` file) — fnm never needs this half,
/// since its aliases are symlinks rather than text files.
pub trait NvmFileSystem: ManagedVersionFileSystem {
    /// Reads `path` as UTF-8 text, or `Err(())` when it cannot be read.
    fn read_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<String, ()>>;
}

/// Inputs [`detect_nvm`] needs beyond its filesystem.
pub struct NvmDetectionOptions<'a> {
    /// The instant to classify each installed version's LTS status
    /// against.
    pub now: SystemTime,
    /// The release schedule to classify against.
    pub schedule: &'a NodeReleaseSchedule,
    /// The effective Node path a runtime scan already reported, used to
    /// find which installed version is actually running.
    pub current_node_path: Option<String>,
    /// The newest known patch per major, from a live probe.
    pub latest_by_major: BTreeMap<u32, String>,
    /// Whether [`NvmDetectionOptions::latest_by_major`] came from a live
    /// probe recent enough to excuse a stale bundled schedule.
    pub live_data_available: bool,
}

/// The characters an nvm alias name or value may use: non-empty, and every
/// byte an ASCII letter or digit or one of `_ . * / -`. A `..` component is
/// refused too, because the value is joined onto `$NVM_DIR/alias`.
fn is_safe_nvm_alias(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.*/-".contains(&byte))
        && !value.split('/').any(|part| part == "..")
}

/// How many alias files [`NvmDefaultWalk`] reads before it gives up.
const MAX_ALIAS_STEPS: usize = 8;

/// What the content of one alias file means.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum NvmAliasStep {
    /// The alias names this bare `major.minor.patch` version.
    Version(String),
    /// The alias names another alias, a path below `$NVM_DIR/alias`.
    Follow(String),
    /// The alias names nothing: malformed, a cycle, or too long a chain.
    Unresolved,
}

/// Resolves nvm's default alias, one alias file at a time. The caller reads
/// the files: the version-manager probe is async, and the commands' toolchain
/// resolution is sync with a cache of its own. Both must name the same
/// version, or the Toolchains tab marks one Node and commands run another.
///
/// # Example
///
/// ```ignore
/// let mut walk = NvmDefaultWalk::default();
/// let installed = || vec!["22.9.1".to_string()];
/// assert_eq!(walk.step("work\n", installed), NvmAliasStep::Follow("work".into()));
/// assert_eq!(walk.step("22.9\n", installed), NvmAliasStep::Version("22.9.1".into()));
/// ```
#[derive(Default)]
pub(crate) struct NvmDefaultWalk {
    followed: HashSet<String>,
}

impl NvmDefaultWalk {
    /// Reads `content`, the text of the current alias file. `installed` lists
    /// the bare versions that have a Node binary; it is called only when the
    /// alias names a partial version or the newest one.
    pub(crate) fn step(
        &mut self,
        content: &str,
        installed: impl FnOnce() -> Vec<String>,
    ) -> NvmAliasStep {
        let alias = content.trim();
        if let Some(version) =
            normalize_node_version(alias).or_else(|| newest_matching(alias, installed))
        {
            return NvmAliasStep::Version(version);
        }
        if !is_safe_nvm_alias(alias)
            || self.followed.len() + 1 >= MAX_ALIAS_STEPS
            || !self.followed.insert(alias.to_string())
        {
            return NvmAliasStep::Unresolved;
        }
        NvmAliasStep::Follow(alias.to_string())
    }
}

/// The newest installed version `selector` names: `22`, `v22.9`, or one of
/// nvm's names for the newest of all.
fn newest_matching(selector: &str, installed: impl FnOnce() -> Vec<String>) -> Option<String> {
    let wanted: Vec<u32> = if matches!(selector, "node" | "stable" | "unstable") {
        Vec::new()
    } else {
        let parts: Vec<_> = selector
            .strip_prefix('v')
            .unwrap_or(selector)
            .split('.')
            .collect();
        if parts.len() > 2
            || parts
                .iter()
                .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
        {
            return None;
        }
        parts
            .into_iter()
            .map(str::parse)
            .collect::<Result<_, _>>()
            .ok()?
    };
    installed()
        .iter()
        .filter_map(|version| parse_exact_node_version(version))
        .filter(|version| {
            wanted
                .iter()
                .zip([version.major, version.minor])
                .all(|(wanted, actual)| *wanted == actual)
        })
        .max()
        .map(|version| version.to_string())
}

static NVM_VERSION_BLOCK_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"["']--version["']\s*\|\s*["']-v["'][\s\S]{0,160}?nvm_echo\s+["']([^"']+)["']"#)
        .expect("a fixed, hand-checked pattern")
});

async fn read_optional_file(fs: &dyn NvmFileSystem, path: &str) -> Option<String> {
    fs.read_file(path).await.ok()
}

fn parse_nvm_version(nvm_script: &str) -> Option<String> {
    let captures = NVM_VERSION_BLOCK_PATTERN.captures(nvm_script)?;
    normalize_node_version(captures.get(1)?.as_str())
}

/// Every directory nvm may be in, as `(root, script)`: `NVM_DIR`, then `~/.nvm`.
/// The first one whose script exists is the one in use. None on Windows, which
/// nvm has no build for. The detector and the toolchain of a command share it.
///
/// # Example
///
/// ```
/// use mangostudio_runtime_cold::probing::detection::nvm::nvm_root_candidates;
/// use mangostudio_runtime_cold::probing::detection::path_env::PathEnv;
///
/// let env = PathEnv { platform: "linux".into(), home_dir: "/home/a".into(), ..PathEnv::default() };
/// assert_eq!(
///     nvm_root_candidates(&env),
///     vec![("/home/a/.nvm".to_string(), "/home/a/.nvm/nvm.sh".to_string())]
/// );
/// ```
#[must_use]
pub fn nvm_root_candidates(path_env: &PathEnv) -> Vec<(String, String)> {
    if path_env.is_windows() {
        return Vec::new();
    }
    let configured_root = path_env.non_blank_var("NVM_DIR").map(str::to_string);
    let default_root = join_path(&path_env.platform, &[&path_env.home_dir, ".nvm"]);
    configured_root
        .into_iter()
        .chain([default_root])
        .map(|root| {
            let script = join_path(&path_env.platform, &[&root, "nvm.sh"]);
            (root, script)
        })
        .collect()
}

async fn resolve_nvm_root(fs: &dyn NvmFileSystem, path_env: &PathEnv) -> Option<String> {
    for (root, script) in nvm_root_candidates(path_env) {
        if fs.path_exists(&script).await {
            return Some(root);
        }
    }
    None
}

/// The newest version per major that nvm's `alias/lts/*` files name.
async fn read_latest_lts_by_major(
    root: &str,
    fs: &dyn NvmFileSystem,
    platform: &str,
) -> BTreeMap<u32, String> {
    let alias_root = join_path(platform, &[root, "alias", "lts"]);
    let mut latest_by_major = BTreeMap::new();
    for alias_name in list_optional_directory(fs, &alias_root).await {
        if !is_safe_nvm_alias(&alias_name) {
            continue;
        }
        let value = read_optional_file(fs, &join_path(platform, &[&alias_root, &alias_name])).await;
        // `lts/*` names another alias rather than a version.
        if let Some(version) = value.as_deref().and_then(normalize_node_version) {
            prefer_newer_version(&mut latest_by_major, &version);
        }
    }
    latest_by_major
}

async fn read_installed_versions(
    root: &str,
    fs: Arc<dyn ManagedVersionFileSystem>,
    platform: &str,
) -> Vec<InstalledVersion> {
    let versions_root = join_path(platform, &[root, "versions", "node"]);
    let platform = platform.to_string();
    let node_binary_path_for: Arc<dyn Fn(&str) -> String + Send + Sync> = {
        let versions_root = versions_root.clone();
        Arc::new(move |entry: &str| join_path(&platform, &[&versions_root, entry, "bin", "node"]))
    };
    read_managed_versions(fs, &versions_root, node_binary_path_for).await
}

/// Follows `default_alias`, the content of `alias/default`, to a version.
async fn resolve_default_version(
    root: &str,
    fs: &dyn NvmFileSystem,
    platform: &str,
    default_alias: &str,
    installed_versions: &[InstalledVersion],
) -> Option<String> {
    let mut walk = NvmDefaultWalk::default();
    let mut content = default_alias.to_string();
    loop {
        let installed = || {
            installed_versions
                .iter()
                .map(|installed| installed.version.clone())
                .collect()
        };
        match walk.step(&content, installed) {
            NvmAliasStep::Version(version) => return Some(version),
            NvmAliasStep::Follow(alias) => {
                content =
                    read_optional_file(fs, &join_path(platform, &[root, "alias", &alias])).await?;
            }
            NvmAliasStep::Unresolved => return None,
        }
    }
}

/// Detects nvm: root discovery,
/// the manager's own version from `nvm.sh`, the default alias, and the
/// installed-version scan.
pub async fn detect_nvm(
    fs: Arc<dyn NvmFileSystem>,
    path_env: &PathEnv,
    options: NvmDetectionOptions<'_>,
) -> VersionManagerStatus {
    let Some(root) = resolve_nvm_root(fs.as_ref(), path_env).await else {
        return VersionManagerStatus {
            id: VersionManagerId::Nvm,
            installed: false,
            root: None,
            manager_version: None,
            versions: Vec::new(),
            default_alias: None,
            default_version: None,
            current_version: None,
            findings: vec![super::types::RuntimeFinding::absent_manager(
                "nvm",
                !path_env.is_windows() && path_env.non_blank_var("NVM_DIR").is_some(),
            )],
        };
    };

    let nvm_sh_path = join_path(&path_env.platform, &[&root, "nvm.sh"]);
    let default_alias_path = join_path(&path_env.platform, &[&root, "alias", "default"]);
    let (nvm_script, default_alias_file, mut latest_by_major, installed_versions) = tokio::join!(
        read_optional_file(fs.as_ref(), &nvm_sh_path),
        read_optional_file(fs.as_ref(), &default_alias_path),
        read_latest_lts_by_major(&root, fs.as_ref(), &path_env.platform),
        read_installed_versions(
            &root,
            Arc::clone(&fs) as Arc<dyn ManagedVersionFileSystem>,
            &path_env.platform
        ),
    );

    let default_alias = default_alias_file
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let default_version = match default_alias.as_deref() {
        Some(alias) => {
            resolve_default_version(
                &root,
                fs.as_ref(),
                &path_env.platform,
                alias,
                &installed_versions,
            )
            .await
        }
        None => None,
    };
    let manager_version = nvm_script.as_deref().and_then(parse_nvm_version);
    for version in options.latest_by_major.values() {
        prefer_newer_version(&mut latest_by_major, version);
    }
    let current_version = find_current_version(
        &installed_versions,
        options.current_node_path.as_deref(),
        &path_env.platform,
    );

    let managed_options = ManagedVersionListOptions {
        schedule: options.schedule,
        now: options.now,
        latest_by_major,
        live_data_available: options.live_data_available,
        default_version: default_version.clone(),
        current_version: current_version.clone(),
    };
    let versions: Vec<ManagedVersion> = to_managed_versions(&installed_versions, &managed_options);

    let findings = create_managed_version_findings(
        VersionManagerId::Nvm,
        default_alias.as_deref(),
        default_version.as_deref(),
        current_version.as_deref(),
        &versions,
    );

    VersionManagerStatus {
        id: VersionManagerId::Nvm,
        installed: true,
        root: Some(root),
        manager_version,
        versions,
        default_alias,
        default_version,
        current_version,
        findings,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap as StdHashMap;

    use super::*;
    use crate::commands::toolchain::{Selection, ToolchainFs, build};

    #[test]
    fn a_safe_nvm_alias_is_non_empty_and_uses_only_the_allowed_characters() {
        for alias in ["default", "lts/iron", "lts/*", "v22.13.0", "my_alias-2"] {
            assert!(is_safe_nvm_alias(alias), "expected {alias:?} to be safe");
        }
        for alias in [
            "",
            "lts iron",
            "a;b",
            "é",
            "line\n",
            "../secret",
            "lts/../../secret",
        ] {
            assert!(
                !is_safe_nvm_alias(alias),
                "expected {alias:?} to be rejected"
            );
        }
    }

    /// A named fake nvm root laid out as `{files, directories}` maps —
    /// configurable per test rather than an inline closure, matching this
    /// repository's fake-object convention.
    #[derive(Default)]
    struct FakeNvmFs {
        files: StdHashMap<String, String>,
        directories: StdHashMap<String, Vec<String>>,
        existing: std::collections::HashSet<String>,
        realpath_map: StdHashMap<String, String>,
        realpath_failures: std::collections::HashSet<String>,
    }

    impl ManagedVersionFileSystem for FakeNvmFs {
        fn path_exists<'a>(&'a self, path: &'a str) -> BoxFuture<'a, bool> {
            let exists = self.existing.contains(path);
            Box::pin(async move { exists })
        }

        fn read_directory<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<Vec<String>, ()>> {
            let entries = self.directories.get(path).cloned();
            Box::pin(async move { entries.ok_or(()) })
        }

        fn realpath<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<String, ()>> {
            if self.realpath_failures.contains(path) {
                return Box::pin(async { Err(()) });
            }
            let resolved = self
                .realpath_map
                .get(path)
                .cloned()
                .unwrap_or_else(|| path.to_string());
            Box::pin(async move { Ok(resolved) })
        }
    }

    impl NvmFileSystem for FakeNvmFs {
        fn read_file<'a>(&'a self, path: &'a str) -> BoxFuture<'a, Result<String, ()>> {
            let content = self.files.get(path).cloned();
            Box::pin(async move { content.ok_or(()) })
        }
    }

    impl ToolchainFs for FakeNvmFs {
        fn exists(&self, path: &str) -> bool {
            self.existing.contains(path)
        }

        fn read_alias(&self, path: &str) -> Option<String> {
            self.files.get(path).cloned()
        }

        fn entries(&self, path: &str) -> Vec<String> {
            self.directories.get(path).cloned().unwrap_or_default()
        }
    }

    fn linux_env(home: &str) -> PathEnv {
        PathEnv {
            platform: "linux".to_string(),
            home_dir: home.to_string(),
            env: StdHashMap::new().into_iter().collect(),
        }
    }

    fn schedule() -> NodeReleaseSchedule {
        use super::super::lts_policy::NodeReleaseLine;
        NodeReleaseSchedule {
            generated_at: "2026-07-26",
            lines: &[NodeReleaseLine {
                major: 22,
                start: "2024-04-24",
                lts: Some("2024-10-29"),
                maintenance: Some("2025-10-21"),
                end: "2027-04-30",
                codename: Some("jod"),
                latest: Some("22.23.1"),
            }],
        }
    }

    fn options<'a>(schedule: &'a NodeReleaseSchedule) -> NvmDetectionOptions<'a> {
        NvmDetectionOptions {
            now: std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_785_000_000),
            schedule,
            current_node_path: None,
            latest_by_major: BTreeMap::new(),
            live_data_available: false,
        }
    }

    #[tokio::test]
    async fn an_absent_nvm_is_detail_unless_nvm_dir_names_it() {
        let schedule = schedule();
        for (nvm_dir, expected) in [
            (None, super::super::types::RuntimeFindingSeverity::Info),
            (
                Some("/opt/nvm"),
                super::super::types::RuntimeFindingSeverity::Warn,
            ),
        ] {
            let mut path_env = linux_env("/home/t");
            if let Some(nvm_dir) = nvm_dir {
                path_env
                    .env
                    .insert("NVM_DIR".to_string(), nvm_dir.to_string());
            }
            let fs = Arc::new(FakeNvmFs::default());
            let status = detect_nvm(fs, &path_env, options(&schedule)).await;

            assert_eq!(status.findings[0].severity, Some(expected), "{nvm_dir:?}");
        }
    }

    #[tokio::test]
    async fn reports_not_found_when_nvm_sh_never_exists() {
        let fs = Arc::new(FakeNvmFs::default());
        let schedule = schedule();
        let status = detect_nvm(fs, &linux_env("/home/t"), options(&schedule)).await;

        assert!(!status.installed);
        assert_eq!(status.findings.len(), 1);
        assert_eq!(
            status.findings[0].code,
            super::super::types::RuntimeFindingCode::NotFound
        );
    }

    #[tokio::test]
    async fn installed_with_no_default_alias_reports_versions_but_no_default() {
        let fs = Arc::new(FakeNvmFs {
            existing: std::collections::HashSet::from([
                "/home/t/.nvm/nvm.sh".to_string(),
                "/home/t/.nvm/versions/node/22.13.0/bin/node".to_string(),
            ]),
            directories: StdHashMap::from([(
                "/home/t/.nvm/versions/node".to_string(),
                vec!["22.13.0".to_string()],
            )]),
            files: StdHashMap::new(),
            ..Default::default()
        });
        let schedule = schedule();
        let status = detect_nvm(fs, &linux_env("/home/t"), options(&schedule)).await;

        assert!(status.installed);
        assert_eq!(status.root.as_deref(), Some("/home/t/.nvm"));
        assert_eq!(status.versions.len(), 1);
        assert!(status.default_version.is_none());
    }

    #[tokio::test]
    async fn a_default_alias_resolving_through_the_lts_star_pointer_chain() {
        let fs = Arc::new(FakeNvmFs {
            existing: std::collections::HashSet::from([
                "/home/t/.nvm/nvm.sh".to_string(),
                "/home/t/.nvm/versions/node/22.13.0/bin/node".to_string(),
            ]),
            directories: StdHashMap::from([
                (
                    "/home/t/.nvm/versions/node".to_string(),
                    vec!["22.13.0".to_string()],
                ),
                (
                    "/home/t/.nvm/alias/lts".to_string(),
                    vec!["*".to_string(), "jod".to_string()],
                ),
            ]),
            files: StdHashMap::from([
                (
                    "/home/t/.nvm/alias/default".to_string(),
                    "lts/*".to_string(),
                ),
                (
                    "/home/t/.nvm/alias/lts/*".to_string(),
                    "lts/jod".to_string(),
                ),
                (
                    "/home/t/.nvm/alias/lts/jod".to_string(),
                    "22.13.0".to_string(),
                ),
            ]),
            ..Default::default()
        });
        let schedule = schedule();
        let status = detect_nvm(fs, &linux_env("/home/t"), options(&schedule)).await;

        assert_eq!(status.default_alias.as_deref(), Some("lts/*"));
        assert_eq!(status.default_version.as_deref(), Some("22.13.0"));
    }

    #[tokio::test]
    async fn reads_the_managers_own_version_from_nvm_sh() {
        let script = r#"nvm_echo() { :; }
case $1 in
  "--version" | "-v")
    nvm_echo "0.40.1"
    ;;
esac
"#;
        let fs = Arc::new(FakeNvmFs {
            existing: std::collections::HashSet::from(["/home/t/.nvm/nvm.sh".to_string()]),
            files: StdHashMap::from([("/home/t/.nvm/nvm.sh".to_string(), script.to_string())]),
            ..Default::default()
        });
        let schedule = schedule();
        let status = detect_nvm(fs, &linux_env("/home/t"), options(&schedule)).await;

        assert_eq!(status.manager_version.as_deref(), Some("0.40.1"));
    }

    #[test]
    fn a_partial_version_names_the_newest_installed_match() {
        let installed = || ["22.1.0", "22.9.1", "24.0.0"].map(str::to_string).to_vec();
        for (selector, expected) in [
            ("22", Some("22.9.1")),
            ("v22.1", Some("22.1.0")),
            ("node", Some("24.0.0")),
            ("stable", Some("24.0.0")),
            ("23", None),
            ("", None),
            ("22.", None),
            ("22.1.0.0", None),
            ("lts/*", None),
        ] {
            assert_eq!(
                newest_matching(selector, installed).as_deref(),
                expected,
                "selector {selector:?}"
            );
        }
    }

    #[test]
    fn a_default_walk_stops_at_a_cycle_an_unsafe_alias_and_a_long_chain() {
        for content in ["../secret", "lts/../../secret", "bad value", ""] {
            assert_eq!(
                NvmDefaultWalk::default().step(content, Vec::new),
                NvmAliasStep::Unresolved,
                "alias content {content:?}"
            );
        }

        let mut cycle = NvmDefaultWalk::default();
        assert_eq!(
            cycle.step("work", Vec::new),
            NvmAliasStep::Follow("work".into())
        );
        assert_eq!(cycle.step("work", Vec::new), NvmAliasStep::Unresolved);

        let mut chain = NvmDefaultWalk::default();
        let followed = (0..100)
            .take_while(|step| {
                chain.step(&format!("alias-{step}"), Vec::new) != NvmAliasStep::Unresolved
            })
            .count();
        assert_eq!(followed, MAX_ALIAS_STEPS - 1);
    }

    /// What `alias/default` may hold, and the version commands run for it.
    #[tokio::test]
    async fn the_default_version_is_the_one_commands_use() {
        let schedule = schedule();
        for (default_alias, expected) in [
            ("22", Some("22.9.1")),
            ("22.1", Some("22.1.0")),
            ("v22.1.0", Some("22.1.0")),
            ("node", Some("24.0.0")),
            ("work", Some("22.1.0")),
            ("lts/*", Some("22.9.1")),
            ("lts/jod", Some("22.9.1")),
            ("lts/krypton", None),
            ("loop", None),
        ] {
            let mut fs = nvm_install("/home/t/.nvm", &["v22.1.0", "v22.9.1", "v24.0.0"]);
            // An interrupted install: a directory with no binary.
            fs.directories
                .get_mut("/home/t/.nvm/versions/node")
                .expect("the versions directory")
                .extend(["v22.11.0".to_string(), "v25.0.0".to_string()]);
            for (alias, content) in [
                ("default", default_alias),
                ("work", "project"),
                ("project", "22.1"),
                ("lts/*", "lts/jod"),
                ("lts/jod", "v22.9.1"),
                ("loop", "default"),
            ] {
                fs.files.insert(
                    format!("/home/t/.nvm/alias/{alias}"),
                    format!("{content}\n"),
                );
            }

            let mut host = linux_env("/home/t");
            host.env.insert("PATH".to_string(), "/base".to_string());
            let auto = Selection {
                node: "auto".to_string(),
                bun: "auto".to_string(),
            };
            let fs = Arc::new(fs);
            // Left in the environment after its folder was moved or removed.
            for stale_dir in [None, Some("/gone/nvm")] {
                if let Some(dir) = stale_dir {
                    host.env.insert("NVM_DIR".to_string(), dir.to_string());
                }
                let env = build(&host, Some(&auto), fs.as_ref());
                let status = detect_nvm(fs.clone(), &host, options(&schedule)).await;

                assert_eq!(
                    status.default_version.as_deref(),
                    expected,
                    "default alias {default_alias:?} in the Toolchains tab, NVM_DIR {stale_dir:?}"
                );
                assert_eq!(
                    env["PATH"].split(':').next(),
                    Some(expected.map_or("/base".to_string(), |version| {
                        format!("/home/t/.nvm/versions/node/v{version}/bin")
                    }))
                    .as_deref(),
                    "default alias {default_alias:?} in commands, NVM_DIR {stale_dir:?}"
                );
                if expected.is_some() {
                    assert_eq!(
                        env["NVM_DIR"], "/home/t/.nvm",
                        "NVM_DIR of a command that started with {stale_dir:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn parse_nvm_version_extracts_the_echoed_version_string() {
        let script = r#""--version" | "-v") nvm_echo "0.40.1" ;;"#;
        assert_eq!(parse_nvm_version(script), Some("0.40.1".to_string()));
        assert_eq!(parse_nvm_version("nothing here"), None);
    }

    /// An nvm install at `root` holding `versions`, each with its binary.
    fn nvm_install(root: &str, versions: &[&str]) -> FakeNvmFs {
        let versions_root = format!("{root}/versions/node");
        let mut existing = std::collections::HashSet::from([format!("{root}/nvm.sh")]);
        existing.extend(
            versions
                .iter()
                .map(|version| format!("{versions_root}/{version}/bin/node")),
        );
        FakeNvmFs {
            existing,
            directories: StdHashMap::from([(
                versions_root,
                versions.iter().map(ToString::to_string).collect(),
            )]),
            ..Default::default()
        }
    }

    fn version_names(status: &VersionManagerStatus) -> Vec<&str> {
        status
            .versions
            .iter()
            .map(|version| version.version.as_str())
            .collect()
    }

    #[tokio::test]
    async fn lists_versions_newest_first_and_marks_the_running_one() {
        let fs = nvm_install("/home/t/.nvm", &["v22.23.1", "v24.18.0", "v26.5.0"]);
        let schedule = schedule();
        let mut options = options(&schedule);
        options.current_node_path =
            Some("/home/t/.nvm/versions/node/v24.18.0/bin/node".to_string());
        let status = detect_nvm(Arc::new(fs), &linux_env("/home/t"), options).await;

        assert_eq!(version_names(&status), ["26.5.0", "24.18.0", "22.23.1"]);
        assert_eq!(status.current_version.as_deref(), Some("24.18.0"));
        let current: Vec<bool> = status.versions.iter().map(|v| v.is_current).collect();
        assert_eq!(current, [false, true, false]);
    }

    #[tokio::test]
    async fn a_default_nothing_on_path_provides_is_marked_and_reported() {
        let mut fs = nvm_install("/home/t/.nvm", &["v24.18.0"]);
        fs.files.insert(
            "/home/t/.nvm/alias/default".to_string(),
            "24.18.0\n".to_string(),
        );
        let schedule = schedule();
        let status = detect_nvm(Arc::new(fs), &linux_env("/home/t"), options(&schedule)).await;

        assert_eq!(status.default_version.as_deref(), Some("24.18.0"));
        assert!(status.versions[0].is_default);
        let finding = status
            .findings
            .iter()
            .find(|finding| {
                finding.code == super::super::types::RuntimeFindingCode::ManagedButNotOnPath
            })
            .expect("a managed-but-not-on-path finding");
        assert_eq!(
            finding.params,
            Some(BTreeMap::from([
                ("manager".to_string(), "nvm".to_string()),
                ("defaultAlias".to_string(), "24.18.0".to_string()),
                ("defaultVersion".to_string(), "24.18.0".to_string()),
            ]))
        );
    }

    #[tokio::test]
    async fn nvm_dir_wins_over_the_home_directory_root() {
        let mut fs = nvm_install("/home/t/.nvm", &["v24.18.0"]);
        let custom = nvm_install("/opt/nvm", &["v22.23.1"]);
        fs.existing.extend(custom.existing);
        fs.directories.extend(custom.directories);
        let mut path_env = linux_env("/home/t");
        path_env
            .env
            .insert("NVM_DIR".to_string(), "/opt/nvm".to_string());
        let schedule = schedule();
        let status = detect_nvm(Arc::new(fs), &path_env, options(&schedule)).await;

        assert_eq!(status.root.as_deref(), Some("/opt/nvm"));
        assert_eq!(version_names(&status), ["22.23.1"]);
    }

    #[tokio::test]
    async fn the_posix_layout_is_not_read_on_windows() {
        // The same files answer `installed` on Linux, so only the platform
        // can be what refuses them here.
        let mut path_env = linux_env("/home/t");
        let schedule = schedule();
        for (platform, installed) in [("linux", true), ("win32", false)] {
            path_env.platform = platform.to_string();
            // `join_path` writes backslashes on win32: offer both spellings.
            let mut fs = nvm_install("/home/t/.nvm", &["v24.18.0"]);
            fs.existing
                .insert(join_path("win32", &["/home/t", ".nvm", "nvm.sh"]));
            let status = detect_nvm(Arc::new(fs), &path_env, options(&schedule)).await;
            assert_eq!(status.installed, installed, "on {platform}");
        }
    }
}
