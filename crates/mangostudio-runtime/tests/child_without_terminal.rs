//! A child the runtime starts must not reach the terminal the runtime was started from.
//!
//! `mangostudio serve` in a terminal gives that terminal to the Local runtime. A vendor install
//! script, `ssh`, or `sudo` that opens `/dev/tty` to ask a question would then ask it there,
//! where the user of the web page never sees it, and stop until its time limit.
//!
//! The test re-executes this binary as a fixture "runtime" inside a real terminal, and that
//! fixture starts its child through `run_bounded_child`, the guardian path every runtime child
//! without a terminal of its own takes.

#![cfg(unix)]

use std::collections::HashMap;
use std::fs::File;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mangostudio_runtime::subprocess::{AlwaysAllow, ChildBudget, run_bounded_child};
use mangostudio_runtime::terminal::pty::{DefaultPtySpawner, PtyRequest, PtySpawner};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const FIXTURE: &str = "MANGOSTUDIO_CHILD_WITHOUT_TERMINAL_FIXTURE";
/// Far above what opening `/dev/tty` takes; a child that waits for an answer runs into it.
const CHILD_DEADLINE: Duration = Duration::from_secs(5);
const HANG_BOUND: Duration = Duration::from_secs(60);

#[tokio::test]
async fn a_child_cannot_ask_on_the_terminal_of_the_runtime() {
    let binary = std::env::current_exe().expect("the test binary path exists");
    let output = Arc::new(Mutex::new(Vec::new()));
    let collected = Arc::clone(&output);
    let (exited, exit) = oneshot::channel();
    let exited = Mutex::new(Some(exited));
    let script = format!(
        "{FIXTURE}=1 exec '{}' --exact runtime_in_a_terminal_fixture --nocapture",
        binary.display()
    );
    let _terminal = DefaultPtySpawner
        .spawn(
            PtyRequest::new("/bin/sh", ["-c", script.as_str()], 200, 50),
            Arc::new(AlwaysAllow),
            Arc::new(move |chunk| collected.lock().unwrap().extend_from_slice(chunk)),
            Arc::new(move |exit| {
                if let Some(exited) = exited.lock().unwrap().take() {
                    let _ = exited.send(exit);
                }
            }),
            CancellationToken::new(),
        )
        .await
        .unwrap_or_else(|error| panic!("expected a terminal | received: {error:?}"));

    let ended = tokio::time::timeout(HANG_BOUND, exit).await;
    let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
    assert!(
        ended.is_ok() && text.contains("1 passed"),
        "expected the fixture runtime to pass in its terminal | received {ended:?}:\n{text}"
    );
}

/// Runs in the re-executed binary only; a plain run of this binary skips it.
#[tokio::test]
async fn runtime_in_a_terminal_fixture() {
    if std::env::var_os(FIXTURE).is_none() {
        return;
    }
    File::open("/dev/tty").expect("the fixture runtime has a terminal of its own");
    let outcome = run_bounded_child(
        Path::new("/bin/sh"),
        &[
            "-c",
            "if read answer </dev/tty; then exit 0; else exit 7; fi",
        ],
        None::<&HashMap<String, String>>,
        ChildBudget {
            deadline: CHILD_DEADLINE,
            max_stdout_bytes: 1_024,
            max_stderr_bytes: 1_024,
        },
        &CancellationToken::new(),
    )
    .await
    .map(|outcome| outcome.exit_code);
    // A failed redirection is 1 or 2 in some shells, so any prompt failure counts.
    assert!(
        matches!(outcome, Ok(Some(code)) if code != 0),
        "expected the question to fail at once for lack of a terminal | received: {outcome:?}"
    );
}
