//! `library.apply` against sets on disk, plus isolated fault fixtures:
//! permission and path swaps between check and use, partial writes, and
//! interruption at an operation boundary.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;
use crate::library::mutation::disk::CopyPurpose;
use crate::library::mutation::fakes::{FsOp, Home, link_file};
use crate::library::mutation::undo::execute_undo;
use crate::library::mutation::writer::TransferredFile;

fn skill_op(
    home: &Home,
    location_id: &str,
    root: &[&str],
    source: &std::path::Path,
    hash: &str,
) -> ApplyOperation {
    ApplyOperation {
        resource_key: "skill:gh".into(),
        location_id: location_id.into(),
        slug: "gh".into(),
        operation: "create".into(),
        kind: ResourceKind::Directory,
        expected_content_hash: hash.into(),
        destination_root: home.text(root),
        directory: Some(DirectorySource::Path(source.to_string_lossy().into_owned())),
        contents: None,
        adaptation: None,
    }
}

fn never() -> Option<Interrupt> {
    None
}

fn run(home: &Home, operations: &[ApplyOperation]) -> ApplyResult {
    run_with(home, operations, &never)
}

fn run_with(
    home: &Home,
    operations: &[ApplyOperation],
    interrupted: &dyn Fn() -> Option<Interrupt>,
) -> ApplyResult {
    execute_apply(
        operations,
        &ApplyContext {
            store: &home.store,
            hasher: home.hasher.as_ref(),
            env: &home.env,
            environment_id: None,
            backup_id: None,
            interrupted,
        },
    )
}

fn undo(home: &Home, backup_id: &str) -> super::super::undo::UndoResult {
    execute_undo(
        backup_id,
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
    .unwrap()
}

fn skills(home: &Home, slug: &str) -> std::path::PathBuf {
    home.path(&[".claude", "skills", slug])
}

#[test]
fn writes_through_the_injected_backup_root_and_supports_undo() {
    let home = Home::new("apply-create-undo");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert_eq!(result.failed, vec![], "received {result:?}");
    let backup_id = result
        .backup_id
        .clone()
        .expect("a successful apply names its set");
    assert_eq!(result.backups[0].environment_id, "local");
    assert_eq!(result.applied[0].content_hash, hash);
    assert!(
        std::fs::read_to_string(skills(&home, "gh").join("SKILL.md"))
            .unwrap()
            .contains("body")
    );
    let manifest = home.manifest(&backup_id);
    assert_eq!(manifest["operation"], "propagation");
    assert!(
        manifest.get("environmentId").is_none(),
        "an envelope without environmentId stamps none"
    );
    let undone = undo(&home, &backup_id);
    assert_eq!(undone.removed.len(), 1);
    assert!(!skills(&home, "gh").exists());
}

#[test]
fn refuses_a_write_whose_destination_is_not_the_one_the_preview_showed() {
    let home = Home::new("apply-guard-root");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let mut operation = skill_op(
        &home,
        "claude-skills",
        &[".claude", "skills"],
        &source,
        &hash,
    );
    operation.destination_root = "/somebody/else/.claude/skills".into();
    let result = run(&home, &[operation]);
    assert_eq!(
        result.failed[0].reason, "guard-rejected",
        "received {result:?}"
    );
    assert!(result.applied.is_empty());
    assert!(!skills(&home, "gh").exists());
    assert!(
        !home.backups.exists(),
        "a refused apply leaves no backup set"
    );
}

/// The interruption lands at the boundary after the first destination was
/// written.
#[test]
fn an_interruption_between_operations_stops_and_rolls_back() {
    for interrupt in [Interrupt::Cancelled, Interrupt::ConsentWithdrawn] {
        let home = Home::new("apply-interrupt");
        std::fs::create_dir_all(home.path(&[".agents", "skills"])).unwrap();
        let source = home.skill(&home.scratch.join("source"), "body");
        let hash = home.hash(&source, ResourceKind::Directory);
        let checks = AtomicUsize::new(0);
        let interrupted = || (checks.fetch_add(1, Ordering::SeqCst) >= 1).then_some(interrupt);
        let result = run_with(
            &home,
            &[
                skill_op(
                    &home,
                    "claude-skills",
                    &[".claude", "skills"],
                    &source,
                    &hash,
                ),
                skill_op(
                    &home,
                    "agents-skills",
                    &[".agents", "skills"],
                    &source,
                    &hash,
                ),
            ],
            &interrupted,
        );
        assert_eq!(result.failed.len(), 1, "received {result:?}");
        assert_eq!(result.failed[0].location_id, "agents-skills");
        assert_eq!(result.failed[0].message, interrupt.message());
        assert!(result.applied.is_empty() && !result.partial);
        assert!(
            !skills(&home, "gh").exists(),
            "the first write is compensated"
        );
        assert!(!home.path(&[".agents", "skills", "gh"]).exists());
        assert!(
            !home
                .backups
                .join("2025-09-23T10-55-44.087Z-0000000000000000")
                .exists()
        );
    }
}

#[test]
fn refuses_a_write_whose_on_disk_hash_is_not_the_one_the_preview_described() {
    let home = Home::new("apply-verify-mismatch");
    let source = home.skill(&home.scratch.join("source"), "body");
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "not-the-hash",
        )],
    );
    assert_eq!(
        result.failed[0].reason, "verification-failed",
        "received {result:?}"
    );
    assert!(result.failed[0].message.contains("not not-the-hash"));
    assert!(result.applied.is_empty());
    assert!(!skills(&home, "gh").exists());
}

