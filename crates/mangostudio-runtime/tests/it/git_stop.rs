//! Proves a real Git write that is stopped removes its `index.lock`, whether its time runs out or
//! the runtime shuts down under it. With the lock left behind, the hub refuses every later write.

#![cfg(unix)]

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};

use crate::mcp_stdio_shutdown::{end_stdin, start_runtime};
use crate::support::scratch::{ScratchDir, scratch_dir};

const GIT_CONFIG: [&str; 8] = [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=.git/hooks",
];

fn git(repository: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(GIT_CONFIG)
        .args(args)
        .current_dir(repository)
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "expected git {args:?} to succeed | received: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// A repository with a pending change and a pre-commit hook that never ends: `commit -a` holds
/// `index.lock` while the hook runs.
fn repository_whose_commit_hangs(name: &str) -> ScratchDir {
    use std::os::unix::fs::PermissionsExt as _;

    let repository = scratch_dir(name);
    git(&repository, &["init", "--quiet"]);
    std::fs::write(repository.join("file"), "old").unwrap();
    git(&repository, &["add", "file"]);
    git(&repository, &["commit", "--quiet", "-m", "first"]);
    std::fs::write(repository.join("file"), "new").unwrap();
    let hook = repository.join(".git/hooks/pre-commit");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, "#!/bin/sh\n: > .git/hook-runs\nexec sleep 60\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    repository
}

fn hanging_commit(repository: &Path, timeout_ms: u32) -> Value {
    let args: Vec<&str> = GIT_CONFIG
        .into_iter()
        .chain(["commit", "-a", "-m", "second"])
        .collect();
    json!({ "args": args, "cwd": repository, "timeoutMs": timeout_ms })
}

async fn wait_for_the_locked_commit(repository: &Path) {
    let started = tokio::time::timeout(Duration::from_secs(20), async {
        while !repository.join(".git/hook-runs").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(
        started.is_ok() && repository.join(".git/index.lock").exists(),
        "expected the commit to run its hook with index.lock held | received: hook running: {}",
        started.is_ok()
    );
}

fn assert_unlocked(repository: &Path, stopped_by: &str) {
    assert!(
        !repository.join(".git/index.lock").exists(),
        "expected no index.lock after {stopped_by} stopped the commit | received: it is still there"
    );
}

#[tokio::test]
async fn a_commit_that_runs_out_of_time_removes_its_lock() {
    let home = scratch_dir("git-stop-timeout-home");
    let repository = repository_whose_commit_hangs("git-stop-timeout");
    let (session, _runtime, driver) = start_runtime(&home).await;

    let (answer, ()) = tokio::join!(
        session.request("git.exec", hanging_commit(&repository, 5_000)),
        wait_for_the_locked_commit(&repository)
    );

    let error = answer.expect_err("the hook never ends");
    assert!(
        error.message == "Git command timed out.",
        "expected: Git command timed out. | received: {error:?}"
    );
    assert_unlocked(&repository, "the time limit");
    end_stdin(session, driver).await;
}

#[tokio::test]
async fn a_commit_running_at_shutdown_removes_its_lock() {
    let home = scratch_dir("git-stop-shutdown-home");
    let repository = repository_whose_commit_hangs("git-stop-shutdown");
    let (session, runtime, driver) = start_runtime(&home).await;
    let caller = session.clone();
    let params = hanging_commit(&repository, 60_000);
    let commit = tokio::spawn(async move { caller.request("git.exec", params).await });
    wait_for_the_locked_commit(&repository).await;

    end_stdin(session, driver).await;
    tokio::time::timeout(Duration::from_secs(20), runtime.exited())
        .await
        .expect("expected the runtime to exit once its input ended");

    assert_unlocked(&repository, "the runtime's shutdown");
    let _ = commit.await;
}
