//! Ports of `apps/api/tests/unit/modules/library/tree-removal.test.ts` and
//! the engine-level cases of `removal-apply.test.ts` (backup, staging,
//! pinning, atomicity, compensation failure, withheld handles), with
//! isolated fault fixtures for each failure.

use std::sync::atomic::{AtomicUsize, Ordering};

use tokio_util::sync::CancellationToken;

use super::*;
use crate::library::cache::LibraryCache;
use crate::library::fs::NativeLibraryFs;
use crate::library::mutation::disk::NativeMutationFs;
use crate::library::mutation::fakes::{FsOp, Home};
use crate::library::mutation::undo::execute_undo;
use crate::library::reader::{ScanContext, read_location_instances};
use crate::probing::locations::location_by_id;

fn never() -> Option<Interrupt> {
    None
}

fn skill_removal(
    home: &Home,
    location_id: &str,
    root: &[&str],
    last_copy: bool,
) -> RemovalOperation {
    let mut path: Vec<&str> = root.to_vec();
    path.push("gh");
    let destination = home.path(&path);
    RemovalOperation {
        resource_key: "skill:gh".into(),
        location_id: location_id.into(),
        slug: "gh".into(),
        kind: ResourceKind::Directory,
        expected_path: destination.to_string_lossy().into_owned(),
        expected_content_hash: home.hash(&destination, ResourceKind::Directory),
        last_copy,
    }
}

fn run(home: &Home, operations: &[RemovalOperation], last_copy: &[String]) -> RemovalResult {
    run_with(home, operations, last_copy, &never)
}

fn run_with(
    home: &Home,
    operations: &[RemovalOperation],
    last_copy: &[String],
    interrupted: &dyn Fn() -> Option<Interrupt>,
) -> RemovalResult {
    execute_removal(
        operations,
        &RemovalContext {
            store: &home.store,
            hasher: home.hasher.as_ref(),
            env: &home.env,
            environment_id: None,
            backup_id: None,
            last_copy_resource_keys: last_copy,
            interrupted,
        },
    )
}

fn tree(path: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().filter_map(Result::ok) {
            let entry_path = entry.path();
            if entry_path.is_dir() {
                pending.push(entry_path);
            } else {
                let relative = entry_path
                    .strip_prefix(path)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                files.push((relative, std::fs::read(&entry_path).unwrap()));
            }
        }
    }
    files.sort();
    files
}

#[test]
fn staging_moves_the_whole_tree_aside_and_rollback_puts_it_back() {
    let home = Home::new("removal-stage");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let before = tree(&destination);
    let platform = crate::health::node_platform();
    let staged = stage_removal(
        &NativeMutationFs,
        platform,
        &destination.to_string_lossy(),
        "s1",
    )
    .unwrap_or_else(|error| panic!("expected staging to succeed | received {error:?}"));
    assert!(!destination.exists(), "nothing is left at the destination");
    assert!(
        staged.stage_path.ends_with(".gh.s1.removing"),
        "received {}",
        staged.stage_path
    );
    staged.rollback(&NativeMutationFs).unwrap();
    assert_eq!(tree(&destination), before, "rollback is byte-for-byte");

    let staged = stage_removal(
        &NativeMutationFs,
        platform,
        &destination.to_string_lossy(),
        "s2",
    )
    .unwrap_or_else(|error| panic!("expected staging to succeed | received {error:?}"));
    staged.commit(&NativeMutationFs).unwrap();
    assert!(
        !std::path::Path::new(&staged.stage_path).exists(),
        "commit deletes the staged tree"
    );
}

#[test]
fn staging_refuses_a_temp_path_that_is_already_occupied() {
    let home = Home::new("removal-stage-occupied");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    std::fs::create_dir_all(home.path(&[".claude", "skills", ".gh.s1.removing"])).unwrap();
    let refused = stage_removal(
        &NativeMutationFs,
        crate::health::node_platform(),
        &destination.to_string_lossy(),
        "s1",
    )
    .unwrap_err();
    assert!(
        matches!(&refused, StageError::Verification(message) if message.contains("refusing to overwrite it")),
        "received {refused:?}"
    );
    assert!(destination.exists());
}