#[cfg(unix)]
#[test]
fn a_newline_filename_fails_verification_with_unsafe_name() {
    let home = Home::new("apply-verify-newline");
    let source = home.skill(&home.scratch.join("source"), "body");
    std::fs::write(source.join("a\nb.md"), "leaf").unwrap();
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "unused",
        )],
    );
    assert_eq!(result.failed[0].reason, "verification-failed");
    assert!(
        result.failed[0].message.contains("unsafe-name"),
        "received {result:?}"
    );
    assert!(!skills(&home, "gh").exists());
}

#[test]
fn keeps_the_backup_set_when_an_overwrite_cannot_be_rolled_back() {
    let home = Home::new("apply-uncompensated-overwrite");
    let destination = home.skill(&skills(&home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    home.fs.fail(FsOp::Copy(CopyPurpose::Restore), "", 0);
    let mut operation = skill_op(
        &home,
        "claude-skills",
        &[".claude", "skills"],
        &source,
        "not-the-hash",
    );
    operation.operation = "overwrite".into();
    let result = run(&home, &[operation]);
    assert!(
        result.partial,
        "expected a partial apply | received {result:?}"
    );
    let backup_id = result.backup_id.clone().unwrap();
    assert_eq!(result.failed[0].reason, "verification-failed");
    assert!(result.applied.is_empty());
    assert!(
        std::fs::read_to_string(destination.join("SKILL.md"))
            .unwrap()
            .contains("new")
    );
    assert!(
        std::fs::read_to_string(
            home.set(&backup_id)
                .join("claude-skills")
                .join("gh")
                .join("SKILL.md")
        )
        .unwrap()
        .contains("old")
    );
    assert_eq!(
        home.manifest(&backup_id)["entries"][0]["writtenContentHash"],
        home.hash(&destination, ResourceKind::Directory),
        "the manifest records what is actually on disk"
    );
    let mut fixed = Home::new("apply-uncompensated-overwrite-undo");
    fixed.store.root = home.store.root.clone();
    fixed.env = home.env.clone();
    let undone = undo(&fixed, &backup_id);
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert!(
        std::fs::read_to_string(destination.join("SKILL.md"))
            .unwrap()
            .contains("old")
    );
}

#[test]
fn records_the_destination_hash_when_verification_saw_none() {
    let home = Home::new("apply-verify-io");
    let destination = skills(&home, "gh");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    home.hasher.answer_once(
        "skills",
        Err(HashError::Io("EIO: could not read destination".into())),
    );
    home.fs.fail(
        FsOp::Remove,
        &format!("{}{}", std::path::MAIN_SEPARATOR, "gh"),
        0,
    );
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.partial, "received {result:?}");
    assert_eq!(result.failed[0].reason, "write-failed");
    assert!(destination.exists());
    let backup_id = result.backup_id.clone().unwrap();
    assert_eq!(
        home.manifest(&backup_id)["entries"][0]["writtenContentHash"],
        home.hash(&destination, ResourceKind::Directory)
    );
    let mut fixed = Home::new("apply-verify-io-undo");
    fixed.store.root = home.store.root.clone();
    fixed.env = home.env.clone();
    let undone = undo(&fixed, &backup_id);
    assert!(undone.skipped.is_empty(), "received {undone:?}");
    assert_eq!(undone.removed.len(), 1);
    assert!(!destination.exists());
}

#[test]
fn keeps_a_created_destination_when_rollback_cannot_remove_it() {
    let home = Home::new("apply-uncompensated-create");
    let destination = skills(&home, "gh");
    let source = home.skill(&home.scratch.join("source"), "body");
    home.fs.fail(
        FsOp::Remove,
        &format!("{}{}", std::path::MAIN_SEPARATOR, "gh"),
        0,
    );
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "not-the-hash",
        )],
    );
    assert!(result.partial, "received {result:?}");
    assert_eq!(result.failed[0].reason, "verification-failed");
    assert!(destination.exists());
    let backup_id = result.backup_id.clone().unwrap();
    assert!(home.set(&backup_id).join("manifest.json").exists());
}

