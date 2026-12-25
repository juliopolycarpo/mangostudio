use super::*;

use std::time::Instant;

use crate::library::mutation::fakes::Home;
use crate::test_support::scratch_dir;

/// The home folder a test fills, and the registry locations resolved in it.
fn read(home: &Path) -> LibraryCopies {
    LibraryCopies::read(&env(home))
}

fn env(home: &Path) -> PathEnv {
    PathEnv {
        platform: crate::health::node_platform().to_string(),
        home_dir: home.to_string_lossy().into_owned(),
        env: Default::default(),
    }
}

fn write(path: &Path) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "x").unwrap();
}

#[cfg(unix)]
fn link(target: &str, at: &Path) {
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(target, at).unwrap();
}

fn copy<'a>(copies: &'a LibraryCopies, location_id: &str, slug: &str) -> &'a LibraryCopy {
    copies
        .find(location_id, slug)
        .unwrap_or_else(|| panic!("expected a copy {location_id}/{slug} | received none"))
}

fn names(copies: Vec<&LibraryCopy>) -> Vec<String> {
    copies.into_iter().map(|copy| copy.id.name()).collect()
}

/// What a new copy in `location_id` would also appear in, as the hub reads it.
#[cfg(unix)]
fn new_copy_reaches(copies: &LibraryCopies, location_id: &str) -> Vec<&'static str> {
    let mut folders = copies.report().folders.into_iter();
    let mut folder = folders
        .find(|folder| folder.contains(&location_id))
        .unwrap_or_default();
    folder.retain(|id| *id != location_id);
    let reached = copies.changed_by_write(location_id, "new");
    let named: Vec<_> = reached.iter().map(|copy| copy.location_id).collect();
    assert_eq!(
        named, folder,
        "expected the engine to agree with the report"
    );
    folder
}

#[test]
fn separate_files_share_nothing_and_are_not_reported() {
    let home = scratch_dir("shared-copies-none");
    write(&home.join(".claude/CLAUDE.md"));
    write(&home.join(".codex/AGENTS.md"));
    let copies = read(&home);
    let claude = copy(&copies, "claude-instructions", "global");
    assert!(!claude.is_link());
    assert_eq!(names(copies.changed_with(claude)), Vec::<String>::new());
    let report = copies.report();
    assert_eq!(report.unreadable, Vec::<&str>::new());
    assert_eq!(report.copies, []);
    assert_eq!(
        report.folders,
        [["claude-settings", "claude-hooks"]],
        "only the two locations the registry puts in one file"
    );
}

#[cfg(unix)]
#[test]
fn a_link_goes_alone_but_its_target_does_not() {
    let home = scratch_dir("shared-copies-chain");
    write(&home.join("dotfiles.md"));
    link("../dotfiles.md", &home.join(".claude/CLAUDE.md"));
    link("../.claude/CLAUDE.md", &home.join(".codex/AGENTS.md"));
    link("../dotfiles.md", &home.join(".mango/AGENTS.md"));
    let copies = read(&home);
    let [claude, codex, mango] = [
        "claude-instructions",
        "codex-instructions",
        "mango-instructions",
    ]
    .map(|location| copy(&copies, location, "global"));
    assert!(claude.is_link() && codex.is_link());
    assert_eq!(
        names(copies.removed_with(claude)),
        ["codex-instructions/global"]
    );
    for alone in [codex, mango] {
        assert_eq!(names(copies.removed_with(alone)), Vec::<String>::new());
    }
    let mut changed = names(copies.changed_with(mango));
    changed.sort();
    assert_eq!(
        changed,
        ["claude-instructions/global", "codex-instructions/global"],
        "all three write to the dotfile"
    );
}