#[test]
fn removes_a_skill_tree_backs_it_up_and_hands_back_the_undo_handle() {
    let home = Home::new("removal-basic");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let before = tree(&destination);
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, std::slice::from_ref(&operation), &[]);
    assert!(result.failed.is_empty(), "received {result:?}");
    let backup_id = result.backup_id.clone().unwrap();
    assert_eq!(result.backups[0].backup_id, backup_id);
    assert_eq!(
        result.removed[0].content_hash,
        operation.expected_content_hash
    );
    assert!(!destination.exists());
    let leftovers: Vec<_> = std::fs::read_dir(home.path(&[".claude", "skills"]))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    assert!(
        leftovers.is_empty(),
        "no staged temp tree remains once committed"
    );
    let manifest = home.manifest(&backup_id);
    assert_eq!(manifest["operation"], "removal");
    assert_eq!(manifest["entries"][0]["resourceKey"], "skill:gh");
    assert!(
        manifest.get("pinned").is_none(),
        "an ordinary removal is not pinned"
    );

    let undone = execute_undo(
        &backup_id,
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
    .unwrap();
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert_eq!(tree(&destination), before, "the undo is byte-identical");
}

/// The operation names what the scan lists, so a slug the scan cuts short is
/// one the removal cannot find, or finds on the folder beside it.
#[test]
fn removes_the_dotted_folder_the_scan_listed_and_keeps_the_skill_beside_it() {
    let home = Home::new("removal-dotted");
    let kept = home.skill(&home.path(&[".claude", "skills", "gh"]), "current");
    let dotted = home.skill(&home.path(&[".claude", "skills", "gh.bak"]), "old");
    let cache = LibraryCache::default();
    let cancel = CancellationToken::new();
    let scanned = read_location_instances(
        location_by_id("claude-skills").expect("the location is registered"),
        &home.text(&[".claude", "skills"]),
        &ScanContext {
            cache: &cache,
            force: false,
            fs: &NativeLibraryFs,
            platform: crate::health::node_platform(),
            cancel: &cancel,
            warn: &|_| {},
        },
    )
    .expect("the scan completes");
    let listed = scanned
        .entries
        .iter()
        .find(|entry| std::path::Path::new(&entry.instance.path) == dotted)
        .expect("the dotted folder is listed");
    let operation = RemovalOperation {
        resource_key: format!("skill:{}", listed.resource.slug),
        location_id: "claude-skills".into(),
        slug: listed.resource.slug.clone(),
        kind: ResourceKind::Directory,
        expected_path: listed.instance.path.clone(),
        expected_content_hash: home.hash(&dotted, ResourceKind::Directory),
        last_copy: true,
    };

    let result = run(&home, std::slice::from_ref(&operation), &[]);

    assert!(result.failed.is_empty(), "received {result:?}");
    assert!(!dotted.exists(), "the listed folder is removed");
    assert!(kept.exists(), "the skill beside it stays");
}

#[test]
fn pins_the_set_when_it_holds_the_last_copy() {
    let home = Home::new("removal-pinned");
    home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], true);
    let result = run(&home, &[operation], &["skill:gh".into()]);
    assert!(result.removed[0].last_copy);
    let manifest = home.manifest(&result.backup_id.unwrap());
    assert_eq!(manifest["pinned"], true);
    assert_eq!(
        manifest["lastCopyResourceKeys"],
        serde_json::json!(["skill:gh"])
    );
}

#[test]
fn leaves_every_tree_byte_identical_when_a_later_removal_fails() {
    let home = Home::new("removal-atomic");
    let first = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    let second = home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let (before_first, before_second) = (tree(&first), tree(&second));
    let operations = vec![
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
        skill_removal(&home, "agents-skills", &[".agents", "skills"], false),
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
    ];
    home.fs.fail(FsOp::Rename, ".agents", 0);
    let result = run(&home, &operations, &[]);
    assert!(
        !result.partial && result.removed.is_empty(),
        "received {result:?}"
    );
    assert_eq!(result.failed[0].location_id, "agents-skills");
    assert_eq!(result.failed[0].reason, "remove-failed");
    assert_eq!(
        result
            .kept
            .iter()
            .map(|kept| kept.reason)
            .collect::<Vec<_>>(),
        vec!["rolled-back", "not-attempted"],
        "every reviewed location is accounted for"
    );
    assert_eq!(tree(&first), before_first);
    assert_eq!(tree(&second), before_second);
    assert!(result.backups.is_empty());
}

