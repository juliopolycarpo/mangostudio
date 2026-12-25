//! The acceptance-named behaviours of the five read methods, exercised
//! through [`LibraryService`] with an injected path seam, clock and
//! filesystem, including remote isolation, a relocated home, bounded workers
//! and capability truth.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use mango_protocol::error::codes;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::cache::LibraryCache;
use super::discovery::{LocationSettings, ScanDeps};
use super::fs::{DirEntries, FileMeta, LibraryFs, NativeLibraryFs, ReadFailure};
use super::service::{
    LibraryService, PathEnvOnlyParams, PathEnvParams, ReadParams, ReadTreeParams, ScanParams,
    describe_locations,
};
use super::tree::{TreeError, read_library_tree};
use crate::consent::source::ConsentSource;
use crate::probing::host::{RealLocationFsProbe, compose_runtime_path_env};
use crate::probing::locations::{LOCATION_DEFINITIONS, LocationFsProbe, LocationLayout};
use crate::runtime_home::RuntimeSlot;
use crate::test_support::{ScratchDir, scratch_dir};

const SKILL: &str = "---\nname: alpha\ndescription: A skill.\n---\nbody\n";

struct Harness {
    service: LibraryService,
    clock: Arc<AtomicU64>,
    warnings: Arc<Mutex<Vec<String>>>,
    consent_home: ScratchDir,
}

/// A service whose `PathEnv` is this host's platform with `home` as the
/// home directory and `process_env` as the runtime's own environment —
/// the same composition `build_runtime_path_env` performs for real.
fn harness(home: &Path, process_env: &[(&str, &str)], fs: Arc<dyn LibraryFs>) -> Harness {
    let consent_home = scratch_dir("library-consent");
    let clock = Arc::new(AtomicU64::new(1));
    let warnings = Arc::new(Mutex::new(Vec::new()));
    let home = home.to_string_lossy().into_owned();
    let process_env: HashMap<String, String> = process_env
        .iter()
        .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
        .collect();
    let now = Arc::clone(&clock);
    let sink = Arc::clone(&warnings);
    Harness {
        service: LibraryService {
            consent: Arc::new(ConsentSource::new(
                RuntimeSlot::Host,
                consent_home.to_path_buf(),
            )),
            path_env: Arc::new(move |overrides| {
                compose_runtime_path_env(
                    process_env.clone(),
                    home.clone(),
                    crate::health::node_platform(),
                    overrides,
                )
            }),
            scan: ScanDeps {
                cache: Arc::new(LibraryCache::default()),
                fs,
                platform: crate::health::node_platform().to_string(),
                now_ms: Arc::new(move || now.load(Ordering::SeqCst)),
                warn: Arc::new(move |message: &str| sink.lock().unwrap().push(message.to_string())),
            },
        },
        clock,
        warnings,
        consent_home,
    }
}

fn write(path: &Path, contents: &[u8]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, contents).unwrap();
}

fn scan_params(settings: &[(&str, &str)], pins: Option<&[(&str, &str)]>) -> ScanParams {
    let mut location_settings = LocationSettings::new();
    for (scope, id) in settings {
        location_settings
            .entry((*scope).to_string())
            .or_default()
            .insert((*id).to_string(), true);
    }
    ScanParams {
        location_settings,
        force: None,
        kinds: None,
        location_path_overrides: None,
        sharing: None,
        path_env: pins.map(|pins| PathEnvParams {
            env: Some(
                pins.iter()
                    .map(|(k, v)| ((*k).into(), (*v).into()))
                    .collect(),
            ),
            workspace_root: None,
        }),
    }
}

fn slugs(result: &super::types::ScanResult) -> Vec<String> {
    let mut slugs: Vec<String> = result
        .entries
        .iter()
        .map(|entry| entry.resource.slug.clone())
        .collect();
    slugs.sort();
    slugs
}

fn skill_dir(root: &Path, slug: &str) -> PathBuf {
    let dir = root.join(slug);
    write(
        &dir.join("SKILL.md"),
        SKILL.replace("alpha", slug).as_bytes(),
    );
    dir
}

