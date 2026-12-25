//! Undo against sets on disk: restore, remove, the untrusted-manifest
//! refusals, and the skip reasons.

use super::*;
use crate::library::mutation::backup_store::{BackupManifest, SetOperation};
use crate::library::mutation::fakes::Home;
use crate::library::mutation::paths::ResourceKind;

fn never() -> Option<Interrupt> {
    None
}

/// A removal-shaped set for `destination`: a copy of it under the backup
/// root and an entry recording its current hash.
fn removal_set(home: &Home, backup_id: &str, destination: &std::path::Path) -> BackupEntry {
    removal_set_in_location(home, backup_id, destination, "claude-skills")
}

fn removal_set_in_location(
    home: &Home,
    backup_id: &str,
    destination: &std::path::Path,
    location_id: &str,
) -> BackupEntry {
    let backup_path = home
        .store
        .backup_existing(&destination.to_string_lossy(), location_id, "gh", backup_id)
        .unwrap();
    BackupEntry {
        location_id: location_id.into(),
        slug: "gh".into(),
        kind: ResourceKind::Directory,
        destination_path: destination.to_string_lossy().into_owned(),
        resolved_path: super::super::paths::resolve_through_existing_ancestor(
            &destination.to_string_lossy(),
        )
        .unwrap(),
        backup_path: Some(backup_path),
        written_content_hash: home.hash(destination, ResourceKind::Directory),
        resource_key: Some("skill:gh".into()),
        link_target: None,
    }
}

fn write(home: &Home, backup_id: &str, entries: Vec<BackupEntry>) {
    home.store
        .write_manifest(&BackupManifest {
            version: 3,
            backup_id: backup_id.into(),
            created_at_ms: 1.0,
            entries,
            operation: Some(SetOperation::Removal),
            environment_id: None,
            pinned: None,
            last_copy_resource_keys: None,
            shared_with: None,
        })
        .unwrap();
}