#[cfg(unix)]
#[test]
fn a_linked_folder_gives_both_locations_one_entry_and_the_next_copy_too() {
    let home = scratch_dir("shared-copies-folder");
    write(&home.join(".agents/skills/gh/SKILL.md"));
    link("../.agents/skills", &home.join(".claude/skills"));
    let copies = read(&home);
    let agents = copy(&copies, "agents-skills", "gh");
    let claude = copy(&copies, "claude-skills", "gh");
    assert!(claude.goes_with(agents) && agents.goes_with(claude) && !claude.is_link());
    assert_eq!(names(copies.removed_with(claude)), ["agents-skills/gh"]);
    assert_eq!(names(copies.removed_with(agents)), ["claude-skills/gh"]);
    assert_eq!(
        new_copy_reaches(&copies, "agents-skills"),
        ["claude-skills"]
    );
}

/// A loop, and a path through a file. Systems differ in the error they give,
/// and one of them means "not there" elsewhere. Every location here exists on
/// Linux and macOS.
#[cfg(unix)]
#[test]
fn a_location_that_is_a_link_nobody_can_follow_is_unreadable() {
    let home = scratch_dir("shared-copies-unfollowable");
    write(&home.join("file"));
    link("skills", &home.join(".cursor/skills"));
    link("../file/commands", &home.join(".cursor/commands"));
    link("CLAUDE.md", &home.join(".claude/CLAUDE.md"));
    // These two hold nothing, and that is known.
    link("../nowhere", &home.join(".agents/skills"));
    write(&home.join(".claude/skills"));
    let mut unreadable = read(&home).report().unreadable;
    unreadable.sort_unstable();
    assert_eq!(
        unreadable,
        ["claude-instructions", "cursor-commands", "cursor-skills"]
    );
}

/// `~/.codex/AGENTS.md` is no copy yet, and becomes one with Claude's file.
#[cfg(unix)]
#[test]
fn a_dangling_link_is_no_copy_but_the_next_one_reaches_it() {
    let home = scratch_dir("shared-copies-dangling");
    link("../.claude/CLAUDE.md", &home.join(".codex/AGENTS.md"));
    let copies = read(&home);
    assert!(copies.find("codex-instructions", "global").is_none());
    assert_eq!(
        new_copy_reaches(&copies, "claude-instructions"),
        ["codex-instructions"]
    );
}

/// A lost network folder: opening it answers long after anyone waits.
fn read_with_hanging_cursor_commands(
    platform: &str,
    location: &'static LocationDefinition,
    root: &str,
) -> io::Result<LocationCopies> {
    if location.id == "cursor-commands" {
        std::thread::sleep(Duration::from_secs(20));
    }
    read_location(platform, location, root)
}

#[test]
fn a_location_that_hangs_is_unreadable_and_the_others_still_answer() {
    let home = scratch_dir("shared-copies-hang");
    write(&home.join(".claude/CLAUDE.md"));
    let started = Instant::now();
    let copies = LibraryCopies::read_within(
        Duration::from_secs(2),
        &env(&home),
        read_with_hanging_cursor_commands,
    );
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "expected the read to stop waiting after 2 s | received {:?}",
        started.elapsed()
    );
    assert_eq!(copies.report().unreadable, ["cursor-commands"]);
    assert!(copies.find("claude-instructions", "global").is_some());
    assert_eq!(
        copies.unreadable_beside("claude-skills"),
        Vec::<&str>::new(),
        "a commands folder holds no skills"
    );
}

#[cfg(unix)]
#[test]
fn an_instruction_file_inside_a_skill_changes_the_skill() {
    let home = scratch_dir("shared-copies-kinds");
    write(&home.join(".agents/skills/gh/SKILL.md"));
    link(
        "../.agents/skills/gh/SKILL.md",
        &home.join(".claude/CLAUDE.md"),
    );
    let copies = read(&home);
    let claude = copy(&copies, "claude-instructions", "global");
    assert_eq!(names(copies.changed_with(claude)), ["agents-skills/gh"]);
    assert_eq!(names(copies.removed_with(claude)), Vec::<String>::new());
}