#[test]
fn backs_up_prior_content_before_replacing_a_directory() {
    let home = Home::new("apply-backup-overwrite");
    let destination = home.skill(&skills(&home, "gh"), "old");
    std::fs::write(destination.join("stale.md"), "stale").unwrap();
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    let backup_id = result.backup_id.unwrap();
    let backup = home.set(&backup_id).join("claude-skills").join("gh");
    assert!(
        std::fs::read_to_string(backup.join("SKILL.md"))
            .unwrap()
            .contains("old")
    );
    assert!(backup.join("stale.md").exists());
    assert!(
        !destination.join("stale.md").exists(),
        "the swap replaces the whole tree"
    );
    let siblings: Vec<String> = std::fs::read_dir(home.path(&[".claude", "skills"]))
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        siblings,
        vec!["gh"],
        "no staging or previous sibling remains"
    );
}

#[test]
fn restores_the_original_directory_when_the_staged_swap_fails() {
    let home = Home::new("apply-swap-fails");
    let destination = home.skill(&skills(&home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    home.fs.fail_once(
        FsOp::Rename,
        &format!("skills{}gh", std::path::MAIN_SEPARATOR),
    );
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert_eq!(
        result.failed[0].reason, "write-failed",
        "received {result:?}"
    );
    assert!(!result.partial);
    assert!(
        std::fs::read_to_string(destination.join("SKILL.md"))
            .unwrap()
            .contains("old")
    );
    assert!(
        !home
            .backups
            .join("2025-09-23T10-55-44.087Z-0000000000000000")
            .exists()
    );
}

#[test]
fn refuses_a_read_only_location_before_touching_the_filesystem() {
    let home = Home::new("apply-read-only");
    let mut operation = skill_op(&home, "claude-settings", &[".claude"], &home.scratch, "h");
    operation.kind = ResourceKind::File;
    operation.slug = "settings".into();
    operation.directory = None;
    operation.contents = Some(Arc::new(b"{}".to_vec()));
    let result = run(&home, &[operation]);
    assert_eq!(
        result.failed[0].reason, "guard-rejected",
        "received {result:?}"
    );
    assert!(result.failed[0].message.contains("is read-only"));
    assert_eq!(
        home.fs.count(FsOp::Exists, ""),
        0,
        "nothing was inspected on disk"
    );
}

#[cfg(unix)]
#[test]
fn writes_through_a_symlinked_location_root_without_replacing_the_link() {
    let home = Home::new("apply-symlinked-root");
    let real = home.scratch.join("dotfiles-skills");
    std::fs::create_dir_all(&real).unwrap();
    std::fs::remove_dir_all(home.path(&[".claude", "skills"])).unwrap();
    std::os::unix::fs::symlink(&real, home.path(&[".claude", "skills"])).unwrap();
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    assert!(
        std::fs::symlink_metadata(home.path(&[".claude", "skills"]))
            .unwrap()
            .is_symlink()
    );
    assert!(real.join("gh").join("SKILL.md").exists());
}

#[cfg(unix)]
#[test]
fn applies_through_a_dangling_location_root_with_a_trailing_slash() {
    let home = Home::new("apply-dangling-directory-root");
    let location = home.path(&[".claude", "skills"]);
    let real = home.path(&[".claude", "missing-dotfiles"]);
    std::fs::remove_dir_all(&location).unwrap();
    let target = "missing-dotfiles/";
    std::os::unix::fs::symlink(target, &location).unwrap();
    assert!(!real.exists());
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);

    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );

    assert!(result.failed.is_empty(), "received {result:?}");
    assert_eq!(std::fs::read_link(&location).unwrap().as_os_str(), target);
    assert_eq!(
        std::fs::read(real.join("gh/SKILL.md")).unwrap(),
        std::fs::read(source.join("SKILL.md")).unwrap()
    );
}

#[cfg(unix)]
#[test]
fn applies_through_a_dangling_skill_link_with_a_trailing_slash() {
    let home = Home::new("apply-dangling-directory-entry");
    let entry = home.path(&[".claude", "skills", "gh"]);
    let real = home.path(&[".claude", "skills", "new-gh"]);
    let target = "new-gh/";
    std::os::unix::fs::symlink(target, &entry).unwrap();
    assert!(!real.exists());
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);

    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );

    assert!(result.failed.is_empty(), "received {result:?}");
    assert_eq!(std::fs::read_link(&entry).unwrap().as_os_str(), target);
    assert_eq!(
        std::fs::read(real.join("SKILL.md")).unwrap(),
        std::fs::read(source.join("SKILL.md")).unwrap()
    );
}