fn run(home: &Home, backup_id: &str) -> Result<UndoResult, UndoError> {
    execute_undo(
        backup_id,
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
}

/// The only entry of the set stays, for `reason`, and the report says `about`
/// in the paths or the error it gives.
fn assert_only_skipped(outcome: &Result<UndoResult, UndoError>, reason: &str, about: &str) {
    let Ok(report) = outcome else {
        panic!("expected the entry to be skipped as {reason} | received {outcome:?}");
    };
    let [skipped] = report.skipped.as_slice() else {
        panic!("expected one skipped entry | received {report:?}");
    };
    let told = format!(
        "{} {}",
        skipped.reason_paths.join(" "),
        skipped.detail.as_deref().unwrap_or_default()
    );
    assert_eq!(skipped.reason, reason, "received {skipped:?}");
    assert!(
        told.contains(about),
        "expected the reason to mention {about:?} | received {skipped:?}"
    );
    assert!(report.restored.is_empty() && report.removed.is_empty());
}

#[test]
fn a_missing_or_malformed_set_is_backup_missing() {
    let home = Home::new("undo-missing");
    for id in ["never-written", "../escape", ".hidden"] {
        assert!(
            matches!(run(&home, id), Err(UndoError::Missing(message)) if message.contains("is retained")),
            "expected {id:?} to be reported missing"
        );
    }
}

#[cfg(unix)]
#[test]
fn restores_a_removed_skill_under_a_dangling_directory_root() {
    let home = Home::new("undo-dangling-directory-root");
    let location = home.path(&[".claude", "skills"]);
    let real = home.path(&[".claude", "dotfiles"]);
    std::fs::rename(&location, &real).unwrap();
    let target = "dotfiles/";
    std::os::unix::fs::symlink(target, &location).unwrap();
    let destination = home.skill(&real.join("gh"), "body");
    let original = std::fs::read(destination.join("SKILL.md")).unwrap();
    let entry = removal_set(&home, "set", &destination);
    write(&home, "set", vec![entry]);
    std::fs::remove_dir_all(&real).unwrap();

    let report = run(&home, "set").unwrap();

    assert_eq!(report.restored.len(), 1, "received {report:?}");
    assert_eq!(std::fs::read_link(&location).unwrap().as_os_str(), target);
    assert_eq!(
        std::fs::read(destination.join("SKILL.md")).unwrap(),
        original
    );
}

#[test]
fn an_entry_outside_its_location_is_left_alone() {
    let home = Home::new("undo-forged");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let mut entry = removal_set(&home, "set", &destination);
    std::fs::remove_dir_all(&destination).unwrap();
    let outsider = home.scratch.join("not-a-library-path");
    std::fs::create_dir_all(&outsider).unwrap();
    entry.resolved_path = outsider.to_string_lossy().into_owned();
    write(&home, "set", vec![entry]);
    let outside = resolve_through_existing_ancestor(&outsider.to_string_lossy()).unwrap();
    assert_only_skipped(&run(&home, "set"), "destination-moved", &outside);
    assert!(outsider.exists(), "nothing outside the location is touched");
    assert!(!destination.exists());
}

#[test]
fn a_backup_path_outside_the_backup_root_is_skipped_as_missing() {
    let home = Home::new("undo-backup-outside");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let mut entry = removal_set(&home, "set", &destination);
    std::fs::remove_dir_all(&destination).unwrap();
    let elsewhere = home.skill(&home.scratch.join("elsewhere"), "planted");
    entry.backup_path = Some(elsewhere.to_string_lossy().into_owned());
    write(&home, "set", vec![entry]);
    let report = run(&home, "set").unwrap();
    assert_eq!(
        report.skipped[0].reason, "backup-missing",
        "received {report:?}"
    );
    assert!(!destination.exists(), "the planted tree is never copied in");
}

fn symlink_directory(target: &std::path::Path, link: &std::path::Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(target, link).unwrap();
}

#[test]
fn undo_checks_the_registry_write_policy_before_removing_resources() {
    let home = Home::new("undo-location-policy");
    let settings = home.path(&[".claude", "settings.json"]);
    std::fs::write(&settings, "{}").unwrap();
    let command = home.skill(&home.path(&[".claude", "commands", "gh.md"]), "keep");
    for (location, slug, path, kind, refusal) in [
        (
            "claude-settings",
            "settings",
            settings,
            ResourceKind::File,
            "claude-settings",
        ),
        (
            "claude-commands",
            "gh",
            command,
            ResourceKind::Directory,
            "claude-commands",
        ),
    ] {
        let destination_path = path.to_string_lossy().into_owned();
        write(
            &home,
            "set",
            vec![BackupEntry {
                location_id: location.into(),
                slug: slug.into(),
                kind,
                resolved_path: resolve_through_existing_ancestor(&destination_path).unwrap(),
                destination_path,
                backup_path: None,
                written_content_hash: home.hash(&path, kind),
                resource_key: None,
                link_target: None,
            }],
        );

        assert_only_skipped(&run(&home, "set"), "undo-failed", refusal);
        assert!(path.exists(), "the resource is untouched");
    }
}

#[test]
fn a_directory_location_itself_is_never_a_resource_destination() {
    let home = Home::new("undo-location-root");
    let location = home.path(&[".claude", "skills"]);
    let skill = home.skill(&location.join("gh"), "keep");
    let mut entry = removal_set(&home, "set", &location);
    entry.backup_path = None;
    write(&home, "set", vec![entry]);

    assert_only_skipped(&run(&home, "set"), "undo-failed", "is not a resource");
    assert!(skill.join("SKILL.md").exists(), "the resource is untouched");
}

#[test]
fn a_redirected_manifest_is_never_opened_by_undo() {
    let home = Home::new("undo-redirected-manifest");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "keep");
    let mut entry = removal_set(&home, "set", &destination);
    entry.backup_path = None;
    write(&home, "set", vec![entry]);

    let backup_set = home.backups.join("set");
    let outside = home.scratch.join("outside-set");
    std::fs::rename(&backup_set, &outside).unwrap();
    symlink_directory(&outside, &backup_set);

    let outcome = run(&home, "set");
    assert!(
        matches!(&outcome, Err(UndoError::Missing(_))),
        "expected the redirected backup manifest to be ignored | received {outcome:?}"
    );
    assert!(
        destination.join("SKILL.md").exists(),
        "the redirected manifest cannot drive undo"
    );
}