/// The library page scans without asking, so a slow location the user switched
/// off cannot hold it up.
#[tokio::test]
async fn only_a_scan_that_asks_reports_which_copies_share_a_file() {
    let home = scratch_dir("library-scan-sharing");
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    for (asked, reported) in [(None, false), (Some(false), false), (Some(true), true)] {
        let mut params = scan_params(&[], None);
        params.sharing = asked;
        let answer = harness
            .service
            .scan_and_sharing(params, CancellationToken::new())
            .await
            .unwrap();
        let wire = serde_json::to_value(&answer).unwrap();
        assert_eq!(
            wire.get("sharing").is_some(),
            reported,
            "expected sharing: {asked:?} to report it only when asked | received {wire}"
        );
        assert!(wire["entries"].is_array(), "received {wire}");
    }
}

#[tokio::test]
async fn relocated_local_home_resolves_every_root_under_it() {
    let relocated = scratch_dir("library-relocated-home");
    skill_dir(&relocated.join(".mango/skills"), "moved");
    let harness = harness(&relocated, &[], Arc::new(NativeLibraryFs));
    let cancel = CancellationToken::new();

    let scanned = harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    assert_eq!(
        slugs(&scanned),
        ["moved"],
        "expected the relocated home's skill | received {:?}",
        slugs(&scanned)
    );

    let locations = harness
        .service
        .locations(PathEnvOnlyParams::default(), cancel.clone())
        .await
        .unwrap();
    let mango_skills = locations["locations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|location| location["id"] == "mango-skills")
        .unwrap();
    let expected = relocated.join(".mango").join("skills");
    assert_eq!(
        mango_skills["path"].as_str(),
        Some(expected.to_string_lossy().as_ref()),
        "expected mango-skills under the relocated home | received {}",
        mango_skills["path"]
    );
    assert_eq!(mango_skills["exists"], true);

    let sources = harness
        .service
        .settings_sources(PathEnvOnlyParams::default(), cancel)
        .await
        .unwrap();
    assert_eq!(
        sources["homeDir"].as_str(),
        Some(relocated.to_string_lossy().as_ref())
    );
}

/// The runtime's own `SKILLS_DIR` is honoured; a hub pin overrides it only
/// for the call that carries it; and an unpinned scan inside the memo TTL
/// never receives the pinned scan's answer.
#[tokio::test]
async fn remote_scans_never_inherit_hub_pins_or_share_their_memo() {
    let home = scratch_dir("library-remote-isolation");
    let runtime_skills = home.join("runtime-skills");
    let hub_skills = home.join("hub-skills");
    skill_dir(&runtime_skills, "runtime-own");
    skill_dir(&hub_skills, "hub-pinned");
    let runtime_dir = runtime_skills.to_string_lossy().into_owned();
    let hub_dir = hub_skills.to_string_lossy().into_owned();
    let harness = harness(
        &home,
        &[("SKILLS_DIR", &runtime_dir)],
        Arc::new(NativeLibraryFs),
    );
    let cancel = CancellationToken::new();

    let unpinned = harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    assert_eq!(
        slugs(&unpinned),
        ["runtime-own"],
        "expected the runtime's own SKILLS_DIR"
    );

    let pinned = harness
        .service
        .scan(
            scan_params(&[], Some(&[("SKILLS_DIR", &hub_dir)])),
            cancel.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        slugs(&pinned),
        ["hub-pinned"],
        "expected the pin to apply to its own call"
    );

    let again = harness
        .service
        .scan(scan_params(&[], None), cancel)
        .await
        .unwrap();
    assert_eq!(
        slugs(&again),
        ["runtime-own"],
        "expected an unpinned scan to stay on the runtime's own roots | received {:?}",
        slugs(&again)
    );
}

/// A cached scan is served inside the TTL even after the disk changed (the
/// TypeScript behaviour), recomputed once the TTL passes, and recomputed at
/// once under `force`.
#[tokio::test]
async fn scan_memo_invalidates_on_ttl_and_force() {
    let home = scratch_dir("library-cache-invalidation");
    let skills = home.join(".mango/skills");
    let dir = skill_dir(&skills, "alpha");
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let cancel = CancellationToken::new();
    let hash = |result: &super::types::ScanResult| result.entries[0].instance.content_hash.clone();

    let first = harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    write(
        &dir.join("SKILL.md"),
        format!("{SKILL}changed and longer\n").as_bytes(),
    );

    harness.clock.store(1_000, Ordering::SeqCst);
    let memo = harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    assert_eq!(
        hash(&memo),
        hash(&first),
        "a scan inside the TTL must be the memo"
    );

    harness.clock.store(2_001, Ordering::SeqCst);
    let expired = harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    assert_ne!(
        hash(&expired),
        hash(&first),
        "a scan past the TTL must see the new bytes"
    );

    write(
        &dir.join("SKILL.md"),
        format!("{SKILL}third revision, longer still\n").as_bytes(),
    );
    let mut forced = scan_params(&[], None);
    forced.force = Some(true);
    let forced = harness.service.scan(forced, cancel).await.unwrap();
    assert_ne!(
        hash(&forced),
        hash(&expired),
        "force must bypass the memo inside the TTL"
    );
}

/// A folder on a lost network drive: a call that touches it does not come back
/// while the test runs.
fn hang_in(folder: &str, path: &str) {
    if path.contains(folder) {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}

struct HangingFs {
    folder: &'static str,
}

impl LibraryFs for HangingFs {
    fn read_dir<'a>(&'a self, path: &Path) -> std::io::Result<DirEntries<'a>> {
        hang_in(self.folder, &path.to_string_lossy());
        NativeLibraryFs.read_dir(path)
    }
    fn real_path(&self, path: &Path) -> std::io::Result<PathBuf> {
        NativeLibraryFs.real_path(path)
    }
    fn has_entry(&self, path: &Path) -> std::io::Result<bool> {
        NativeLibraryFs.has_entry(path)
    }
    fn stat(&self, path: &Path) -> std::io::Result<FileMeta> {
        NativeLibraryFs.stat(path)
    }
    fn read_file(
        &self,
        root: Option<&Path>,
        path: &Path,
        max: u64,
    ) -> Result<Vec<u8>, ReadFailure> {
        NativeLibraryFs.read_file(root, path, max)
    }
}