#[cfg(unix)]
#[test]
fn applies_and_undoes_at_the_physical_parent_of_a_symlinked_location() {
    use std::os::unix::fs::symlink;

    let home = Home::new("apply-ordered-symlink-root");
    let outside = home.scratch.join("outside");
    let physical_root = outside.join("real-skills");
    let decoy_root = home.path(&[".claude", "real-skills"]);
    std::fs::create_dir_all(outside.join("nested")).unwrap();
    std::fs::create_dir_all(&physical_root).unwrap();
    let decoy = home.skill(&decoy_root.join("existing"), "decoy skill");
    let location = home.path(&[".claude", "skills"]);
    std::fs::remove_dir_all(&location).unwrap();
    symlink(outside.join("nested"), home.path(&[".claude", "redirect"])).unwrap();
    symlink("redirect/../real-skills", &location).unwrap();
    let physical_root = std::fs::canonicalize(physical_root).unwrap();
    assert_eq!(std::fs::canonicalize(&location).unwrap(), physical_root);

    let source = home.skill(&home.scratch.join("source"), "new skill");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    let written = physical_root.join("gh");
    assert!(
        written.join("SKILL.md").is_file(),
        "expected the skill at {written:?}; decoy write present: {}",
        decoy_root.join("gh").exists()
    );
    assert_eq!(
        std::fs::read_to_string(written.join("SKILL.md")).unwrap(),
        std::fs::read_to_string(source.join("SKILL.md")).unwrap()
    );
    assert!(!decoy_root.join("gh").exists());

    let backup_id = result.backup_id.expect("a successful apply names its set");
    assert_eq!(
        home.manifest(&backup_id)["entries"][0]["resolvedPath"].as_str(),
        written.to_str()
    );
    let undone = undo(&home, &backup_id);
    assert_eq!(undone.removed.len(), 1, "received {undone:?}");
    assert!(!written.exists());
    assert!(!decoy_root.join("gh").exists());
    assert!(
        std::fs::read_to_string(decoy.join("SKILL.md"))
            .unwrap()
            .contains("decoy skill")
    );
    assert_eq!(
        std::fs::read_link(&location).unwrap(),
        std::path::Path::new("redirect/../real-skills")
    );
}