#[test]
fn reports_only_the_copies_whose_compensation_failed_as_removed() {
    let home = Home::new("removal-uncompensated");
    let first = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let operations = vec![
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
        skill_removal(&home, "agents-skills", &[".agents", "skills"], false),
    ];
    // The second staging rename fails; renaming the first tree home fails too.
    home.fs.fail(FsOp::Rename, ".agents", 0);
    home.fs.fail(
        FsOp::Rename,
        &format!("claude{0}skills{0}gh", std::path::MAIN_SEPARATOR),
        0,
    );
    let result = run(&home, &operations, &[]);
    assert!(result.partial, "received {result:?}");
    assert_eq!(result.removed.len(), 1);
    assert_eq!(result.removed[0].location_id, "claude-skills");
    assert!(!first.exists());
    let backup_id = result
        .backup_id
        .clone()
        .expect("the set holding the only copy is named");
    assert!(home.set(&backup_id).join("manifest.json").exists());
}

#[test]
fn withholds_a_handle_undo_could_not_resolve() {
    let home = Home::new("removal-manifest-fails");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    home.fs.fail(FsOp::WriteText, "manifest.json", 0);
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert!(
        result.backups.is_empty() && result.backup_id.is_none(),
        "received {result:?}"
    );
    assert_eq!(result.failed[0].reason, "remove-failed");
    assert!(
        result.failed[0]
            .message
            .contains("cannot be undone automatically")
    );
    assert_eq!(result.kept[0].reason, "rolled-back");
    assert!(destination.exists(), "the staged tree was renamed home");
}

#[test]
fn fails_and_rolls_back_when_a_destination_survives_its_own_removal() {
    let home = Home::new("removal-survives");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    // The only existence probe of the destination itself is the
    // post-rename verification: recreate it just before that probe.
    home.fs.before(FsOp::Exists, ".claude", |path| {
        if path.ends_with(std::path::Path::new("skills").join("gh")) {
            std::fs::create_dir_all(path).unwrap();
        }
    });
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed[0].reason, "verification-failed",
        "received {result:?}"
    );
    assert!(
        result.failed[0]
            .message
            .contains("still exists after being removed")
    );
    assert!(result.removed.is_empty());
    assert!(
        destination.exists(),
        "the destination is never reported removed"
    );
}

#[test]
fn refuses_to_remove_a_copy_whose_bytes_changed_since_the_preview() {
    let home = Home::new("removal-changed");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    std::fs::write(destination.join("SKILL.md"), "edited").unwrap();
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed[0].reason, "guard-rejected",
        "received {result:?}"
    );
    assert!(result.failed[0].message.contains("the preview described"));
    assert_eq!(
        std::fs::read_to_string(destination.join("SKILL.md")).unwrap(),
        "edited"
    );
}

#[test]
fn refuses_a_path_the_preview_did_not_name() {
    let home = Home::new("removal-path-guard");
    home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    let mut operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    operation.expected_path = "/somebody/else/.claude/skills/gh".into();
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed[0].reason, "guard-rejected",
        "received {result:?}"
    );
    assert!(result.failed[0].message.contains("not the previewed"));
}

#[test]
fn a_backup_failure_is_reported_as_backup_failed() {
    let home = Home::new("removal-backup-fails");
    let destination = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    home.fs.fail(
        FsOp::Copy(crate::library::mutation::disk::CopyPurpose::Backup),
        "",
        0,
    );
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed[0].reason, "backup-failed",
        "received {result:?}"
    );
    assert!(destination.exists());
}

#[test]
fn an_interruption_between_removals_restores_the_staged_trees() {
    let home = Home::new("removal-interrupt");
    let first = home.skill(&home.path(&[".claude", "skills", "gh"]), "one");
    home.skill(&home.path(&[".agents", "skills", "gh"]), "two");
    let operations = vec![
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
        skill_removal(&home, "agents-skills", &[".agents", "skills"], false),
    ];
    let checks = AtomicUsize::new(0);
    let interrupted =
        || (checks.fetch_add(1, Ordering::SeqCst) >= 1).then_some(Interrupt::Cancelled);
    let result = run_with(&home, &operations, &[], &interrupted);
    assert_eq!(
        result.failed[0].message,
        Interrupt::Cancelled.message(),
        "received {result:?}"
    );
    assert_eq!(result.kept[0].reason, "rolled-back");
    assert!(first.exists());
    assert!(
        !home
            .backups
            .join("2025-09-23T10-55-44.087Z-0000000000000000")
            .exists()
    );
}

