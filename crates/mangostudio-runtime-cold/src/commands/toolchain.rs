//! Fresh toolchain resolution with identity-keyed version-directory caching.
//! Alias and directory identities, executable existence, and source environments stay live.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::sync::OnceLock;

use mangostudio_runtime_core::verbatim_path::simplify_verbatim;
use serde::Deserialize;

mod read_cache;

use super::environment::overlay;
use crate::probing::detection::{
    fnm::{fnm_default_alias_bin_dir, fnm_root_candidates},
    lts_policy::normalize_node_version,
    nvm::{NvmAliasStep, NvmDefaultWalk, nvm_root_candidates},
    path_env::{PathEnv, dirname_path, join_path},
    runtime_definitions::well_known_node_directories,
    types::{RuntimeAutoReason, RuntimeAutoSelection, RuntimeId, RuntimeInstallation},
    version_manager_support::normalized_managed_path,
};

/// Node and Bun selections from the shared toolchain schema.
#[derive(Clone, Debug, Deserialize)]
pub struct Selection {
    /// `auto` or a probed Node executable path.
    pub node: String,
    /// `auto` or a probed Bun executable path.
    pub bun: String,
}

/// Filesystem seam for resolving manager aliases without executing shell profiles.
pub trait ToolchainFs {
    /// Reports whether a candidate exists, e.g. `fs.exists("/bin/node")`.
    fn exists(&self, path: &str) -> bool;
    /// Reads a small alias, e.g. `fs.read_alias("/home/user/.nvm/alias/default")`.
    fn read_alias(&self, path: &str) -> Option<String>;
    /// Lists version names, e.g. `fs.entries("/home/user/.nvm/versions/node")`.
    fn entries(&self, path: &str) -> Vec<String>;
}

/// Bounded native filesystem reads; call only on the shared blocking pool.
pub struct NativeToolchainFs;

impl ToolchainFs for NativeToolchainFs {
    fn exists(&self, path: &str) -> bool {
        std::path::Path::new(path).exists()
    }

    fn read_alias(&self, path: &str) -> Option<String> {
        static CACHE: OnceLock<read_cache::ReadCache<String>> = OnceLock::new();
        CACHE
            .get_or_init(Default::default)
            .read(path, &NativeAliasReader)
    }

    fn entries(&self, path: &str) -> Vec<String> {
        static CACHE: OnceLock<read_cache::ReadCache<Vec<String>>> = OnceLock::new();
        CACHE
            .get_or_init(Default::default)
            .read(path, &NativeDirectoryReader)
            .unwrap_or_default()
    }
}

struct NativeAliasReader;

impl read_cache::Reader for NativeAliasReader {
    type Value = String;

    fn identity(&self, path: &str) -> Option<String> {
        // NVM alias resolution is Unix-only. Its change time detects in-place edits even
        // when a writer restores mtime; platforms without that witness bypass this cache.
        #[cfg(unix)]
        {
            mangostudio_runtime_core::file_identity::fingerprint(std::path::Path::new(path))
        }
        #[cfg(not(unix))]
        {
            let _ = path;
            None
        }
    }

    fn read(&self, path: &str) -> Option<String> {
        let mut value = String::new();
        std::fs::File::open(path)
            .ok()?
            .take(4097)
            .read_to_string(&mut value)
            .ok()?;
        (value.len() <= 4096).then_some(value)
    }
}

struct NativeDirectoryReader;

impl read_cache::Reader for NativeDirectoryReader {
    type Value = Vec<String>;
    fn identity(&self, path: &str) -> Option<String> {
        mangostudio_runtime_core::file_identity::fingerprint(std::path::Path::new(path))
    }

    fn read(&self, path: &str) -> Option<Vec<String>> {
        let entries = std::fs::read_dir(path).ok()?;
        let mut names = Vec::new();
        for entry in entries.take(4096) {
            let entry = entry.ok()?;
            if let Ok(name) = entry.file_name().into_string() {
                names.push(name);
            }
        }
        Some(names)
    }
}