#[test]
fn undo_selects_only_the_requested_manifest_and_its_own_backup_members() {
    let home = Home::new("undo-set-identity");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "keep");
    let mut other_entry = removal_set(&home, "other", &destination);
    let other_backup = other_entry.backup_path.take().unwrap();
    write(&home, "other", vec![other_entry.clone()]);

    let requested = home.backups.join("requested");
    symlink_directory(&home.backups.join("other"), &requested);
    let redirected = run(&home, "requested");
    assert!(
        matches!(&redirected, Err(UndoError::Missing(_))),
        "expected the redirected set to be missing | received {redirected:?}"
    );
    assert!(destination.join("SKILL.md").exists());

    #[cfg(unix)]
    std::fs::remove_file(&requested).unwrap();
    #[cfg(windows)]
    std::fs::remove_dir(&requested).unwrap();
    std::fs::create_dir(&requested).unwrap();
    std::fs::copy(
        home.backups.join("other").join("manifest.json"),
        requested.join("manifest.json"),
    )
    .unwrap();
    let mismatched = run(&home, "requested");
    assert!(
        matches!(&mismatched, Err(UndoError::Missing(_))),
        "expected the mismatched manifest to be missing | received {mismatched:?}"
    );

    other_entry.backup_path = Some(other_backup);
    write(&home, "requested", vec![other_entry]);
    std::fs::remove_dir_all(&destination).unwrap();
    let report = run(&home, "requested").unwrap();
    assert_eq!(
        report
            .skipped
            .iter()
            .map(|entry| entry.reason)
            .collect::<Vec<_>>(),
        ["backup-missing"],
        "expected the other set's member to be skipped | received {report:?}"
    );
    assert!(!destination.exists());
}

#[cfg(unix)]
#[test]
fn undo_uses_the_same_configured_backup_root_spelling_as_the_writer() {
    let mut home = Home::new("undo-normalized-backup-root");
    let physical = home.scratch.join("physical");
    std::fs::create_dir_all(physical.join("nested")).unwrap();
    std::fs::create_dir(physical.join("backups")).unwrap();
    let redirect = home.scratch.join("redirect");
    symlink_directory(&physical.join("nested"), &redirect);
    home.store.root = format!("{}/../backups", redirect.display());

    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "original");
    let entry = removal_set(&home, "set", &destination);
    write(&home, "set", vec![entry]);
    std::fs::remove_dir_all(&destination).unwrap();
    let outcome = run(&home, "set");
    assert!(
        matches!(&outcome, Ok(report) if report.restored.len() == 1),
        "expected undo to read the backup where the store wrote it | received {outcome:?}"
    );
    assert!(destination.join("SKILL.md").exists());
}

#[test]
fn a_redirected_destination_ancestor_refuses_restore_and_removal() {
    for had_backup in [true, false] {
        let home = Home::new("undo-redirected-destination");
        let ancestor = home.path(&[".claude", "skills", "nested"]);
        let destination = home.skill(&ancestor.join("gh"), "original");
        let mut entry = removal_set(&home, "set", &destination);
        if !had_backup {
            entry.backup_path = None;
        }
        write(&home, "set", vec![entry]);

        // A raw filesystem operation on the recorded path now reaches
        // outside the registry location, without changing the written hash.
        let outside = home.scratch.join("outside-location");
        let outside_skill = home.skill(&outside.join("gh"), "original");
        let outside_before = std::fs::read(outside_skill.join("SKILL.md")).unwrap();
        std::fs::remove_dir_all(&ancestor).unwrap();
        symlink_directory(&outside, &ancestor);

        let leads_to = resolve_through_existing_ancestor(&outside_skill.to_string_lossy()).unwrap();
        assert_only_skipped(&run(&home, "set"), "destination-moved", &leads_to);
        assert_eq!(
            std::fs::read(outside_skill.join("SKILL.md")).unwrap(),
            outside_before
        );
    }
}