#[cfg(unix)]
fn link(target: &str, at: &std::path::Path) {
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(target, at).unwrap();
}

#[cfg(unix)]
fn instructions_removal(home: &Home, location_id: &str, path: &[&str]) -> RemovalOperation {
    let path = home.path(path);
    RemovalOperation {
        resource_key: "instruction:global".into(),
        location_id: location_id.into(),
        slug: "global".into(),
        kind: ResourceKind::File,
        expected_path: path.to_string_lossy().into_owned(),
        expected_content_hash: home.hash(&path, ResourceKind::File),
        last_copy: false,
    }
}

/// `~/.codex/AGENTS.md -> ../.claude/CLAUDE.md`, the layout people make by hand.
#[cfg(unix)]
fn linked_instructions(home: &Home) -> (std::path::PathBuf, std::path::PathBuf) {
    let claude = home.path(&[".claude", "CLAUDE.md"]);
    let codex = home.path(&[".codex", "AGENTS.md"]);
    std::fs::write(&claude, "the only copy").unwrap();
    link("../.claude/CLAUDE.md", &codex);
    (claude, codex)
}

#[cfg(unix)]
fn undo(home: &Home, result: &RemovalResult) -> super::super::undo::UndoResult {
    execute_undo(
        result
            .backup_id
            .as_deref()
            .unwrap_or_else(|| panic!("expected a backup set | received {result:?}")),
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
    .unwrap_or_else(|error| panic!("expected the undo to succeed | received {error:?}"))
}

#[cfg(unix)]
#[test]
fn removing_a_location_that_is_a_link_takes_the_link_and_leaves_its_target() {
    let home = Home::new("removal-link");
    let (claude, codex) = linked_instructions(&home);
    let operation = instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]);
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    assert!(
        std::fs::symlink_metadata(&codex).is_err(),
        "the link is gone"
    );
    assert_eq!(
        std::fs::read_to_string(&claude).ok().as_deref(),
        Some("the only copy"),
        "expected the file claude-instructions reads to survive"
    );

    let undone = undo(&home, &result);
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert_eq!(
        std::fs::read_link(&codex).unwrap().to_string_lossy(),
        "../.claude/CLAUDE.md",
        "undo puts the link back, not a copy"
    );
}

#[cfg(unix)]
#[test]
fn refuses_to_remove_a_file_another_location_links_to() {
    let home = Home::new("removal-link-target");
    let (claude, codex) = linked_instructions(&home);
    let operation = instructions_removal(&home, "claude-instructions", &[".claude", "CLAUDE.md"]);
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed.first().map(|failure| failure.reason),
        Some("guard-rejected"),
        "received {result:?}"
    );
    assert!(
        result.failed[0].message.contains("codex-instructions"),
        "the refusal names the other location | received {:?}",
        result.failed[0].message
    );
    assert!(claude.exists() && codex.exists());
}

#[cfg(unix)]
#[test]
fn removes_a_file_and_the_link_to_it_together_whatever_the_order() {
    for reversed in [false, true] {
        let home = Home::new("removal-link-both");
        let (claude, codex) = linked_instructions(&home);
        let mut operations = vec![
            instructions_removal(&home, "claude-instructions", &[".claude", "CLAUDE.md"]),
            instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]),
        ];
        if reversed {
            operations.reverse();
        }
        let result = run(&home, &operations, &["instruction:global".into()]);
        assert_eq!(result.removed.len(), 2, "received {result:?}");
        for gone in [&claude, &codex] {
            assert!(
                std::fs::symlink_metadata(gone).is_err(),
                "expected {} to be gone, with no dangling link",
                gone.display()
            );
        }
        let undone = undo(&home, &result);
        assert_eq!(undone.restored.len(), 2, "received {undone:?}");
        assert!(
            std::fs::symlink_metadata(&codex).unwrap().is_symlink(),
            "expected the link back"
        );
        assert_eq!(std::fs::read_to_string(&codex).unwrap(), "the only copy");
    }
}

/// Nothing but the link was taken, so nothing but the link comes back.
#[cfg(unix)]
#[test]
fn a_removed_link_is_backed_up_as_a_link_whatever_its_target_does() {
    let home = Home::new("removal-link-only");
    let (claude, codex) = linked_instructions(&home);
    let operation = instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]);
    std::fs::write(&claude, "edited after the preview").unwrap();
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    let undone = undo(&home, &result);
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert!(std::fs::symlink_metadata(&codex).unwrap().is_symlink());
}