struct Resolved {
    dir: String,
    manager: Option<(&'static str, String)>,
    /// Why `auto` chose this directory; `None` for an explicit pin.
    reason: Option<RuntimeAutoReason>,
}

/// What `auto` resolves to for `runtime` on `host`, using the same
/// resolution [`build`] applies when it spawns a process, so the status a
/// user reads cannot diverge from the PATH a process gets.
///
/// `None` for a runtime with no toolchain selection, or when `auto` prepends
/// nothing and no probed installation is on the inherited `PATH`.
///
/// # Example
///
/// ```
/// use mangostudio_runtime_cold::commands::toolchain::{auto_selection, NativeToolchainFs};
/// use mangostudio_runtime_cold::probing::detection::path_env::PathEnv;
/// use mangostudio_runtime_cold::probing::detection::types::RuntimeId;
/// assert!(auto_selection(&PathEnv::default(), RuntimeId::Git, &[], &NativeToolchainFs).is_none());
/// ```
pub fn auto_selection(
    host: &PathEnv,
    runtime: RuntimeId,
    installations: &[RuntimeInstallation],
    fs: &dyn ToolchainFs,
) -> Option<RuntimeAutoSelection> {
    let name = toolchain_name(runtime)?;
    let Some(resolved) = resolve(host, name, "auto", fs) else {
        let effective = installations.iter().find(|entry| entry.effective)?;
        return Some(RuntimeAutoSelection {
            reason: RuntimeAutoReason::InheritedPath,
            dir: None,
            installation_path: Some(effective.path.clone()),
        });
    };
    let wanted = normalized_managed_path(&resolved.dir, &host.platform);
    // The alias path (`raw_path`) and its realpath can sit in different
    // directories (fnm's `aliases/default` points into `installation`), so
    // either one names the installation.
    let in_dir = |path: &str| {
        normalized_managed_path(&dirname_path(&host.platform, path), &host.platform) == wanted
    };
    let installation_path = installations
        .iter()
        .find(|entry| in_dir(&entry.raw_path) || in_dir(&entry.path))
        .map(|entry| entry.path.clone());
    Some(RuntimeAutoSelection {
        reason: resolved.reason?,
        dir: Some(resolved.dir),
        installation_path,
    })
}

/// The directory `auto` puts in front of `PATH` for `runtime`, if any. The probe searches it too:
/// nvm's default lives in a folder named after a version, which no fixed list of directories has.
///
/// # Example
///
/// ```
/// use mangostudio_runtime_cold::commands::toolchain::{auto_directory, NativeToolchainFs};
/// use mangostudio_runtime_cold::probing::detection::path_env::PathEnv;
/// use mangostudio_runtime_cold::probing::detection::types::RuntimeId;
/// assert_eq!(auto_directory(&PathEnv::default(), RuntimeId::Git, &NativeToolchainFs), None);
/// ```
pub fn auto_directory(host: &PathEnv, runtime: RuntimeId, fs: &dyn ToolchainFs) -> Option<String> {
    let name = toolchain_name(runtime)?;
    resolve(host, name, "auto", fs).map(|resolved| resolved.dir)
}

/// The name a toolchain selection has for `runtime`; `None` for a runtime without one.
fn toolchain_name(runtime: RuntimeId) -> Option<&'static str> {
    match runtime {
        RuntimeId::Node => Some("node"),
        RuntimeId::Bun => Some("bun"),
        _ => None,
    }
}