#[test]
fn a_redirected_backup_ancestor_is_skipped_as_missing() {
    use std::path::Path;

    let home = Home::new("undo-redirected-backup");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "original");
    let entry = removal_set(&home, "set", &destination);
    let member_parent = Path::new(entry.backup_path.as_deref().unwrap())
        .parent()
        .unwrap()
        .to_owned();
    write(&home, "set", vec![entry]);

    let outside = home.scratch.join("outside-backup");
    home.skill(&outside.join("gh"), "planted backup content");
    std::fs::remove_dir_all(&destination).unwrap();
    std::fs::remove_dir_all(&member_parent).unwrap();
    symlink_directory(&outside, &member_parent);

    let report = run(&home, "set").unwrap();
    assert_eq!(
        report
            .skipped
            .iter()
            .map(|entry| entry.reason)
            .collect::<Vec<_>>(),
        ["backup-missing"],
        "expected the redirected member to be skipped | received {report:?}"
    );
    assert!(
        !destination.exists(),
        "outside content must never be restored"
    );
}

#[test]
fn a_destination_changed_since_the_apply_is_left_alone() {
    let home = Home::new("undo-changed");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let entry = removal_set(&home, "set", &destination);
    std::fs::write(destination.join("SKILL.md"), "edited afterwards").unwrap();
    write(&home, "set", vec![entry]);
    let report = run(&home, "set").unwrap();
    assert_eq!(
        report.skipped[0].reason, "changed-since-apply",
        "received {report:?}"
    );
    assert_eq!(
        std::fs::read_to_string(destination.join("SKILL.md")).unwrap(),
        "edited afterwards"
    );
}

#[cfg(unix)]
#[test]
fn a_fifo_at_a_file_destination_is_refused_before_hashing() {
    use crate::library::mutation::hashing::HashError;
    use nix::sys::stat::Mode;
    use nix::unistd::mkfifo;

    let home = Home::new("undo-fifo-destination");
    let destination = home.path(&[".claude", "CLAUDE.md"]);
    std::fs::write(&destination, "original").unwrap();
    let hash = home.hash(&destination, ResourceKind::File);
    let destination_path = destination.to_string_lossy().into_owned();
    write(
        &home,
        "set",
        vec![BackupEntry {
            location_id: "claude-instructions".into(),
            slug: "global".into(),
            kind: ResourceKind::File,
            resolved_path: resolve_through_existing_ancestor(&destination_path).unwrap(),
            destination_path,
            backup_path: None,
            written_content_hash: hash,
            resource_key: None,
            link_target: None,
        }],
    );
    std::fs::remove_file(&destination).unwrap();
    mkfifo(&destination, Mode::S_IRUSR | Mode::S_IWUSR).unwrap();
    home.hasher.answer_once(
        &destination.to_string_lossy(),
        Err(HashError::Io("attempted to open FIFO for hashing".into())),
    );

    assert_only_skipped(&run(&home, "set"), "undo-failed", "not a regular file");
}

#[test]
fn an_existing_destination_with_an_unavailable_hash_is_left_alone() {
    use crate::library::mutation::hashing::HashError;

    for had_backup in [true, false] {
        let home = Home::new("undo-unverifiable");
        let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "original");
        let mut entry = removal_set(&home, "set", &destination);
        if !had_backup {
            entry.backup_path = None;
        }
        write(&home, "set", vec![entry]);
        let current = destination.join("SKILL.md");
        std::fs::write(&current, "new contents with an unreadable hash").unwrap();
        home.hasher.answer_once(
            &destination.to_string_lossy(),
            Err(HashError::Io("fixture hash read failed".into())),
        );

        assert_only_skipped(
            &run(&home, "set"),
            "undo-failed",
            "fixture hash read failed",
        );
        assert_eq!(
            std::fs::read_to_string(current).unwrap(),
            "new contents with an unreadable hash"
        );
    }
}