#[tokio::test]
async fn a_scan_reports_a_folder_that_hangs_and_reads_the_others() {
    let home = scratch_dir("library-scan-hang");
    skill_dir(&home.join(".mango/skills"), "alpha");
    let folder = ".claude";
    let harness = harness(&home, &[], Arc::new(HangingFs { folder }));
    let scan = harness.service.scan(
        scan_params(&[("home", "claude-skills")], None),
        CancellationToken::new(),
    );
    let scanned = tokio::time::timeout(std::time::Duration::from_secs(30), scan)
        .await
        .expect("expected the scan to stop waiting after 5 s | received no answer in 30 s")
        .unwrap();
    assert_eq!(slugs(&scanned), ["alpha"]);
    let diagnostics: Vec<_> = scanned
        .location_diagnostics
        .iter()
        .map(|row| (row.location_id, row.reason))
        .collect();
    assert_eq!(diagnostics, [("claude-skills", "unreadable")]);
}

struct HangingProbe {
    folder: &'static str,
}

impl LocationFsProbe for HangingProbe {
    fn exists(&self, path: &str) -> bool {
        hang_in(self.folder, path);
        RealLocationFsProbe.exists(path)
    }
    fn is_writable(&self, path: &str) -> bool {
        RealLocationFsProbe.is_writable(path)
    }
    fn is_readable(&self, path: &str) -> bool {
        RealLocationFsProbe.is_readable(path)
    }
    fn count_entries(&self, path: &str, layout: LocationLayout) -> Option<usize> {
        RealLocationFsProbe.count_entries(path, layout)
    }
}