/// Prepends the selected Node and Bun directories to an environment snapshot.
/// Revalidates manager aliases and directory identities so changed defaults take effect.
///
/// # Example
///
/// ```
/// use mangostudio_runtime_cold::commands::toolchain::{build, NativeToolchainFs};
/// use mangostudio_runtime_cold::probing::detection::path_env::PathEnv;
/// let env = build(&PathEnv::default(), None, &NativeToolchainFs);
/// assert!(env.is_empty());
/// ```
pub fn build(
    host: &PathEnv,
    selection: Option<&Selection>,
    fs: &dyn ToolchainFs,
) -> BTreeMap<String, String> {
    let mut env: BTreeMap<_, _> = host.env.clone().into_iter().collect();
    if host.is_windows()
        && let Some(key) = env
            .keys()
            .find(|key| key.eq_ignore_ascii_case("PATH"))
            .cloned()
    {
        // The probing snapshot adds canonical PATH beside Windows' original Path.
        // A raw Windows environment block must not carry conflicting aliases.
        env.retain(|candidate, _| !candidate.eq_ignore_ascii_case("PATH") || candidate == &key);
    }
    let Some(selection) = selection else {
        return env;
    };
    let resolved = resolve_selection(host, selection, fs);
    let dirs: Vec<_> = resolved
        .iter()
        .flatten()
        .map(|value| value.dir.as_str())
        .collect();
    let managers = resolved
        .iter()
        .flatten()
        .filter_map(|value| value.manager.as_ref())
        .map(|(key, value)| ((*key).to_string(), value.clone()));
    overlay(&mut env, managers, host.is_windows());
    if dirs.is_empty() {
        return env;
    }
    let key = env
        .keys()
        .find(|key| key.eq_ignore_ascii_case("PATH"))
        .cloned()
        .unwrap_or_else(|| if host.is_windows() { "Path" } else { "PATH" }.into());
    let separator = host.path_list_separator();
    let mut path = dirs.join(separator);
    if let Some(existing) = env.get(&key).filter(|value| !value.is_empty()) {
        path.push_str(separator);
        path.push_str(existing);
    }
    env.insert(key, path);
    env
}

/// The directories [`build`] puts at the front of `PATH`, in order: Node's, then Bun's.
/// A shell that runs the user's startup files afterwards uses this to put them back in front.
///
/// # Example
///
/// ```
/// use mangostudio_runtime_cold::commands::toolchain::{pinned_dirs, NativeToolchainFs};
/// use mangostudio_runtime_cold::probing::detection::path_env::PathEnv;
/// assert!(pinned_dirs(&PathEnv::default(), None, &NativeToolchainFs).is_empty());
/// ```
pub fn pinned_dirs(
    host: &PathEnv,
    selection: Option<&Selection>,
    fs: &dyn ToolchainFs,
) -> Vec<String> {
    selection
        .map(|selection| resolve_selection(host, selection, fs))
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .map(|value| value.dir)
        .collect()
}

fn resolve_selection(
    host: &PathEnv,
    selection: &Selection,
    fs: &dyn ToolchainFs,
) -> [Option<Resolved>; 2] {
    [
        resolve(host, "node", &selection.node, fs),
        resolve(host, "bun", &selection.bun, fs),
    ]
}

fn resolve(host: &PathEnv, runtime: &str, choice: &str, fs: &dyn ToolchainFs) -> Option<Resolved> {
    if choice != "auto" {
        // A pin is the probe's canonical path, which on Windows is verbatim (`\\?\C:\...`). The
        // `npm` and `npx` scripts do not run when PATH finds them under that spelling.
        let win32 = simplify_verbatim(choice);
        return Some(Resolved {
            dir: dirname_path(&host.platform, win32.as_deref().unwrap_or(choice)),
            manager: None,
            reason: None,
        });
    }
    if runtime == "node" {
        return auto_node(host, fs);
    }
    let root = host
        .non_blank_var("BUN_INSTALL")
        .map(str::to_owned)
        .unwrap_or_else(|| join_path(&host.platform, &[&host.home_dir, ".bun"]));
    managed(
        host,
        fs,
        "BUN_INSTALL",
        &root,
        join_path(&host.platform, &[&root, "bin"]),
        "bun",
    )
}

fn managed(
    host: &PathEnv,
    fs: &dyn ToolchainFs,
    key: &'static str,
    root: &str,
    dir: String,
    binary: &str,
) -> Option<Resolved> {
    let binary = if host.is_windows() {
        format!("{binary}.exe")
    } else {
        binary.into()
    };
    if !fs.exists(&join_path(&host.platform, &[&dir, &binary])) {
        return None;
    }
    Some(Resolved {
        dir,
        // Also when the user's own variable leads nowhere: the command must not see another folder.
        manager: (host.non_blank_var(key) != Some(root)).then(|| (key, root.into())),
        reason: Some(RuntimeAutoReason::ManagerDefault),
    })
}