/// A skill that a copy replaced, and the undo set of that copy.
fn replaced_skill(home: &Home) -> (std::path::PathBuf, String) {
    let destination = home.skill(&skills(home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let operation = skill_op(
        home,
        "claude-skills",
        &[".claude", "skills"],
        &source,
        &hash,
    );
    let backup_id = run(home, &[operation]).backup_id.expect("an undo set");
    (destination, backup_id)
}

/// The skill's text, once nothing but the skill is in its folder.
fn only_skill_text(destination: &std::path::Path) -> String {
    let names: Vec<_> = std::fs::read_dir(destination.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(names, ["gh"], "expected nothing beside the skill");
    std::fs::read_to_string(destination.join("SKILL.md")).unwrap()
}

#[test]
fn an_undo_never_deletes_from_the_live_skill() {
    let home = Home::new("undo-live-skill");
    let (destination, backup_id) = replaced_skill(&home);
    let live = destination.to_string_lossy().into_owned();
    home.fs.before(FsOp::Remove, &live, |path| {
        std::fs::remove_file(path.join("SKILL.md")).unwrap();
    });
    home.fs.fail(FsOp::Remove, &live, 0);

    let undone = undo(&home, &backup_id);

    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    let text = only_skill_text(&destination);
    assert!(text.contains("old"), "received {text}");
}

/// Windows refuses to rename a folder while a program holds a file in it.
#[test]
fn an_undo_that_is_refused_can_be_repeated() {
    let home = Home::new("undo-refused-then-repeated");
    let (destination, backup_id) = replaced_skill(&home);

    home.fs.fail_once(FsOp::Rename, ".previous");
    let refused = undo(&home, &backup_id);
    assert!(refused.restored.is_empty(), "received {refused:?}");
    let text = only_skill_text(&destination);
    assert!(text.contains("new"), "received {text}");

    let undone = undo(&home, &backup_id);
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    let text = only_skill_text(&destination);
    assert!(text.contains("old"), "received {text}");
}

#[test]
fn a_copy_that_is_rolled_back_keeps_the_older_undo_set() {
    let mut home = Home::new("apply-failed-keeps-undo");
    home.store.retention_count = 1.0;
    let destination = home.skill(&skills(&home, "gh"), "first");
    let copy = |name: &str, body: &str, hash: Option<&str>| {
        let source = home.skill(&home.scratch.join(name), body);
        let real = home.hash(&source, ResourceKind::Directory);
        let operation = skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            hash.unwrap_or(&real),
        );
        run(&home, &[operation])
    };
    let older = copy("second", "second", None)
        .backup_id
        .expect("an undo set");

    let failed = copy("third", "third", Some("not-the-hash"));

    assert!(failed.applied.is_empty(), "received {failed:?}");
    assert!(
        home.set(&older).exists(),
        "expected the undo of the copy that worked to survive one that changed nothing"
    );
    assert_eq!(undo(&home, &older).restored.len(), 1);
    assert!(
        std::fs::read_to_string(destination.join("SKILL.md"))
            .unwrap()
            .contains("first")
    );
}

#[test]
fn prunes_backup_sets_beyond_the_configured_retention_count() {
    let mut home = Home::new("apply-prune");
    home.store.retention_count = 1.0;
    let old = home.backups.join("old");
    std::fs::create_dir_all(old.join("claude-skills")).unwrap();
    home.store
        .write_manifest(&crate::library::mutation::backup_store::BackupManifest {
            version: 3,
            backup_id: "old".into(),
            created_at_ms: 0.0,
            entries: Vec::new(),
            operation: None,
            environment_id: None,
            pinned: None,
            last_copy_resource_keys: None,
            shared_with: None,
        })
        .unwrap();
    home.fs.pin_mtime(&old, 0.0);
    home.skill(&skills(&home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    assert!(!old.exists(), "the older set is evicted");
    assert!(home.set(&result.backup_id.unwrap()).exists());
}

#[test]
fn refuses_a_backup_id_that_would_escape_the_backup_root() {
    let home = Home::new("apply-escaping-id");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = execute_apply(
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
        &ApplyContext {
            store: &home.store,
            hasher: home.hasher.as_ref(),
            env: &home.env,
            environment_id: Some("box"),
            backup_id: Some("../escape"),
            interrupted: &never,
        },
    );
    assert_eq!(
        result.failed[0].reason, "write-failed",
        "received {result:?}"
    );
    assert_eq!(result.failed[0].environment_id, "box");
    assert!(
        result.failed[0]
            .message
            .contains("Invalid library backup id")
    );
    assert!(!skills(&home, "gh").exists());
}

/// Correction to TypeScript: a manifest that cannot be recorded after
/// every write landed is rolled back *and reported*, not answered as an
/// empty success.
#[test]
fn a_manifest_failure_after_a_full_rollback_is_reported() {
    let home = Home::new("apply-manifest-fails");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    home.fs.fail(FsOp::WriteText, "manifest.json", 0);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(!result.partial && result.applied.is_empty());
    assert_eq!(
        result
            .failed
            .iter()
            .map(|row| row.reason)
            .collect::<Vec<_>>(),
        vec!["write-failed"],
        "expected one write-failed row for the unrecorded manifest | received {:?}",
        result.failed
    );
    assert!(result.failed[0].message.contains("rolled back"));
    assert!(!skills(&home, "gh").exists());
}

#[test]
fn a_transferred_tree_is_staged_from_the_frame_and_undone() {
    let home = Home::new("apply-transferred-tree");
    let source = home.skill(&home.scratch.join("source"), "body");
    std::fs::create_dir_all(source.join("refs")).unwrap();
    std::fs::write(source.join("refs").join("a.md"), "a").unwrap();
    let hash = home.hash(&source, ResourceKind::Directory);
    let file = |relative: &str, path: std::path::PathBuf| TransferredFile {
        relative_path: relative.into(),
        contents: Arc::new(std::fs::read(path).unwrap()),
        executable: false,
    };
    let mut operation = skill_op(
        &home,
        "claude-skills",
        &[".claude", "skills"],
        &source,
        &hash,
    );
    operation.directory = Some(DirectorySource::Files(vec![
        file("SKILL.md", source.join("SKILL.md")),
        file("refs/a.md", source.join("refs").join("a.md")),
    ]));
    let result = run(&home, &[operation.clone()]);
    assert!(result.failed.is_empty(), "received {result:?}");
    assert_eq!(
        std::fs::read_to_string(skills(&home, "gh").join("refs").join("a.md")).unwrap(),
        "a"
    );
    undo(&home, &result.backup_id.unwrap());
    assert!(!skills(&home, "gh").exists());

    operation.directory = Some(DirectorySource::Files(vec![TransferredFile {
        relative_path: "../../.ssh/authorized_keys".into(),
        contents: Arc::new(b"key".to_vec()),
        executable: false,
    }]));
    let refused = run(&home, &[operation]);
    assert_eq!(
        refused.failed[0].reason, "guard-rejected",
        "received {refused:?}"
    );
    assert!(
        refused.failed[0]
            .message
            .contains("not a contained relative path")
    );
    assert!(!home.scratch.join(".ssh").exists() && !home.home.join(".ssh").exists());
}

/// The bit crosses in both halves: `library.read-tree` reports it and
/// `library.apply` sets it.
#[cfg(unix)]
#[test]
fn a_transferred_script_stays_executable() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("apply-transferred-executable");
    let root = home.scratch.join("source");
    let source = home.skill(&root.join("gh"), "body");
    std::fs::write(source.join("run.sh"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(
        source.join("run.sh"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let read = crate::library::tree::read_library_tree(
        &crate::library::fs::NativeLibraryFs,
        &source.to_string_lossy(),
        &root.to_string_lossy(),
        crate::health::node_platform(),
        &tokio_util::sync::CancellationToken::new(),
    )
    .unwrap();
    let mut reported: Vec<_> = read
        .files
        .iter()
        .map(|file| (file.relative_path.as_str(), file.executable))
        .collect();
    reported.sort_unstable();
    assert_eq!(
        reported,
        [("SKILL.md", Some(false)), ("run.sh", Some(true))]
    );

    let hash = home.hash(&source, ResourceKind::Directory);
    let mut operation = skill_op(
        &home,
        "claude-skills",
        &[".claude", "skills"],
        &source,
        &hash,
    );
    operation.directory = Some(DirectorySource::Files(
        read.files
            .iter()
            .map(|file| TransferredFile {
                relative_path: file.relative_path.clone(),
                contents: Arc::new(std::fs::read(source.join(&file.relative_path)).unwrap()),
                executable: file.executable == Some(true),
            })
            .collect(),
    ));
    let result = run(&home, &[operation]);
    assert!(result.failed.is_empty(), "received {result:?}");
    for (name, expected) in [("SKILL.md", 0), ("run.sh", 0o100)] {
        let mode = std::fs::metadata(skills(&home, "gh").join(name))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(
            mode & 0o100,
            expected,
            "expected the owner's execute bit of {name} to be {expected:o} | received mode {mode:o}"
        );
    }
}

/// The umask of this process decides who may read a new file; the execute bit
/// follows it instead of widening it.
#[cfg(unix)]
#[test]
fn making_a_private_file_executable_keeps_it_private() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("apply-private-executable");
    for (before, after) in [(0o600, 0o700), (0o644, 0o755), (0o640, 0o750)] {
        let path = home.scratch.join(format!("{before:o}.sh"));
        std::fs::write(&path, "x").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(before)).unwrap();
        crate::library::mutation::disk::MutationFs::make_executable(
            &crate::library::mutation::disk::NativeMutationFs,
            &path,
        )
        .unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, after, "expected {before:o} to become {after:o}");
    }
}

#[test]
fn a_file_resource_is_backed_up_written_and_restored() {
    let home = Home::new("apply-file-resource");
    let path = home.path(&[".claude", "CLAUDE.md"]);
    std::fs::write(&path, "old").unwrap();
    let hash = crate::library::hash::hash_file_bytes(b"new");
    let operation = ApplyOperation {
        resource_key: "instruction:global".into(),
        location_id: "claude-instructions".into(),
        slug: "global".into(),
        operation: "overwrite".into(),
        kind: ResourceKind::File,
        expected_content_hash: hash,
        destination_root: path.to_string_lossy().into_owned(),
        directory: None,
        contents: Some(Arc::new(b"new".to_vec())),
        adaptation: Some(serde_json::json!({
            "strategy": "verbatim", "lossy": false, "requiresReview": false, "notes": [], "extra": 1
        })),
    };
    let result = run(&home, &[operation]);
    assert!(result.failed.is_empty(), "received {result:?}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
    assert_eq!(
        result.applied[0].adaptation,
        Some(
            serde_json::json!({ "strategy": "verbatim", "lossy": false, "requiresReview": false, "notes": [] })
        ),
        "only the schema's members are echoed"
    );
    let undone = undo(&home, &result.backup_id.unwrap());
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
}

/// A regular file swapped in at the destination after the first check but
/// before the staged tree is swapped in is refused by the second check;
/// the swapped-in file and nothing else survives.
#[test]
fn a_path_swapped_between_check_and_swap_is_refused() {
    let home = Home::new("apply-path-swap");
    let destination = skills(&home, "gh");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let swapped = destination.clone();
    home.fs
        .before(FsOp::Copy(CopyPurpose::Stage), "", move |_| {
            std::fs::write(&swapped, "somebody else's file").unwrap();
        });
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert_eq!(
        result.failed[0].reason, "guard-rejected",
        "received {result:?}"
    );
    assert!(
        result.failed[0]
            .message
            .contains("is not a regular directory")
    );
    assert_eq!(
        std::fs::read_to_string(&destination).unwrap(),
        "somebody else's file"
    );
    let siblings = std::fs::read_dir(home.path(&[".claude", "skills"]))
        .unwrap()
        .count();
    assert_eq!(siblings, 1, "the staged tree is cleaned up");
}

/// A destination file made read-only after resolution is refused by the
/// atomic writer's own writability check; the original bytes survive.
#[cfg(unix)]
#[test]
fn a_permission_change_before_the_commit_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("apply-permission-change");
    let path = home.path(&[".claude", "CLAUDE.md"]);
    std::fs::write(&path, "old").unwrap();
    let locked = path.clone();
    home.fs.before(FsOp::WriteFile, "CLAUDE.md", move |_| {
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o444)).unwrap();
    });
    let operation = ApplyOperation {
        resource_key: "instruction:global".into(),
        location_id: "claude-instructions".into(),
        slug: "global".into(),
        operation: "overwrite".into(),
        kind: ResourceKind::File,
        expected_content_hash: crate::library::hash::hash_file_bytes(b"new"),
        destination_root: path.to_string_lossy().into_owned(),
        directory: None,
        contents: Some(Arc::new(b"new".to_vec())),
        adaptation: None,
    };
    let result = run(&home, &[operation]);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(
        result.failed[0].reason, "write-failed",
        "received {result:?}"
    );
    assert!(result.failed[0].message.contains("not writable"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
}

/// A hash mismatch records the digest verification itself observed, not a
/// second read: the entry must describe the bytes that failed the check.
#[test]
fn a_mismatch_records_the_digest_verification_observed() {
    let home = Home::new("apply-observed-digest");
    let source = home.skill(&home.scratch.join("source"), "body");
    home.hasher
        .answer_once("skills", Ok("observed-by-verification".into()));
    home.fs.fail(
        FsOp::Remove,
        &format!("{}{}", std::path::MAIN_SEPARATOR, "gh"),
        0,
    );
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "expected",
        )],
    );
    assert!(result.partial, "received {result:?}");
    assert_eq!(
        home.manifest(result.backup_id.as_deref().unwrap())["entries"][0]["writtenContentHash"],
        "observed-by-verification",
        "expected the digest verification saw | received a re-read"
    );
}

/// Verification that saw no digest (a hash-invalid tree) re-reads the
/// destination once, so undo can still compare against what is there.
#[test]
fn an_invalid_hash_verification_re_reads_the_destination() {
    let home = Home::new("apply-invalid-rehash");
    let destination = skills(&home, "gh");
    let source = home.skill(&home.scratch.join("source"), "body");
    home.hasher
        .answer_once("skills", Err(HashError::Invalid("unsafe-name")));
    home.fs.fail(
        FsOp::Remove,
        &format!("{}{}", std::path::MAIN_SEPARATOR, "gh"),
        0,
    );
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "expected",
        )],
    );
    assert_eq!(
        result.failed[0].reason, "verification-failed",
        "received {result:?}"
    );
    assert_eq!(
        home.manifest(result.backup_id.as_deref().unwrap())["entries"][0]["writtenContentHash"],
        home.hash(&destination, ResourceKind::Directory),
        "expected the re-read digest | received the empty placeholder"
    );
}