#[test]
fn a_location_that_hangs_is_described_as_unreadable_beside_the_others() {
    let home = scratch_dir("library-locations-hang");
    skill_dir(&home.join(".mango/skills"), "alpha");
    skill_dir(&home.join(".claude/skills"), "beta");
    let env = compose_runtime_path_env(
        HashMap::new(),
        home.to_string_lossy().into_owned(),
        crate::health::node_platform(),
        None,
    );
    let started = std::time::Instant::now();
    let limit = std::time::Duration::from_secs(1);
    let hanging = Arc::new(HangingProbe { folder: ".claude" });
    let described = describe_locations(limit, &env, hanging);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(20),
        "expected an answer after 1 s | received one after {:?}",
        started.elapsed()
    );
    let ids: Vec<_> = described.iter().map(|status| status.id).collect();
    let registry: Vec<_> = LOCATION_DEFINITIONS.iter().map(|row| row.id).collect();
    assert_eq!(ids, registry, "expected registry order");
    let state = |id: &str| {
        let status = described.iter().find(|status| status.id == id).unwrap();
        (status.exists, status.readable, status.writable)
    };
    assert_eq!(state("claude-skills"), (true, false, false));
    assert_eq!(state("mango-skills"), (true, true, true));
}

/// Counts reads so an unchanged fingerprint provably never reopens bytes
/// (`instance-reader.test.ts` "does not reopen unchanged content when the
/// instance fingerprint is cached").
struct CountingFs {
    reads: AtomicUsize,
}

impl LibraryFs for CountingFs {
    fn read_dir<'a>(&'a self, path: &Path) -> std::io::Result<DirEntries<'a>> {
        NativeLibraryFs.read_dir(path)
    }
    fn real_path(&self, path: &Path) -> std::io::Result<PathBuf> {
        NativeLibraryFs.real_path(path)
    }
    fn has_entry(&self, path: &Path) -> std::io::Result<bool> {
        NativeLibraryFs.has_entry(path)
    }
    fn stat(&self, path: &Path) -> std::io::Result<FileMeta> {
        NativeLibraryFs.stat(path)
    }
    fn read_file(
        &self,
        root: Option<&Path>,
        path: &Path,
        max: u64,
    ) -> Result<Vec<u8>, ReadFailure> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        NativeLibraryFs.read_file(root, path, max)
    }
}

#[tokio::test]
async fn an_unchanged_fingerprint_never_reopens_the_bytes() {
    let home = scratch_dir("library-fingerprint");
    skill_dir(&home.join(".mango/skills"), "alpha");
    let fs = Arc::new(CountingFs {
        reads: AtomicUsize::new(0),
    });
    let harness = harness(&home, &[], fs.clone());
    let cancel = CancellationToken::new();
    harness
        .service
        .scan(scan_params(&[], None), cancel.clone())
        .await
        .unwrap();
    let after_first = fs.reads.load(Ordering::SeqCst);
    harness.clock.store(10_000, Ordering::SeqCst);
    harness
        .service
        .scan(scan_params(&[], None), cancel)
        .await
        .unwrap();
    assert_eq!(
        fs.reads.load(Ordering::SeqCst),
        after_first,
        "expected the second scan to hit the instance memo | received extra reads"
    );
}