#[test]
fn a_pruned_copy_is_skipped_and_an_interrupt_stops_between_entries() {
    let home = Home::new("undo-pruned-copy");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let entry = removal_set(&home, "set", &destination);
    std::fs::remove_dir_all(&destination).unwrap();
    std::fs::remove_dir_all(entry.backup_path.as_deref().unwrap()).unwrap();
    write(&home, "set", vec![entry]);
    let report = run(&home, "set").unwrap();
    assert_eq!(
        report.skipped[0].reason, "backup-missing",
        "received {report:?}"
    );
    let interrupted = || Some(Interrupt::Cancelled);
    let stopped = execute_undo(
        "set",
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &interrupted,
    );
    assert!(
        matches!(&stopped, Err(UndoError::Interrupted(Interrupt::Cancelled, partial)) if partial.skipped.is_empty()),
        "expected an interruption before the first entry | received {stopped:?}"
    );
}

/// An undo interrupted between entries reports what it already restored.
#[test]
fn an_interrupted_undo_reports_what_it_already_restored() {
    let home = Home::new("undo-interrupted-partial");
    let first = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    let second = home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let mut entries = vec![removal_set(&home, "set", &first)];
    let agents = removal_set_in_location(&home, "set", &second, "agents-skills");
    entries.push(agents);
    std::fs::remove_dir_all(&first).unwrap();
    std::fs::remove_dir_all(&second).unwrap();
    write(&home, "set", entries);
    let checks = std::sync::atomic::AtomicUsize::new(0);
    let interrupted = || {
        (checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 1)
            .then_some(Interrupt::Cancelled)
    };
    let stopped = execute_undo(
        "set",
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &interrupted,
    );
    let Err(UndoError::Interrupted(Interrupt::Cancelled, partial)) = stopped else {
        panic!("expected an interrupted undo | received {stopped:?}");
    };
    assert_eq!(
        partial
            .restored
            .iter()
            .map(|entry| entry.location_id.as_str())
            .collect::<Vec<_>>(),
        vec!["agents-skills"],
        "entries are undone newest first, and the report names the one that landed"
    );
    assert!(second.exists() && !first.exists());
}

#[test]
fn an_unknown_location_is_refused_rather_than_guessed() {
    let home = Home::new("undo-unknown-location");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let mut entry = removal_set(&home, "set", &destination);
    entry.location_id = "not-a-location".into();
    write(&home, "set", vec![entry]);
    assert_only_skipped(&run(&home, "set"), "undo-failed", "not-a-location");
}

/// Applies `body` from Claude's copy to another location, as propagation does.
fn applied(home: &Home, location_id: &str, slug: &str, kind: ResourceKind, to: &[&str]) -> String {
    applied_with(home, home.hasher.as_ref(), location_id, slug, kind, to)
}