fn auto_node(host: &PathEnv, fs: &dyn ToolchainFs) -> Option<Resolved> {
    if let Some(nvm) = auto_nvm(host, fs) {
        return Some(nvm);
    }
    for root in fnm_root_candidates(host) {
        let dir = fnm_default_alias_bin_dir(&host.platform, &root);
        if let Some(found) = managed(host, fs, "FNM_DIR", &root, dir, "node") {
            return Some(found);
        }
    }
    let binary = if host.is_windows() {
        "node.exe"
    } else {
        "node"
    };
    let candidates: Vec<_> = well_known_node_directories(host)
        .into_iter()
        .filter(|dir| fs.exists(&join_path(&host.platform, &[dir, binary])))
        .collect();
    let inherited = host
        .env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| value.as_str())
        .unwrap_or("");
    let inherited: HashSet<_> = inherited
        .split(host.path_list_separator())
        .map(|entry| normalized_managed_path(entry.trim(), &host.platform))
        .collect();
    if candidates
        .iter()
        .any(|dir| inherited.contains(&normalized_managed_path(dir.trim(), &host.platform)))
    {
        return None;
    }
    candidates.into_iter().next().map(|dir| Resolved {
        dir,
        manager: None,
        reason: Some(RuntimeAutoReason::WellKnownDirectory),
    })
}

fn auto_nvm(host: &PathEnv, fs: &dyn ToolchainFs) -> Option<Resolved> {
    let (root, _) = nvm_root_candidates(host)
        .into_iter()
        .find(|(_, script)| fs.exists(script))?;
    let version = nvm_default(fs, &root)?;
    let dir = join_path(
        "linux",
        &[&root, "versions", "node", &format!("v{version}"), "bin"],
    );
    managed(host, fs, "NVM_DIR", &root, dir, "node")
}

fn nvm_default(fs: &dyn ToolchainFs, root: &str) -> Option<String> {
    let mut walk = NvmDefaultWalk::default();
    let mut alias = "default".to_owned();
    loop {
        let content = fs.read_alias(&join_path("linux", &[root, "alias", &alias]))?;
        match walk.step(&content, || nvm_installed(fs, root)) {
            NvmAliasStep::Version(version) => return Some(version),
            NvmAliasStep::Follow(next) => alias = next,
            NvmAliasStep::Unresolved => return None,
        }
    }
}

