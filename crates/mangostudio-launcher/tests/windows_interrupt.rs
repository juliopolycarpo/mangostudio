//! Pins what an interrupt does to a launcher on Windows, where it stays the hub's parent instead
//! of becoming the hub: it must outlive the hub's own shutdown and forward its exit code.

#![cfg(windows)]
#![allow(unsafe_code)] // Two documented FFI calls: std neither handles nor sends console events.

use std::fs;
use std::os::windows::process::CommandExt as _;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::System::Console::{
    CTRL_BREAK_EVENT, GenerateConsoleCtrlEvent, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::Threading::CREATE_NEW_PROCESS_GROUP;

/// Names the directory the stand-in hub reports to; set only for that process.
const HUB_REPORTS: &str = "MANGOSTUDIO_TEST_HUB_REPORTS";
const HUB_EXIT_CODE: i32 = 42;
/// Far above any step here, so only a hang reaches it.
const PATIENCE: Duration = Duration::from_secs(60);

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn note_interrupt(_event: u32) -> i32 {
    INTERRUPTED.store(true, Ordering::SeqCst);
    1
}

fn wait_until(what: &str, mut reached: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !reached() {
        assert!(
            Instant::now() < deadline,
            "expected {what} within {PATIENCE:?}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

/// The hub of the test below: a copy of this test binary, started by the launcher with the
/// arguments that select this function. It takes a moment to stop, as the real hub does.
#[test]
#[ignore = "runs only as the installed binary of the interrupt test"]
fn stand_in_hub() {
    let Some(reports) = std::env::var_os(HUB_REPORTS) else {
        return;
    };
    let reports = Path::new(&reports);
    // SAFETY: the handler is a plain function that only stores to a static.
    unsafe { SetConsoleCtrlHandler(Some(note_interrupt), 1) };
    fs::write(reports.join("ready"), "").expect("expected the hub to report ready");
    wait_until("an interrupt", || INTERRUPTED.load(Ordering::SeqCst));
    thread::sleep(Duration::from_millis(500));
    fs::write(reports.join("stopped"), "").expect("expected the hub to report its stop");
    std::process::exit(HUB_EXIT_CODE);
}

/// Ctrl+Break stands in for Ctrl+C, which cannot be sent to one process group; the launcher's
/// handler and Windows' default one treat both alike.
#[test]
fn an_interrupted_launcher_waits_for_the_hub_and_forwards_its_exit_code() {
    let root = std::env::temp_dir().join(format!(
        "mangostudio-launcher-interrupt-{}",
        std::process::id()
    ));
    let install_dir = root.join(env!("CARGO_PKG_VERSION"));
    fs::create_dir_all(&install_dir).expect("expected a fresh install directory");
    let this_binary = std::env::current_exe().expect("expected this test's own path");
    fs::copy(this_binary, install_dir.join("mangostudio.exe")).expect("expected a hub copy");

    let mut launcher = Command::new(env!("CARGO_BIN_EXE_mangostudio"))
        .args(["--exact", "stand_in_hub", "--ignored"])
        .env("MANGOSTUDIO_INSTALL_DIR", &root)
        .env(HUB_REPORTS, &root)
        .creation_flags(CREATE_NEW_PROCESS_GROUP)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .expect("expected the launcher to run");
    wait_until("the hub to start", || root.join("ready").exists());

    // SAFETY: no pointers; the group id is the launcher's pid because it was started with
    // `CREATE_NEW_PROCESS_GROUP`, so the event reaches it and its hub, never this process.
    let sent = unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, launcher.id()) };
    let refused = std::io::Error::last_os_error();
    assert_ne!(
        sent, 0,
        "expected the interrupt to be sent | received {refused}"
    );
    let status = launcher.wait().expect("expected the launcher to end");
    let hub_stopped_first = root.join("stopped").exists();
    // The hub may still be running when the launcher left early; its files go once it stops.
    wait_until("the hub to stop", || root.join("stopped").exists());
    let _ = fs::remove_dir_all(&root);

    assert!(
        hub_stopped_first && status.code() == Some(HUB_EXIT_CODE),
        "expected the launcher to end after the hub with exit code {HUB_EXIT_CODE} | received \
         {status:?}, hub stopped first: {hub_stopped_first}"
    );
}