/// A skill whose `AGENTS.md` is a link to its own `SKILL.md`.
fn linked_skill(home: &Home, at: &std::path::Path, body: &str) -> std::path::PathBuf {
    let skill = home.skill(at, body);
    link_file("SKILL.md", &skill.join("AGENTS.md"));
    skill
}

fn assert_link_text(skill: &std::path::Path, step: &str) {
    let text = std::fs::read_link(skill.join("AGENTS.md")).unwrap();
    assert_eq!(
        text.as_os_str(),
        "SKILL.md",
        "expected the link inside the skill to keep its own text after {step}"
    );
}

#[test]
fn a_relative_link_inside_a_skill_is_copied_as_it_is() {
    let home = Home::new("apply-inner-link");
    let source = linked_skill(&home, &home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(
        result.failed.is_empty(),
        "expected the skill with a link inside to copy | received {result:?}"
    );
    assert_link_text(&skills(&home, "gh"), "a copy");
}

#[test]
fn a_rolled_back_copy_leaves_the_links_of_the_old_skill_alone() {
    let home = Home::new("apply-inner-link-rollback");
    let destination = linked_skill(&home, &skills(&home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            "not-the-hash",
        )],
    );
    assert_eq!(
        (result.failed[0].reason, result.partial),
        ("verification-failed", false),
        "received {result:?}"
    );
    assert_link_text(&destination, "a rollback");
}