/// Malformed and oversized inputs are named invalid instances or failed
/// sources, never an empty successful answer.
#[tokio::test]
async fn corrupt_and_oversized_inputs_are_reported_not_dropped() {
    let home = scratch_dir("library-corrupt");
    write(&home.join(".claude/settings.json"), b"{\"unterminated\": ");
    write(
        &home.join(".codex/config.toml"),
        &vec![b'#'; 2 * 1024 * 1024 + 1],
    );
    write(
        &home.join(".mango/config.toml"),
        &vec![b'#'; 512 * 1024 + 1],
    );
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let cancel = CancellationToken::new();

    let scanned = harness
        .service
        .scan(
            scan_params(
                &[("home", "claude-settings"), ("home", "codex-settings")],
                None,
            ),
            cancel.clone(),
        )
        .await
        .unwrap();
    let reason = |id: &str| {
        scanned
            .entries
            .iter()
            .find(|entry| entry.instance.location_id == id)
            .and_then(|entry| entry.instance.invalid_reason)
            .map(|reason| serde_json::to_value(reason).unwrap())
    };
    assert_eq!(
        reason("claude-settings"),
        Some(Value::from("invalid-metadata"))
    );
    assert_eq!(reason("codex-settings"), Some(Value::from("too-large")));

    let sources = harness
        .service
        .settings_sources(PathEnvOnlyParams::default(), cancel)
        .await
        .unwrap();
    let mango = sources["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|source| source["locationId"] == "mango-settings")
        .unwrap();
    assert_eq!(mango["present"], true);
    assert_eq!(mango["failureReason"], "too-large", "received {mango}");
}

/// The inherited silent case, pinned so a change to it is deliberate: an
/// existing location that cannot be listed contributes no rows but always
/// emits a diagnostic naming it.
#[tokio::test]
async fn an_unlistable_location_preserves_other_results_and_is_diagnosed() {
    let home = scratch_dir("library-unlistable");
    write(
        &home.join(".claude/skills/good/SKILL.md"),
        b"---\nname: good\n---\nGood skill\n",
    );
    write(
        &home.join(".claude/commands"),
        b"a file where a directory belongs",
    );
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let scanned = harness
        .service
        .scan(
            scan_params(
                &[("home", "claude-commands"), ("home", "claude-skills")],
                None,
            ),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert!(
        scanned
            .entries
            .iter()
            .all(|entry| entry.instance.location_id != "claude-commands")
    );
    assert!(
        scanned
            .entries
            .iter()
            .any(|entry| entry.resource.slug == "good")
    );
    assert_eq!(
        scanned.location_diagnostics[0].location_id,
        "claude-commands"
    );
    assert_eq!(scanned.location_diagnostics[0].reason, "not-directory");
    let warnings = harness.warnings.lock().unwrap();
    assert!(
        warnings
            .iter()
            .any(|warning| warning.contains("claude-commands")),
        "expected a skipped-location diagnostic | received {warnings:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_dangling_location_link_is_reported_as_unreadable() {
    let home = scratch_dir("library-dangling-location");
    let location = home.join(".mango/skills");
    std::fs::create_dir_all(home.join(".mango")).unwrap();
    std::os::unix::fs::symlink(home.join("missing"), &location).unwrap();
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    for override_path in [None, Some(format!("{}/", location.display()))] {
        let mut params = scan_params(&[], None);
        if let Some(path) = &override_path {
            params.location_path_overrides = Some([("mango-skills".into(), path.clone())].into());
        }
        let scanned = harness
            .service
            .scan(params, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            scanned
                .location_diagnostics
                .first()
                .map(|row| (row.location_id, row.reason)),
            Some(("mango-skills", "unreadable")),
            "expected a diagnostic for dangling skills path {override_path:?} | received {scanned:?}"
        );
    }
}

fn read_params(path: &Path, location_id: &str) -> ReadParams {
    ReadParams {
        path: path.to_string_lossy().into_owned(),
        location_id: location_id.to_string(),
        path_env: None,
        max_bytes: None,
        truncate_oversize: None,
    }
}

/// The single-file boundary is the agent home around the location.
#[cfg(unix)]
#[tokio::test]
async fn read_containment_follows_the_location_not_the_request() {
    let home = scratch_dir("library-read-containment");
    let claude = home.join(".claude");
    write(&home.join("passwd"), b"root:x:0:0");
    write(&claude.join("shared.md"), b"shared");
    std::os::unix::fs::symlink(home.join("passwd"), claude.join("CLAUDE.md")).unwrap();
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let cancel = CancellationToken::new();

    let escaped = harness
        .service
        .read(
            read_params(&claude.join("CLAUDE.md"), "claude-instructions"),
            cancel.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        escaped.denied,
        Some(true),
        "a symlink out of the agent home must be denied"
    );
    assert_eq!(escaped.content, "");

    std::fs::remove_file(claude.join("CLAUDE.md")).unwrap();
    std::os::unix::fs::symlink(claude.join("shared.md"), claude.join("CLAUDE.md")).unwrap();
    let inside = harness
        .service
        .read(
            read_params(&claude.join("CLAUDE.md"), "claude-instructions"),
            cancel.clone(),
        )
        .await
        .unwrap();
    assert_eq!((inside.denied, inside.content.as_str()), (None, "shared"));

    let elsewhere = harness
        .service
        .read(
            read_params(&home.join("passwd"), "claude-instructions"),
            cancel.clone(),
        )
        .await
        .unwrap();
    assert_eq!(
        elsewhere.denied,
        Some(true),
        "a path outside the named location must be denied"
    );

    let unknown = harness
        .service
        .read(
            read_params(&claude.join("CLAUDE.md"), "no-such-location"),
            cancel,
        )
        .await
        .unwrap();
    assert_eq!(
        unknown.reason.as_deref(),
        Some("Library location \"no-such-location\" does not resolve on this machine.")
    );
}

#[tokio::test]
async fn read_argument_errors_are_tool_argument_errors() {
    let home = scratch_dir("library-read-arguments");
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let mut params = read_params(Path::new(""), "claude-instructions");
    let error = harness
        .service
        .read(params, CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(error.details.unwrap()["kind"], "tool_argument");
    params = read_params(&home.join(".claude/CLAUDE.md"), "claude-instructions");
    params.max_bytes = Some(0.5);
    let error = harness
        .service
        .read(params, CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(
        error.message,
        "library.read requires a positive integer maxBytes."
    );
}

/// A `LibraryFs` that cancels the call while a file read is in flight.
struct CancellingFs {
    cancel: CancellationToken,
}

impl LibraryFs for CancellingFs {
    fn read_dir<'a>(&'a self, path: &Path) -> std::io::Result<DirEntries<'a>> {
        NativeLibraryFs.read_dir(path)
    }
    fn real_path(&self, path: &Path) -> std::io::Result<PathBuf> {
        NativeLibraryFs.real_path(path)
    }
    fn has_entry(&self, path: &Path) -> std::io::Result<bool> {
        NativeLibraryFs.has_entry(path)
    }
    fn stat(&self, path: &Path) -> std::io::Result<FileMeta> {
        NativeLibraryFs.stat(path)
    }
    fn read_file(
        &self,
        root: Option<&Path>,
        path: &Path,
        max: u64,
    ) -> Result<Vec<u8>, ReadFailure> {
        self.cancel.cancel();
        NativeLibraryFs.read_file(root, path, max)
    }
}

#[test]
fn read_tree_refuses_once_cancelled_mid_walk() {
    let home = scratch_dir("library-tree-cancel");
    let dir = skill_dir(&home.join("skills"), "alpha");
    write(&dir.join("second.md"), b"never returned");
    for (path, label) in [
        (dir.clone(), "directory"),
        (dir.join("SKILL.md"), "single file"),
    ] {
        let cancel = CancellationToken::new();
        let fs = CancellingFs {
            cancel: cancel.clone(),
        };
        let outcome = read_library_tree(
            &fs,
            &path.to_string_lossy(),
            &home.join("skills").to_string_lossy(),
            crate::health::node_platform(),
            &cancel,
        );
        assert_eq!(
            outcome,
            Err(TreeError::Cancelled),
            "{label}: expected a cancel during the first read to refuse the whole tree | received {outcome:?}"
        );
    }
}

#[tokio::test]
async fn every_method_refuses_a_call_cancelled_before_it_starts() {
    let home = scratch_dir("library-precancelled");
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    let cancel = CancellationToken::new();
    cancel.cancel();
    let service = &harness.service;
    let codes_seen = [
        service
            .scan(scan_params(&[], None), cancel.clone())
            .await
            .err()
            .map(|e| e.code),
        service
            .read(read_params(&home, "mango-skills"), cancel.clone())
            .await
            .err()
            .map(|e| e.code),
        service
            .read_tree(
                ReadTreeParams {
                    path: home.to_string_lossy().into(),
                    location_id: "mango-skills".into(),
                    path_env: None,
                },
                cancel.clone(),
            )
            .await
            .err()
            .map(|e| e.code),
        service
            .locations(PathEnvOnlyParams::default(), cancel.clone())
            .await
            .err()
            .map(|e| e.code),
        service
            .settings_sources(PathEnvOnlyParams::default(), cancel)
            .await
            .err()
            .map(|e| e.code),
    ];
    for code in codes_seen {
        assert_eq!(
            code.as_deref(),
            Some(codes::CANCELLED),
            "expected CANCELLED | received {code:?}"
        );
    }
}

/// Consent is re-read inside every call: withdrawing `library` between
/// calls refuses each method as a consent denial naming it, with no
/// filesystem work done.
#[tokio::test]
async fn withdrawn_library_consent_refuses_every_read() {
    let home = scratch_dir("library-consent-withdrawn");
    let harness = harness(&home, &[], Arc::new(NativeLibraryFs));
    crate::runtime_home::write_runtime_slot_config(
        RuntimeSlot::Host,
        &harness.consent_home,
        &[("allow", Some(serde_json::json!({ "library": false })))],
    )
    .unwrap();
    let service = &harness.service;
    let cancel = CancellationToken::new();
    let tree = ReadTreeParams {
        path: home.to_string_lossy().into(),
        location_id: "mango-skills".into(),
        path_env: None,
    };
    let refusals = [
        service
            .scan(scan_params(&[], None), cancel.clone())
            .await
            .err(),
        service
            .read(read_params(&home, "mango-skills"), cancel.clone())
            .await
            .err(),
        service.read_tree(tree, cancel.clone()).await.err(),
        service
            .locations(PathEnvOnlyParams::default(), cancel.clone())
            .await
            .err(),
        service
            .settings_sources(PathEnvOnlyParams::default(), cancel)
            .await
            .err(),
    ];
    for refusal in refusals {
        let refusal = refusal.expect("a withdrawn capability must refuse the call");
        assert_eq!(
            refusal.code,
            codes::DENIED,
            "expected DENIED | received {refusal:?}"
        );
        assert_eq!(
            refusal.details.unwrap()["missing"],
            serde_json::json!(["library"])
        );
    }
}

/// `features.library` is truthful: true only when all ten catalog methods
/// are registered *and* consent grants `library` (readonly included — it
/// grants library without fsWrite, and `library.backups` stays callable
/// there), and false for a partial registration whatever consent says.
#[test]
fn library_is_advertised_only_when_complete_and_consented() {
    let home = scratch_dir("library-capability");
    let consent = || ConsentSource::new(RuntimeSlot::Host, home.to_path_buf());
    let registry = super::register(crate::registry::Registry::new(), consent());
    let library_methods: Vec<&str> = mangostudio_runtime_contract::catalog::catalog()
        .methods
        .iter()
        .filter(|method| method.name.starts_with("library."))
        .map(|method| method.name.as_str())
        .collect();
    assert_eq!(
        library_methods.len(),
        10,
        "expected ten declared library methods | received {library_methods:?}"
    );
    let mut implemented = registry.implemented_methods();
    implemented.sort_unstable();
    let mut declared = library_methods.clone();
    declared.sort_unstable();
    assert_eq!(
        implemented, declared,
        "every catalog library method is registered"
    );
    let allow = |library: bool, fs_write: bool| {
        mangostudio_runtime_contract::manifest::RuntimeCapabilityAllow {
            fs_read: true,
            fs_write,
            shell: false,
            git: false,
            probing: true,
            mcp: false,
            library,
            checkpoints: false,
            update: false,
            external_agents: Some(false),
        }
    };
    let features = |registry: &crate::registry::Registry, library, fs_write| {
        crate::manifest::build_features(registry, &allow(library, fs_write), false).library
    };
    assert!(
        features(&registry, true, true),
        "expected library true under full consent | received false"
    );
    assert!(
        features(&registry, true, false),
        "expected library true under readonly consent (library without fsWrite) | received false"
    );
    assert!(
        !features(&registry, false, true),
        "expected library false once revoked | received true"
    );
    let service = Arc::new(LibraryService::native(consent()));
    let reads_only = super::service::register_service(crate::registry::Registry::new(), service);
    assert!(
        !features(&reads_only, true, true),
        "expected features.library false with 5 of 10 methods registered | received true"
    );
}