/// A skill `pack` that carries the skill `review` and a folder of prompts, as
/// published bundles do, with the parts linked where each agent looks.
#[test]
fn a_folder_linked_from_inside_a_skill_shares_files_with_that_skill_only() {
    let home = Home::new("shared-copies-nested");
    let pack = [".claude", "skills", "pack"];
    let review = [".claude", "skills", "pack", "parts", "review"];
    home.skill(&home.path(&pack), "pack");
    home.skill(&home.path(&review), "review");
    home.skill(&home.path(&[".claude", "skills", "other"]), "other");
    home.skill(&home.path(&[".agents", "skills", "other"]), "other");
    write(&home.path(&pack).join("commands").join("deploy.md"));
    home.link_folder(&review, &[".agents", "skills", "review"]);
    let commands = [".claude", "skills", "pack", "commands"];
    home.link_folder(&commands, &[".codex", "prompts"]);

    let copies = LibraryCopies::read(&home.env);
    let sorted = |copies: Vec<&LibraryCopy>| {
        let mut names = names(copies);
        names.sort();
        names
    };
    let pack = copy(&copies, "claude-skills", "pack");
    let parts = ["agents-skills/review", "codex-prompts/deploy"];
    assert_eq!(sorted(copies.removed_with(pack)), parts);
    assert_eq!(sorted(copies.changed_with(pack)), parts);
    let review = copy(&copies, "agents-skills", "review");
    assert_eq!(names(copies.changed_with(review)), ["claude-skills/pack"]);
    assert_eq!(
        names(copies.removed_with(review)),
        Vec::<String>::new(),
        "only the link goes"
    );
    let created: Vec<_> = copies.changed_by_write("codex-prompts", "new");
    let created: Vec<_> = created.iter().map(CopyRef::name).collect();
    assert_eq!(created, ["claude-skills/pack"]);
    for location in ["claude-skills", "agents-skills"] {
        let neighbour = copy(&copies, location, "other");
        assert_eq!(names(copies.removed_with(neighbour)), Vec::<String>::new());
        assert_eq!(names(copies.changed_with(neighbour)), Vec::<String>::new());
    }
}

/// Removing one hard link leaves the other whole, so they are two copies.
#[test]
fn hard_links_in_two_folders_are_two_copies() {
    let home = scratch_dir("shared-copies-hard");
    write(&home.join(".claude/CLAUDE.md"));
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    std::fs::hard_link(
        home.join(".claude/CLAUDE.md"),
        home.join(".codex/AGENTS.md"),
    )
    .unwrap();
    let copies = read(&home);
    let claude = copy(&copies, "claude-instructions", "global");
    assert_eq!(names(copies.removed_with(claude)), Vec::<String>::new());
}

/// Runs on the volumes that have it: macOS and Windows.
#[test]
fn letter_case_does_not_make_a_second_object_on_a_case_insensitive_volume() {
    let folder = scratch_dir("shared-copies-case");
    write(&folder.join("Skills/gh/SKILL.md"));
    if !folder.join("skills/gh").exists() {
        return;
    }
    let step = |path: &str| {
        let path = folder.join(path);
        Step::at(crate::health::node_platform(), &path.to_string_lossy()).unwrap()
    };
    assert_eq!(step("Skills/gh"), step("skills/gh"));
    assert_eq!(step("Skills/gh/SKILL.md"), step("skills/gh/skill.md"));
}

/// A junction needs no privilege, unlike a symlink on Windows.
#[cfg(windows)]
#[test]
fn a_junction_is_a_link_to_the_folder_behind_it() {
    let home = scratch_dir("shared-copies-junction");
    let skill = home.join(".agents").join("skills").join("gh");
    write(&skill.join("SKILL.md"));
    let linked = home.join(".claude").join("skills").join("gh");
    std::fs::create_dir_all(linked.parent().unwrap()).unwrap();
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&linked)
        .arg(&skill)
        .output()
        .unwrap();
    assert!(made.status.success(), "mklink /J failed: {made:?}");
    let copies = read(&home);
    assert!(copy(&copies, "claude-skills", "gh").is_link());
    let agents = copy(&copies, "agents-skills", "gh");
    assert_eq!(names(copies.removed_with(agents)), ["claude-skills/gh"]);
}