/// The path a link had in the source can lead outside the skill in the copy.
#[test]
fn a_link_that_leaves_the_copied_skill_fails_the_copy() {
    let home = Home::new("apply-escaping-link");
    let source = home.skill(&home.scratch.join("source"), "body");
    let hash = home.hash(&source, ResourceKind::Directory);
    for beside in [
        home.scratch.join("shared.md"),
        home.path(&[".claude", "skills", "shared.md"]),
    ] {
        std::fs::write(beside, "outside").unwrap();
    }
    link_file("../shared.md", &source.join("AGENTS.md"));
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert_eq!(
        result.failed.first().map(|failure| failure.reason),
        Some("verification-failed"),
        "expected a link out of the skill to be refused | received {result:?}"
    );
    assert!(!skills(&home, "gh").exists());
}

/// The source folder itself can be a link. Its text only reads right where
/// that link is, so the copy leads to the same folder by its full path.
#[test]
fn copying_a_skill_that_is_itself_a_link_still_leads_to_its_content() {
    let home = Home::new("apply-linked-source");
    let real = home.skill(&home.path(&["dotfiles", "gh"]), "body");
    let source = home.path(&["linked"]);
    super::super::fakes::link_directory("dotfiles/gh", &source);
    let hash = home.hash(&real, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(
        result.failed.is_empty(),
        "expected a linked source to copy | received {result:?}"
    );
    assert_eq!(
        home.hash(&skills(&home, "gh"), ResourceKind::Directory),
        hash
    );
}

/// The store keeps one set, and `stuck` is an older one that cannot be deleted.
#[test]
fn a_backup_that_cannot_be_deleted_does_not_stop_a_copy() {
    let mut home = Home::new("apply-stuck-backup");
    home.store.retention_count = 1.0;
    let stuck = home.backups.join("stuck");
    home.skill(&stuck.join("claude-skills").join("gh"), "older");
    home.store
        .write_manifest(&crate::library::mutation::backup_store::BackupManifest {
            version: 3,
            backup_id: "stuck".into(),
            created_at_ms: 0.0,
            entries: Vec::new(),
            operation: None,
            environment_id: None,
            pinned: None,
            last_copy_resource_keys: None,
            shared_with: None,
        })
        .unwrap();
    home.fs.pin_mtime(&stuck, 0.0);
    home.fs.fail(FsOp::Remove, "stuck", 0);
    let destination = home.skill(&skills(&home, "gh"), "old");
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert_eq!(
        (result.applied.len(), result.failed.len()),
        (1, 0),
        "expected the copy to succeed beside a stuck backup | received {result:?}"
    );
    assert!(home.fs.count(FsOp::Remove, "stuck") > 0);
    assert_eq!(home.hash(&destination, ResourceKind::Directory), hash);
}

/// A skill with a read-only folder can be replaced, which moves it aside and
/// deletes it, and so can the backup of it.
#[cfg(unix)]
#[test]
fn replacing_a_skill_with_a_read_only_folder_leaves_nothing_beside_it() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("apply-read-only-folder");
    let destination = home.skill(&skills(&home, "gh"), "old");
    let refs = destination.join("refs");
    std::fs::create_dir(&refs).unwrap();
    std::fs::write(refs.join("a.md"), "a").unwrap();
    std::fs::set_permissions(&refs, std::fs::Permissions::from_mode(0o555)).unwrap();
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let result = run(
        &home,
        &[skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        )],
    );
    assert!(result.failed.is_empty(), "received {result:?}");
    let names: Vec<_> = std::fs::read_dir(destination.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    let purged = home.store.purge_set(&result.backup_id.unwrap());
    // The scratch folder has to be deletable whatever the outcome.
    for entry in std::fs::read_dir(destination.parent().unwrap()).unwrap() {
        let refs = entry.unwrap().path().join("refs");
        if refs.exists() {
            std::fs::set_permissions(refs, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    assert_eq!(names, ["gh"], "expected only the new skill");
    assert_eq!(purged, Ok(true), "expected its backup to be deletable");
}

/// Another program recreates the skill folder between the two renames of a
/// swap, so neither the new copy nor the old one can take its place.
#[test]
fn a_swap_that_cannot_be_undone_keeps_the_backup_and_names_the_old_folder() {
    let home = Home::new("apply-swap-stranded");
    let destination = home.skill(&skills(&home, "gh"), "mine");
    let first = home.path(&[".claude", "skills", "first"]);
    let source = home.skill(&home.scratch.join("source"), "new");
    let hash = home.hash(&source, ResourceKind::Directory);
    let moves = AtomicUsize::new(0);
    let taken = destination.clone();
    home.fs.before(
        FsOp::Rename,
        &format!("skills{}gh", std::path::MAIN_SEPARATOR),
        move |_| {
            if moves.fetch_add(1, Ordering::SeqCst) == 0 {
                std::fs::create_dir(&taken).unwrap();
                std::fs::write(taken.join("SKILL.md"), "from another program").unwrap();
            }
        },
    );
    let operation = |slug: &str| {
        let mut operation = skill_op(
            &home,
            "claude-skills",
            &[".claude", "skills"],
            &source,
            &hash,
        );
        operation.slug = slug.into();
        operation
    };
    let result = run(&home, &[operation("first"), operation("gh")]);

    let previous = std::fs::read_dir(destination.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().ends_with(".previous"))
        .expect("expected the old skill to be in a .previous folder");
    assert!(
        result.partial && result.applied.is_empty(),
        "expected a partial result without copies | received {result:?}"
    );
    assert!(
        result.failed[0]
            .message
            .contains(previous.to_str().unwrap()),
        "expected the message to name {previous:?} | received {:?}",
        result.failed[0].message
    );
    assert!(!first.exists(), "the copy that did land is rolled back");
    let theirs = || std::fs::read_to_string(destination.join("SKILL.md")).unwrap();
    assert_eq!(theirs(), "from another program");

    let backup_id = result.backup_id.expect("expected the backup to be kept");
    assert_eq!(
        home.manifest(&backup_id)["entries"]
            .as_array()
            .map(Vec::len),
        Some(1),
        "only the stranded skill is left to restore"
    );
    let spared = undo(&home, &backup_id);
    assert_eq!(
        spared.skipped.first().map(|skipped| skipped.reason),
        Some("changed-since-apply"),
        "received {spared:?}"
    );
    assert_eq!(theirs(), "from another program");
    std::fs::remove_dir_all(&destination).unwrap();
    let restored = undo(&home, &backup_id);
    assert_eq!(restored.restored.len(), 1, "received {restored:?}");
    assert!(theirs().contains("mine"));
}