#[cfg(unix)]
fn assert_link_not_restored(undone: &super::super::undo::UndoResult, codex: &std::path::Path) {
    let skipped: Vec<_> = undone.skipped.iter().map(|row| row.reason).collect();
    assert_eq!(
        skipped,
        ["link-not-restored"],
        "expected undo to say that the link is not back | received {undone:?}"
    );
    assert!(std::fs::symlink_metadata(codex).is_err());
}

#[cfg(unix)]
#[test]
fn a_link_is_not_restored_to_lead_nowhere() {
    let home = Home::new("removal-link-nowhere");
    let (claude, codex) = linked_instructions(&home);
    let operation = instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]);
    let result = run(&home, &[operation], &[]);
    std::fs::remove_file(&claude).unwrap();
    assert_link_not_restored(&undo(&home, &result), &codex);

    std::fs::write(&claude, "back").unwrap();
    assert_eq!(undo(&home, &result).restored.len(), 1);
    assert_eq!(std::fs::read_to_string(&codex).unwrap(), "back");
}

/// What Windows does to a user who may not create symlinks.
#[cfg(unix)]
#[test]
fn a_link_the_system_refuses_does_not_stop_the_rest_of_the_undo() {
    let home = Home::new("removal-link-refused");
    let (claude, codex) = linked_instructions(&home);
    let operations = [
        instructions_removal(&home, "claude-instructions", &[".claude", "CLAUDE.md"]),
        instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]),
    ];
    let result = run(&home, &operations, &[]);
    home.fs.fail(FsOp::Link, "AGENTS.md", 0);
    assert_link_not_restored(&undo(&home, &result), &codex);
    assert_eq!(std::fs::read_to_string(&claude).unwrap(), "the only copy");
}

/// Each link needs the one after it, whatever order they went in.
#[cfg(unix)]
#[test]
fn a_chain_of_links_comes_back_whole() {
    let home = Home::new("removal-link-chain");
    let (_, codex) = linked_instructions(&home);
    let mango = home.path(&[".mango", "AGENTS.md"]);
    link("../.codex/AGENTS.md", &mango);
    let mut operations = [
        instructions_removal(&home, "claude-instructions", &[".claude", "CLAUDE.md"]),
        instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]),
        instructions_removal(&home, "mango-instructions", &[".mango", "AGENTS.md"]),
    ];
    for _ in 0..2 {
        operations.reverse();
        let result = run(&home, &operations, &[]);
        assert_eq!(result.removed.len(), 3, "received {result:?}");
        let undone = undo(&home, &result);
        assert_eq!(undone.restored.len(), 3, "received {undone:?}");
        for link in [&codex, &mango] {
            assert_eq!(std::fs::read_to_string(link).unwrap(), "the only copy");
        }
    }
}

/// `~/.claude/skills/gh -> ../../.agents/skills/gh`, what skill installers make.
#[cfg(unix)]
#[test]
fn a_skill_linked_from_another_location_goes_alone_or_with_its_target() {
    let home = Home::new("removal-per-skill-link");
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    let linked = home.path(&[".claude", "skills", "gh"]);
    link("../../.agents/skills/gh", &linked);
    let before = tree(&skill);
    // The scan reads no content through this link, so there is no hash to send.
    let claude = RemovalOperation {
        expected_content_hash: String::new(),
        ..skill_removal(&home, "claude-skills", &[".claude", "skills"], false)
    };
    let agents = skill_removal(&home, "agents-skills", &[".agents", "skills"], false);

    let refused = run(&home, std::slice::from_ref(&agents), &[]);
    assert!(
        refused
            .failed
            .first()
            .is_some_and(|failure| failure.reason == "guard-rejected"
                && failure.message.contains("claude-skills")),
        "received {refused:?}"
    );

    let alone = run(&home, std::slice::from_ref(&claude), &[]);
    assert_eq!(alone.removed.len(), 1, "received {alone:?}");
    assert!(std::fs::symlink_metadata(&linked).is_err());
    assert_eq!(tree(&skill), before);
    undo(&home, &alone);
    assert_eq!(
        std::fs::read_link(&linked).unwrap().to_string_lossy(),
        "../../.agents/skills/gh"
    );

    let both = run(&home, &[agents, claude], &["skill:gh".into()]);
    assert_eq!(both.removed.len(), 2, "received {both:?}");
    assert!(!skill.exists() && std::fs::symlink_metadata(&linked).is_err());
    assert_eq!(undo(&home, &both).restored.len(), 2);
    assert_eq!(tree(&linked), before);
}