/// The versions with a Node binary, as `major.minor.patch`.
fn nvm_installed(fs: &dyn ToolchainFs, root: &str) -> Vec<String> {
    let versions = join_path("linux", &[root, "versions", "node"]);
    fs.entries(&versions)
        .iter()
        .filter_map(|entry| normalize_node_version(entry))
        .filter(|version| {
            fs.exists(&join_path(
                "linux",
                &[&versions, &format!("v{version}"), "bin", "node"],
            ))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct FakeFs {
        files: HashMap<String, String>,
        directories: HashMap<String, Vec<String>>,
    }

    impl ToolchainFs for FakeFs {
        fn exists(&self, path: &str) -> bool {
            self.files.contains_key(path)
        }
        fn read_alias(&self, path: &str) -> Option<String> {
            self.files.get(path).cloned()
        }
        fn entries(&self, path: &str) -> Vec<String> {
            self.directories.get(path).cloned().unwrap_or_default()
        }
    }

    /// Counts the real directory scans the native reader performs.
    #[derive(Default)]
    struct CountingDirectoryReader {
        scans: std::cell::Cell<usize>,
    }

    impl read_cache::Reader for CountingDirectoryReader {
        type Value = Vec<String>;
        fn identity(&self, path: &str) -> Option<String> {
            read_cache::Reader::identity(&NativeDirectoryReader, path)
        }
        fn read(&self, path: &str) -> Option<Vec<String>> {
            self.scans.set(self.scans.get() + 1);
            read_cache::Reader::read(&NativeDirectoryReader, path)
        }
    }

    /// Regression: on Windows a directory identity read failed, so every
    /// resolution re-scanned the managed-versions directory.
    #[test]
    fn an_unchanged_versions_directory_is_scanned_once() {
        let versions = crate::test_support::scratch_dir("toolchain-versions-cache");
        std::fs::create_dir(versions.join("v22.0.0")).unwrap();
        let path = versions.to_str().unwrap();
        let cache = read_cache::ReadCache::default();
        let reader = CountingDirectoryReader::default();
        for _ in 0..3 {
            assert_eq!(cache.read(path, &reader).unwrap(), ["v22.0.0"]);
        }
        assert_eq!(
            reader.scans.get(),
            1,
            "expected directory scans: 1 (then cache hits) | received: {}",
            reader.scans.get()
        );
    }

    fn host(platform: &str) -> PathEnv {
        PathEnv {
            platform: platform.into(),
            home_dir: "/home/test".into(),
            env: HashMap::from([("PATH".into(), "/base".into())]),
        }
    }

    fn auto() -> Selection {
        Selection {
            node: "auto".into(),
            bun: "auto".into(),
        }
    }

    #[test]
    fn pinned_dirs_list_exactly_the_directories_build_prepends() {
        let host = host("linux");
        let fs = FakeFs::default();
        assert!(
            pinned_dirs(&host, None, &fs).is_empty(),
            "expected no pinned dirs without a selection"
        );
        let selection = Selection {
            node: "/opt/node/bin/node".into(),
            bun: "/opt/bun/bin/bun".into(),
        };
        let dirs = pinned_dirs(&host, Some(&selection), &fs);
        assert_eq!(
            dirs,
            ["/opt/node/bin", "/opt/bun/bin"],
            "expected node then bun directories | received {dirs:?}"
        );
        assert_eq!(
            build(&host, Some(&selection), &fs)["PATH"],
            format!("{}:/base", dirs.join(":"))
        );
    }

    #[test]
    fn absent_selection_preserves_source_and_pins_prepend_node_then_bun() {
        let host = host("linux");
        let fs = FakeFs::default();
        assert_eq!(build(&host, None, &fs)["PATH"], "/base");
        let selection = Selection {
            node: "/opt/node/bin/node".into(),
            bun: "/opt/bun/bin/bun".into(),
        };
        assert_eq!(
            build(&host, Some(&selection), &fs)["PATH"],
            "/opt/node/bin:/opt/bun/bin:/base"
        );
        let mut windows = host;
        windows.platform = "win32".into();
        windows.env = HashMap::from([("Path".into(), "C:\\base".into())]);
        let selection = Selection {
            node: "C:\\node\\node.exe".into(),
            bun: "D:\\bun\\bun.exe".into(),
        };
        assert_eq!(
            build(&windows, Some(&selection), &fs)["Path"],
            "C:\\node;D:\\bun;C:\\base"
        );
    }

    /// Regression: a pin holds the probe's canonical path, `\\?\C:\...`. With that spelling on
    /// `PATH`, `node` started but the `npm` and `npx` scripts beside it did not.
    #[test]
    fn a_pin_reaches_path_in_its_win32_spelling() {
        let host = host("win32");
        let selection = Selection {
            node: r"\\?\C:\node\node.exe".into(),
            bun: r"\\?\UNC\srv\tools\bun\bun.exe".into(),
        };
        let path = build(&host, Some(&selection), &FakeFs::default())["PATH"].clone();
        assert_eq!(
            path, r"C:\node;\\srv\tools\bun;/base",
            "expected no \\\\?\\ entry on PATH | received {path}"
        );
    }

    #[test]
    fn windows_snapshot_path_aliases_do_not_override_selected_toolchains() {
        let mut host = host("win32");
        host.env.insert("Path".into(), "C:\\old".into());
        let selection = Selection {
            node: "C:\\node\\node.exe".into(),
            bun: "C:\\bun\\bun.exe".into(),
        };
        let env = build(&host, Some(&selection), &FakeFs::default());
        assert_eq!(
            env.keys()
                .filter(|key| key.eq_ignore_ascii_case("PATH"))
                .count(),
            1
        );
        assert_eq!(env["PATH"], "C:\\node;C:\\bun;/base");
    }

    #[test]
    fn aliases_are_resolved_fresh_and_manager_variables_are_inferred() {
        let mut fs = FakeFs::default();
        fs.files
            .insert("/home/test/.nvm/nvm.sh".into(), String::new());
        fs.files
            .insert("/home/test/.nvm/alias/default".into(), "lts/*".into());
        fs.files
            .insert("/home/test/.nvm/alias/lts/*".into(), "v22.1.0".into());
        fs.files.insert(
            "/home/test/.nvm/versions/node/v22.1.0/bin/node".into(),
            String::new(),
        );
        fs.files
            .insert("/home/test/.bun/bin/bun".into(), String::new());
        let first = build(&host("linux"), Some(&auto()), &fs);
        assert_eq!(first["NVM_DIR"], "/home/test/.nvm");
        assert_eq!(first["BUN_INSTALL"], "/home/test/.bun");
        assert_eq!(
            first["PATH"],
            "/home/test/.nvm/versions/node/v22.1.0/bin:/home/test/.bun/bin:/base"
        );
        fs.files
            .insert("/home/test/.nvm/alias/lts/*".into(), "v24.0.0".into());
        fs.files.insert(
            "/home/test/.nvm/versions/node/v24.0.0/bin/node".into(),
            String::new(),
        );
        assert!(build(&host("linux"), Some(&auto()), &fs)["PATH"].contains("v24.0.0"));
    }

    #[test]
    fn fnm_fallback_preserves_configured_manager_and_windows_skips_nvm() {
        let mut host = host("win32");
        host.env.insert("FNM_DIR".into(), "C:\\fnm".into());
        let dir = fnm_default_alias_bin_dir("win32", "C:\\fnm");
        let mut fs = FakeFs::default();
        fs.files
            .insert(join_path("win32", &[&dir, "node.exe"]), String::new());
        let env = build(&host, Some(&auto()), &fs);
        assert_eq!(env["FNM_DIR"], "C:\\fnm");
        assert_eq!(env["PATH"], format!("{dir};/base"));
        assert!(!env.contains_key("NVM_DIR"));
    }

    #[test]
    fn a_windows_manager_variable_replaces_the_hosts_spelling() {
        let mut host = host("win32");
        // Detection reads the exact name, so it takes the default root and sets it.
        host.env
            .insert("Bun_Install".into(), "C:\\elsewhere".into());
        let root = join_path("win32", &[&host.home_dir, ".bun"]);
        let mut fs = FakeFs::default();
        fs.files.insert(
            join_path("win32", &[&root, "bin", "bun.exe"]),
            String::new(),
        );
        let env = build(&host, Some(&auto()), &fs);
        let spelled: Vec<_> = env
            .keys()
            .filter(|key| key.eq_ignore_ascii_case("BUN_INSTALL"))
            .collect();
        assert_eq!(spelled, ["BUN_INSTALL"], "expected one BUN_INSTALL");
    }

    #[test]
    fn fnm_dir_names_the_folder_whose_node_is_used() {
        let dir = fnm_default_alias_bin_dir("linux", "/home/test/.local/share/fnm");
        let mut fs = FakeFs::default();
        fs.files
            .insert(join_path("linux", &[&dir, "node"]), String::new());
        for inherited in [None, Some("/gone/fnm")] {
            let mut host = host("linux");
            if let Some(root) = inherited {
                host.env.insert("FNM_DIR".into(), root.into());
            }
            let env = build(&host, Some(&auto()), &fs);
            assert_eq!(env["PATH"], format!("{dir}:/base"));
            assert_eq!(
                env["FNM_DIR"], "/home/test/.local/share/fnm",
                "FNM_DIR of a command that started with {inherited:?}"
            );
        }
    }

    #[test]
    fn auto_keeps_inherited_general_purpose_path_order() {
        let mut host = host("darwin");
        host.env.insert(
            "PATH".into(),
            "/opt/homebrew/bin:/usr/local/bin:/base".into(),
        );
        let mut fs = FakeFs::default();
        fs.files.insert("/usr/local/bin/node".into(), String::new());
        fs.files
            .insert("/opt/homebrew/bin/node".into(), String::new());
        assert_eq!(build(&host, Some(&auto()), &fs)["PATH"], host.env["PATH"]);
        host.env.insert("PATH".into(), "/base".into());
        assert!(build(&host, Some(&auto()), &fs)["PATH"].ends_with(":/base"));
    }

    #[test]
    fn auto_with_nothing_resolvable_sets_no_manager_variables() {
        let host = host("linux");
        let env = build(&host, Some(&auto()), &FakeFs::default());
        for key in ["NVM_DIR", "FNM_DIR", "BUN_INSTALL"] {
            assert!(
                !env.contains_key(key),
                "expected no {key} when nothing resolves | received {:?}",
                env.get(key)
            );
        }
        assert_eq!(
            env["PATH"], "/base",
            "expected the inherited PATH unchanged | received {:?}",
            env["PATH"]
        );
    }

    fn probed(path: &str, effective: bool) -> RuntimeInstallation {
        RuntimeInstallation {
            path: path.into(),
            raw_path: path.into(),
            version: Some("22.1.0".into()),
            origin: crate::probing::detection::types::RuntimeOrigin::Path,
            path_index: Some(0),
            effective,
            alias_of: None,
            managed_by: None,
            path_source: None,
        }
    }

    #[test]
    fn auto_selection_names_the_nvm_default_that_a_spawn_would_put_first() {
        let mut fs = FakeFs::default();
        fs.files
            .insert("/home/test/.nvm/nvm.sh".into(), String::new());
        fs.files
            .insert("/home/test/.nvm/alias/default".into(), "v22.1.0".into());
        let nvm_node = "/home/test/.nvm/versions/node/v22.1.0/bin/node";
        fs.files.insert(nvm_node.into(), String::new());
        // The inherited PATH names a different Node first; `auto` must not report it.
        let installations = [probed("/usr/bin/node", true), probed(nvm_node, false)];

        let selection =
            auto_selection(&host("linux"), RuntimeId::Node, &installations, &fs).unwrap();

        assert_eq!(
            selection,
            RuntimeAutoSelection {
                reason: RuntimeAutoReason::ManagerDefault,
                dir: Some("/home/test/.nvm/versions/node/v22.1.0/bin".into()),
                installation_path: Some(nvm_node.into()),
            },
            "expected auto to pick the nvm default over the inherited /usr/bin/node"
        );
    }

    #[test]
    fn auto_selection_falls_back_to_the_inherited_effective_installation() {
        let fs = FakeFs::default();
        let installations = [probed("/usr/bin/node", true)];

        assert_eq!(
            auto_selection(&host("linux"), RuntimeId::Node, &installations, &fs),
            Some(RuntimeAutoSelection {
                reason: RuntimeAutoReason::InheritedPath,
                dir: None,
                installation_path: Some("/usr/bin/node".into()),
            })
        );
        assert_eq!(
            auto_selection(&host("linux"), RuntimeId::Node, &[], &fs),
            None
        );
    }

    #[test]
    fn auto_selection_reports_a_well_known_directory_off_path() {
        let mut fs = FakeFs::default();
        fs.files.insert("/usr/local/bin/node".into(), String::new());
        let installations = [probed("/usr/local/bin/node", false)];

        let selection =
            auto_selection(&host("darwin"), RuntimeId::Node, &installations, &fs).unwrap();

        assert_eq!(selection.reason, RuntimeAutoReason::WellKnownDirectory);
        assert_eq!(
            selection.installation_path.as_deref(),
            Some("/usr/local/bin/node")
        );
    }

    #[test]
    fn auto_selection_only_answers_for_node_and_bun() {
        let fs = FakeFs::default();
        let installations = [probed("/usr/bin/git", true)];
        assert_eq!(
            auto_selection(&host("linux"), RuntimeId::Git, &installations, &fs),
            None
        );
    }

    #[test]
    fn an_empty_inherited_path_gets_no_stray_separator() {
        let mut host = host("linux");
        host.env.insert("PATH".into(), String::new());
        let mut fs = FakeFs::default();
        fs.files
            .insert("/home/test/.bun/bin/bun".into(), String::new());
        let env = build(&host, Some(&auto()), &fs);
        assert_eq!(
            env["PATH"], "/home/test/.bun/bin",
            "expected only the resolved bun dir, no trailing ':' | received {:?}",
            env["PATH"]
        );
        host.env.remove("PATH");
        let env = build(&host, Some(&auto()), &fs);
        assert_eq!(
            env.get("PATH").map(String::as_str),
            Some("/home/test/.bun/bin"),
            "expected a missing PATH to become just the resolved dir | received {env:?}"
        );
    }

    #[test]
    fn configured_nvm_dir_and_bun_install_are_used_and_preserved() {
        let mut host = host("linux");
        host.env.insert("NVM_DIR".into(), "/custom/nvm".into());
        host.env.insert("BUN_INSTALL".into(), "/custom/bun".into());
        let mut fs = FakeFs::default();
        fs.files.insert("/custom/nvm/nvm.sh".into(), String::new());
        fs.files
            .insert("/custom/nvm/alias/default".into(), "v22.1.0".into());
        fs.files.insert(
            "/custom/nvm/versions/node/v22.1.0/bin/node".into(),
            String::new(),
        );
        fs.files.insert("/custom/bun/bin/bun".into(), String::new());
        let env = build(&host, Some(&auto()), &fs);
        assert_eq!(
            (env["NVM_DIR"].as_str(), env["BUN_INSTALL"].as_str()),
            ("/custom/nvm", "/custom/bun"),
            "expected the configured manager roots kept | received NVM_DIR={:?} BUN_INSTALL={:?}",
            env["NVM_DIR"],
            env["BUN_INSTALL"]
        );
        assert_eq!(
            env["PATH"], "/custom/nvm/versions/node/v22.1.0/bin:/custom/bun/bin:/base",
            "expected PATH built from the configured roots | received {:?}",
            env["PATH"]
        );
    }

    #[test]
    fn native_filesystem_bounds_alias_reads_and_reports_missing_paths() {
        let dir = crate::test_support::scratch_dir("toolchain-native");
        let alias = dir.join("alias");
        std::fs::write(&alias, "v22.1.0").unwrap();
        let path = alias.to_str().unwrap();
        assert!(NativeToolchainFs.exists(path));
        assert_eq!(NativeToolchainFs.read_alias(path), Some("v22.1.0".into()));
        assert_eq!(NativeToolchainFs.entries(dir.to_str().unwrap()), ["alias"]);
        std::fs::write(&alias, "x".repeat(4097)).unwrap();
        assert_eq!(NativeToolchainFs.read_alias(path), None);
        let missing = dir.join("missing");
        let missing = missing.to_str().unwrap();
        assert!(!NativeToolchainFs.exists(missing));
        assert_eq!(NativeToolchainFs.read_alias(missing), None);
        assert!(NativeToolchainFs.entries(missing).is_empty());
    }
}

#[cfg(all(test, unix))]
#[test]
fn native_directory_cache_tracks_installs_and_equal_metadata_replacement() {
    use crate::test_support::scratch_dir;
    let home = scratch_dir("toolchain-directory-cache");
    let versions = home.join("versions");
    std::fs::create_dir(&versions).unwrap();
    std::fs::create_dir(versions.join("v20.0.0")).unwrap();
    let path = versions.to_str().unwrap();
    assert_eq!(NativeToolchainFs.entries(path), ["v20.0.0"]);
    std::fs::create_dir(versions.join("v22.0.0")).unwrap();
    std::fs::File::open(&versions)
        .unwrap()
        .set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(100))
        .unwrap();
    assert!(NativeToolchainFs.entries(path).contains(&"v22.0.0".into()));
    let modified = std::fs::metadata(&versions).unwrap().modified().unwrap();
    std::fs::rename(&versions, home.join("old-versions")).unwrap();
    std::fs::create_dir(&versions).unwrap();
    std::fs::create_dir(versions.join("v24.0.0")).unwrap();
    std::fs::File::open(&versions)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(NativeToolchainFs.entries(path), ["v24.0.0"]);
}

#[cfg(all(test, unix))]
#[test]
fn alias_cache_observes_in_place_edits_with_restored_timestamps() {
    use crate::test_support::scratch_dir;
    let home = scratch_dir("toolchain-alias-cache");
    let alias = home.join("default");
    assert!(
        NativeToolchainFs
            .read_alias(alias.to_str().unwrap())
            .is_none()
    );
    std::fs::write(&alias, "v20.0.0").unwrap();
    let modified = std::fs::metadata(&alias).unwrap().modified().unwrap();
    assert_eq!(
        NativeToolchainFs
            .read_alias(alias.to_str().unwrap())
            .as_deref(),
        Some("v20.0.0")
    );
    std::fs::write(&alias, "v22.0.0").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&alias)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(
        NativeToolchainFs
            .read_alias(alias.to_str().unwrap())
            .as_deref(),
        Some("v22.0.0")
    );
}