fn applied_with(
    home: &Home,
    hasher: &dyn ResourceHasher,
    location_id: &str,
    slug: &str,
    kind: ResourceKind,
    to: &[&str],
) -> String {
    use crate::library::mutation::apply::{ApplyContext, ApplyOperation, execute_apply};
    use crate::library::mutation::writer::DirectorySource;
    let source = match kind {
        ResourceKind::File => home.path(&[".claude", "CLAUDE.md"]),
        ResourceKind::Directory => home.path(&[".claude", "skills", slug]),
    };
    let root = home.path(to);
    let operation = ApplyOperation {
        resource_key: format!("test:{slug}"),
        location_id: location_id.into(),
        slug: slug.into(),
        operation: "create".into(),
        kind,
        expected_content_hash: home.hash(&source, kind),
        destination_root: root.to_string_lossy().into_owned(),
        directory: (kind == ResourceKind::Directory)
            .then(|| DirectorySource::Path(source.to_string_lossy().into_owned())),
        contents: (kind == ResourceKind::File)
            .then(|| std::sync::Arc::new(std::fs::read(&source).unwrap())),
        adaptation: None,
    };
    let result = execute_apply(
        &[operation],
        &ApplyContext {
            store: &home.store,
            hasher,
            env: &home.env,
            environment_id: None,
            backup_id: None,
            interrupted: &never,
        },
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    result.backup_id.unwrap()
}

fn assert_left_alone(report: &UndoResult) {
    assert_eq!(
        report.skipped.first().map(|skipped| skipped.reason),
        Some("shared-copy"),
        "expected the only copy to be left alone | received {report:?}"
    );
}

/// The user copies Claude's file to Codex and then links Claude's to it. The
/// date of a link says nothing: `cp -a` and `rsync -a` keep an old one.
#[cfg(unix)]
#[test]
fn undo_spares_a_file_that_a_link_with_an_old_date_leads_to() {
    let home = Home::new("undo-linked-since");
    let claude = home.path(&[".claude", "CLAUDE.md"]);
    let codex = home.path(&[".codex", "AGENTS.md"]);
    std::fs::write(&claude, "the only copy").unwrap();
    let set = applied(
        &home,
        "codex-instructions",
        "global",
        ResourceKind::File,
        &[".codex", "AGENTS.md"],
    );
    std::fs::remove_file(&claude).unwrap();
    std::os::unix::fs::symlink("../.codex/AGENTS.md", &claude).unwrap();
    let touched = std::process::Command::new("touch")
        .args(["-h", "-t", "202001010000"])
        .arg(&claude)
        .status()
        .unwrap();
    assert!(touched.success());
    assert_left_alone(&run(&home, &set).unwrap());
    assert_eq!(std::fs::read_to_string(&codex).unwrap(), "the only copy");
}

#[cfg(unix)]
#[test]
fn undo_spares_a_skill_whose_source_folder_became_a_link_to_it() {
    let home = Home::new("undo-folder-linked-since");
    let claude = home.path(&[".claude", "skills"]);
    home.skill(&claude.join("gh"), "the only copy");
    let set = applied(
        &home,
        "agents-skills",
        "gh",
        ResourceKind::Directory,
        &[".agents", "skills"],
    );
    std::fs::remove_dir_all(&claude).unwrap();
    std::os::unix::fs::symlink("../.agents/skills", &claude).unwrap();
    assert_left_alone(&run(&home, &set).unwrap());
    assert!(claude.join("gh").join("SKILL.md").exists());
}

#[cfg(unix)]
#[test]
fn undo_still_works_through_a_link_that_was_there_at_the_apply() {
    let home = Home::new("undo-linked-before");
    std::fs::write(home.path(&[".claude", "CLAUDE.md"]), "body").unwrap();
    let codex = home.path(&[".codex", "AGENTS.md"]);
    let mango = home.path(&[".mango", "AGENTS.md"]);
    for path in [&codex, &mango] {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    }
    std::os::unix::fs::symlink("../.codex/AGENTS.md", &mango).unwrap();
    let set = applied(
        &home,
        "codex-instructions",
        "global",
        ResourceKind::File,
        &[".codex", "AGENTS.md"],
    );
    let report = run(&home, &set).unwrap();
    assert_eq!(report.removed.len(), 1, "received {report:?}");
    assert!(!codex.exists());
}

/// An apply of the skill `gh` from Claude to `~/.agents/skills`.
#[cfg(unix)]
fn applied_skill(home: &Home) -> (std::path::PathBuf, String) {
    applied_skill_with(home, home.hasher.as_ref())
}

#[cfg(unix)]
fn applied_skill_with(home: &Home, hasher: &dyn ResourceHasher) -> (std::path::PathBuf, String) {
    let claude = home.path(&[".claude", "skills"]);
    home.skill(&claude.join("gh"), "the only copy");
    let to = [".agents", "skills"];
    let kind = ResourceKind::Directory;
    let set = applied_with(home, hasher, "agents-skills", "gh", kind, &to);
    (claude, set)
}

/// The folder the apply wrote to opens but does not list, so the link to it
/// is unknown.
#[cfg(unix)]
#[test]
fn undo_spares_a_copy_while_its_own_folder_cannot_be_listed() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("undo-unlisted-folder");
    let (claude, set) = applied_skill(&home);
    let agents = home.path(&[".agents", "skills"]);
    std::fs::remove_dir_all(&claude).unwrap();
    std::os::unix::fs::symlink("../.agents/skills", &claude).unwrap();
    let mode = |mode| {
        std::fs::set_permissions(&agents, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    mode(0o311);
    if std::fs::read_dir(&agents).is_ok() {
        return; // This user reads everything.
    }
    let report = run(&home, &set).unwrap();
    mode(0o755);
    let skipped = report.skipped.first();
    assert_eq!(
        skipped.map(|row| (
            row.reason,
            row.reason_paths
                .contains(&home.text(&[".agents", "skills"]))
        )),
        Some(("location-unreadable", true)),
        "received {report:?}"
    );
    assert!(claude.join("gh").join("SKILL.md").exists());
}

#[cfg(unix)]
#[test]
fn undo_ignores_an_unreadable_location_of_another_kind() {
    let home = Home::new("undo-unreadable-other-kind");
    let (_, set) = applied_skill(&home);
    let cursor = home.path(&[".cursor"]);
    std::fs::create_dir_all(&cursor).unwrap();
    std::os::unix::fs::symlink("commands", cursor.join("commands")).unwrap();
    let report = run(&home, &set).unwrap();
    assert_eq!(report.removed.len(), 1, "received {report:?}");
}

/// The user links Claude's folder to the new copy while the apply verifies it,
/// before the set is recorded.
#[cfg(unix)]
struct HasherWhileTheUserLinks {
    source: std::path::PathBuf,
    copy: std::path::PathBuf,
}

#[cfg(unix)]
impl ResourceHasher for HasherWhileTheUserLinks {
    fn hash_at(
        &self,
        path: &str,
        kind: ResourceKind,
    ) -> Result<String, crate::library::mutation::hashing::HashError> {
        if self.copy.exists() && !self.source.is_symlink() {
            std::fs::remove_dir_all(&self.source).unwrap();
            std::os::unix::fs::symlink("../.agents/skills", &self.source).unwrap();
        }
        crate::library::mutation::disk::NativeHasher.hash_at(path, kind)
    }
}

#[cfg(unix)]
#[test]
fn undo_spares_a_copy_that_was_linked_while_the_apply_was_recording() {
    let home = Home::new("undo-linked-during-apply");
    let hasher = HasherWhileTheUserLinks {
        source: home.path(&[".claude", "skills"]),
        copy: home.path(&[".agents", "skills", "gh"]),
    };
    let (claude, set) = applied_skill_with(&home, &hasher);
    assert!(claude.is_symlink(), "expected the link to be made in time");
    assert_left_alone(&run(&home, &set).unwrap());
    assert!(claude.join("gh").join("SKILL.md").exists());
}

/// `pack` is copied to `~/.agents` and its source deleted. `review`, inside the
/// copy, is then linked from another location.
#[test]
fn undo_spares_a_skill_that_a_folder_inside_it_is_linked_from() {
    let home = Home::new("undo-nested-link");
    let source = home.skill(&home.path(&[".claude", "skills", "pack"]), "pack");
    home.skill(&source.join("parts").join("review"), "the only copy");
    let to = [".agents", "skills"];
    let set = applied(&home, "agents-skills", "pack", ResourceKind::Directory, &to);
    std::fs::remove_dir_all(&source).unwrap();
    let review = [".agents", "skills", "pack", "parts", "review"];
    let linked = home.link_folder(&review, &[".claude", "skills", "review"]);
    let report = run(&home, &set).unwrap();
    assert_left_alone(&report);
    assert_eq!(report.skipped[0].reason_paths, [linked.to_string_lossy()]);
    assert!(linked.join("SKILL.md").exists());
}

#[test]
fn undo_puts_the_links_inside_a_skill_back_with_their_own_text() {
    use crate::library::mutation::fakes::{link_directory, link_file};
    let home = Home::new("undo-inner-links");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let shared = home.path(&[".claude", "skills", "shared"]);
    let inner = link_file("SKILL.md", &destination.join("AGENTS.md"));
    let mut entry = removal_set(&home, "set", &destination);
    // A backup is taken of whatever is there, so a link that leaves the skill
    // comes back as well, although nothing beside the backup answers to it.
    std::fs::create_dir_all(&shared).unwrap();
    std::fs::write(shared.join("a.md"), "a").unwrap();
    let outer = link_directory("../shared", &destination.join("refs"));
    std::fs::remove_dir_all(entry.backup_path.as_deref().unwrap()).unwrap();
    entry.backup_path = Some(
        home.store
            .backup_existing(&destination.to_string_lossy(), "claude-skills", "gh", "set")
            .unwrap(),
    );
    write(&home, "set", vec![entry]);
    std::fs::remove_dir_all(&destination).unwrap();

    let report = run(&home, "set").unwrap();

    assert_eq!(report.restored.len(), 1, "received {report:?}");
    for (link, text) in [("AGENTS.md", inner), ("refs", outer)] {
        assert_eq!(
            std::fs::read_link(destination.join(link))
                .unwrap()
                .as_os_str(),
            text.as_str(),
            "expected {link} to keep its own text"
        );
    }
    assert_eq!(
        std::fs::read_to_string(destination.join("refs").join("a.md")).unwrap(),
        "a",
        "expected the folder link to open as a folder"
    );
}

/// A copy went to two places, and one of them was moved and linked to since.
#[test]
fn undo_restores_the_rest_when_one_destination_leads_elsewhere() {
    let home = Home::new("undo-moved-location");
    let claude = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    let agents = home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let entries = vec![
        removal_set(&home, "set", &claude),
        removal_set_in_location(&home, "set", &agents, "agents-skills"),
    ];
    write(&home, "set", entries);
    std::fs::remove_dir_all(&claude).unwrap();
    std::fs::remove_dir_all(&agents).unwrap();
    let moved = home.path(&["dotfiles"]);
    std::fs::rename(home.path(&[".agents", "skills"]), &moved).unwrap();
    symlink_directory(&moved, &home.path(&[".agents", "skills"]));

    let outcome = run(&home, "set");

    let Ok(report) = outcome else {
        panic!("expected a report of both copies | received {outcome:?}");
    };
    assert_eq!(report.restored.len(), 1, "received {report:?}");
    assert!(claude.join("SKILL.md").exists());
    let skipped = &report.skipped[0];
    assert_eq!(
        (skipped.location_id.as_str(), skipped.reason),
        ("agents-skills", "destination-moved")
    );
    let leads_to = resolve_through_existing_ancestor(&moved.join("gh").to_string_lossy()).unwrap();
    assert_eq!(skipped.reason_paths, [leads_to]);
    assert!(!moved.join("gh").exists());
}

#[test]
fn undo_restores_the_rest_when_one_copy_cannot_be_written() {
    use crate::library::mutation::fakes::FsOp;
    let home = Home::new("undo-one-write-fails");
    let claude = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    let agents = home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let entries = vec![
        removal_set(&home, "set", &claude),
        removal_set_in_location(&home, "set", &agents, "agents-skills"),
    ];
    write(&home, "set", entries);
    std::fs::remove_dir_all(&claude).unwrap();
    std::fs::remove_dir_all(&agents).unwrap();
    home.fs.fail(FsOp::Rename, ".agents", 0);

    let outcome = run(&home, "set");

    let Ok(report) = outcome else {
        panic!("expected a report of both copies | received {outcome:?}");
    };
    assert_eq!(report.restored.len(), 1, "received {report:?}");
    assert_eq!(report.skipped[0].reason, "undo-failed");
    let wire = serde_json::to_value(&report.skipped[0]).unwrap();
    assert!(
        wire["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("injected Rename failure")),
        "expected the error in `detail` | received {wire}"
    );
}