#[cfg(unix)]
#[test]
fn a_link_replaced_by_real_content_is_not_removed_as_a_link() {
    let home = Home::new("removal-link-replaced");
    let skill = home.skill(&home.path(&[".claude", "skills", "gh"]), "new work");
    let operation = RemovalOperation {
        expected_content_hash: String::new(),
        ..skill_removal(&home, "claude-skills", &[".claude", "skills"], false)
    };
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed.first().map(|failure| failure.reason),
        Some("guard-rejected"),
        "received {result:?}"
    );
    assert!(skill.exists());
}

#[cfg(unix)]
#[test]
fn refuses_while_a_location_that_may_link_here_cannot_be_read() {
    use std::os::unix::fs::PermissionsExt;
    let home = Home::new("removal-unreadable-location");
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    let claude = home.path(&[".claude", "skills"]);
    link("../../.agents/skills/gh", &claude.join("gh"));
    let mode = |mode| {
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    mode(0o311);
    if std::fs::read_dir(&claude).is_ok() {
        return; // This user reads everything.
    }
    let operation = skill_removal(&home, "agents-skills", &[".agents", "skills"], false);
    let result = run(&home, &[operation], &[]);
    mode(0o755);
    assert!(
        result
            .failed
            .first()
            .is_some_and(|failure| failure.message.contains("cannot be read")),
        "received {result:?}"
    );
    assert!(skill.exists());
}

#[cfg(unix)]
#[test]
fn an_unreadable_location_of_another_kind_refuses_nothing() {
    let home = Home::new("removal-unreadable-other-kind");
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    link("commands", &home.path(&[".cursor", "commands"])); // Leads to itself.
    let operation = skill_removal(&home, "agents-skills", &[".agents", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    assert!(!skill.exists());
}

/// The link spells the folder in another letter case, so the two entry paths
/// differ as text. Runs on case-insensitive volumes, as macOS has.
#[cfg(unix)]
#[test]
fn a_shared_folder_spelled_in_another_letter_case_goes_from_both_locations() {
    let home = Home::new("removal-folder-case");
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    if !home.path(&[".agents", "SKILLS"]).exists() {
        return;
    }
    std::fs::remove_dir(home.path(&[".claude", "skills"])).unwrap();
    link("../.agents/SKILLS", &home.path(&[".claude", "skills"]));
    let operations = [
        skill_removal(&home, "agents-skills", &[".agents", "skills"], false),
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
    ];
    let result = run(&home, &operations, &["skill:gh".into()]);
    assert_eq!(result.removed.len(), 2, "received {result:?}");
    assert!(!skill.exists());
}

/// Two hard links in one folder answer for one object on any volume,
/// and here they are two entries, so both really have to go.
#[test]
fn two_names_of_one_object_are_both_removed() {
    let home = Home::new("removal-two-names");
    let folder = home.path(&[".claude", "commands"]);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("a.md"), "x").unwrap();
    std::fs::hard_link(folder.join("a.md"), folder.join("b.md")).unwrap();
    let operation = |slug: &str| RemovalOperation {
        resource_key: format!("command:{slug}"),
        location_id: "claude-commands".into(),
        slug: slug.into(),
        kind: ResourceKind::File,
        expected_path: folder
            .join(format!("{slug}.md"))
            .to_string_lossy()
            .into_owned(),
        expected_content_hash: home.hash(&folder.join("a.md"), ResourceKind::File),
        last_copy: false,
    };
    let result = run(&home, &[operation("a"), operation("b")], &[]);
    assert_eq!(result.removed.len(), 2, "received {result:?}");
    assert_eq!(
        std::fs::read_dir(&folder).unwrap().count(),
        0,
        "expected both names to be gone"
    );
}

#[cfg(unix)]
#[test]
fn undoing_a_removed_link_the_user_made_again_leaves_it_alone() {
    let home = Home::new("removal-link-again");
    let (_, codex) = linked_instructions(&home);
    let operation = instructions_removal(&home, "codex-instructions", &[".codex", "AGENTS.md"]);
    let result = run(&home, &[operation], &[]);
    link("../.claude/CLAUDE.md", &codex);
    let undone = undo(&home, &result);
    assert_eq!(
        undone.skipped.first().map(|skipped| skipped.reason),
        Some("changed-since-apply"),
        "received {undone:?}"
    );
}

#[cfg(unix)]
#[test]
fn a_shared_skills_folder_goes_from_both_locations_or_from_neither() {
    let home = Home::new("removal-linked-folder");
    std::fs::remove_dir(home.path(&[".claude", "skills"])).unwrap();
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    link("../.agents/skills", &home.path(&[".claude", "skills"]));
    let before = tree(&skill);
    let claude = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let agents = skill_removal(&home, "agents-skills", &[".agents", "skills"], false);

    for (one, other) in [(&claude, "agents-skills"), (&agents, "claude-skills")] {
        let result = run(&home, std::slice::from_ref(one), &[]);
        assert!(
            result.failed.first().is_some_and(
                |failure| failure.reason == "guard-rejected" && failure.message.contains(other)
            ),
            "expected {} alone to be refused naming {other} | received {result:?}",
            one.location_id
        );
        assert_eq!(tree(&skill), before);
    }

    let result = run(&home, &[agents, claude], &["skill:gh".into()]);
    assert_eq!(result.removed.len(), 2, "received {result:?}");
    assert!(!skill.exists());
    let undone = undo(&home, &result);
    assert_eq!(undone.restored.len(), 1, "one folder, one entry");
    assert_eq!(tree(&skill), before);
}

#[cfg(unix)]
#[test]
fn a_failure_after_a_shared_entry_was_staged_puts_it_back_once() {
    let home = Home::new("removal-linked-folder-fails");
    std::fs::remove_dir(home.path(&[".claude", "skills"])).unwrap();
    let skill = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    link("../.agents/skills", &home.path(&[".claude", "skills"]));
    home.skill(&home.path(&[".cursor", "skills", "gh"]), "other");
    let mut changed = skill_removal(&home, "cursor-skills", &[".cursor", "skills"], false);
    changed.expected_content_hash = "tampered".into();
    let operations = [
        skill_removal(&home, "agents-skills", &[".agents", "skills"], false),
        skill_removal(&home, "claude-skills", &[".claude", "skills"], false),
        changed,
    ];
    let result = run(&home, &operations, &[]);
    assert!(
        !result.partial && result.removed.is_empty(),
        "received {result:?}"
    );
    assert_eq!(result.kept.len(), 2, "received {result:?}");
    assert!(skill.join("SKILL.md").exists());
}

#[cfg(unix)]
#[test]
fn refuses_to_remove_a_skill_that_a_neighbour_links_to() {
    let home = Home::new("removal-linked-neighbour");
    let skill = home.skill(&home.path(&[".claude", "skills", "gh"]), "body");
    link("gh", &home.path(&[".claude", "skills", "gh-old"]));
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert_eq!(
        result.failed.first().map(|failure| failure.reason),
        Some("guard-rejected"),
        "received {result:?}"
    );
    assert!(skill.exists());
}

#[test]
fn removing_one_hard_link_leaves_the_other_copy_whole() {
    let home = Home::new("removal-hard-link");
    let claude = home.path(&[".claude", "CLAUDE.md"]);
    let codex = home.path(&[".codex", "AGENTS.md"]);
    std::fs::create_dir_all(codex.parent().unwrap()).unwrap();
    std::fs::write(&claude, "shared bytes").unwrap();
    std::fs::hard_link(&claude, &codex).unwrap();
    let operation = RemovalOperation {
        resource_key: "instruction:global".into(),
        location_id: "claude-instructions".into(),
        slug: "global".into(),
        kind: ResourceKind::File,
        expected_path: claude.to_string_lossy().into_owned(),
        expected_content_hash: home.hash(&claude, ResourceKind::File),
        last_copy: false,
    };
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    assert!(!claude.exists());
    assert_eq!(std::fs::read_to_string(&codex).unwrap(), "shared bytes");
}

/// `~/.claude/skills/gh` made with `mklink /J`, which needs no privilege.
#[cfg(windows)]
#[test]
fn a_removed_junction_comes_back_as_a_junction() {
    let home = Home::new("removal-junction");
    let target = home.skill(&home.path(&[".agents", "skills", "gh"]), "body");
    let linked = home.path(&[".claude", "skills", "gh"]);
    junction::create(&target, &linked).unwrap();
    let operation = skill_removal(&home, "claude-skills", &[".claude", "skills"], false);
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    assert!(std::fs::symlink_metadata(&linked).is_err());
    assert!(target.join("SKILL.md").exists(), "the content stays");

    let undone = execute_undo(
        result.backup_id.as_deref().unwrap(),
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
    .unwrap();
    assert_eq!(undone.restored.len(), 1, "received {undone:?}");
    assert!(
        junction::exists(&linked).unwrap(),
        "expected a junction, not a symlink that needs a privilege"
    );
    assert!(linked.join("SKILL.md").exists());
}

/// A skill `pack` whose folders `review` and `commands` other locations read.
fn pack_with_linked_parts(home: &Home) -> std::path::PathBuf {
    let pack = home.skill(&home.path(&[".claude", "skills", "pack"]), "pack");
    home.skill(&pack.join("review"), "review");
    std::fs::create_dir_all(pack.join("commands")).unwrap();
    std::fs::write(pack.join("commands").join("deploy.md"), "deploy").unwrap();
    let review = [".claude", "skills", "pack", "review"];
    home.link_folder(&review, &[".agents", "skills", "review"]);
    let commands = [".claude", "skills", "pack", "commands"];
    home.link_folder(&commands, &[".codex", "prompts"]);
    pack
}

fn part_removal(
    home: &Home,
    key: &str,
    location_id: &str,
    path: &[&str],
    kind: ResourceKind,
) -> RemovalOperation {
    let path = home.path(path);
    RemovalOperation {
        resource_key: key.into(),
        location_id: location_id.into(),
        slug: key.split_once(':').unwrap().1.into(),
        kind,
        expected_path: path.to_string_lossy().into_owned(),
        expected_content_hash: home.hash(&path, kind),
        last_copy: false,
    }
}

#[test]
fn a_skill_goes_with_the_folders_linked_from_inside_it_or_not_at_all() {
    let home = Home::new("removal-nested");
    let pack = pack_with_linked_parts(&home);
    let before = tree(&pack);
    let folder = ResourceKind::Directory;
    let claude = [".claude", "skills", "pack"];
    let agents = [".agents", "skills", "review"];
    let codex = [".codex", "prompts", "deploy.md"];
    // The prompt sorts first and is inside the skill that goes with it.
    let operations = [
        part_removal(
            &home,
            "command:deploy",
            "codex-prompts",
            &codex,
            ResourceKind::File,
        ),
        part_removal(&home, "skill:pack", "claude-skills", &claude, folder),
        part_removal(&home, "skill:review", "agents-skills", &agents, folder),
    ];
    for kept in [0, 2] {
        let mut chosen = operations.to_vec();
        chosen.remove(kept);
        let result = run(&home, &chosen, &[]);
        assert!(
            result.failed.first().is_some_and(|failure| {
                failure.reason == "guard-rejected"
                    && failure.message.contains(&operations[kept].location_id)
            }),
            "expected a refusal that names {} | received {result:?}",
            operations[kept].location_id
        );
        assert_eq!(tree(&pack), before);
    }

    let result = run(&home, &operations, &[]);
    assert_eq!(result.removed.len(), 3, "received {result:?}");
    assert!(!pack.exists());
    let undone = execute_undo(
        result.backup_id.as_deref().unwrap(),
        &home.store,
        home.hasher.as_ref(),
        &home.env,
        &never,
    )
    .unwrap();
    assert_eq!(undone.skipped, [], "received {undone:?}");
    assert_eq!(tree(&pack), before);
    assert!(home.path(&agents).join("SKILL.md").exists());
}

#[test]
fn removing_a_link_into_a_skill_leaves_the_skill_whole() {
    let home = Home::new("removal-nested-link");
    let pack = pack_with_linked_parts(&home);
    let before = tree(&pack);
    let agents = [".agents", "skills", "review"];
    let folder = ResourceKind::Directory;
    let operation = part_removal(&home, "skill:review", "agents-skills", &agents, folder);
    let result = run(&home, &[operation], &[]);
    assert_eq!(result.removed.len(), 1, "received {result:?}");
    assert_eq!(tree(&pack), before);
}
