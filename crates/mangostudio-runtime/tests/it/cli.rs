//! Exercises the real `mangostudio-runtime` binary as a subprocess:
//! `--version`/`--help`, `setup`, and the setup-pending and serve-token
//! bootstrap paths of `serve`/`connect`.

use std::process::Command;

use crate::support::scratch::scratch_path;

fn binary_path() -> &'static str {
    env!("CARGO_BIN_EXE_mangostudio-runtime")
}

/// The release the binary reports. `cargo test` builds it unstamped (the release stamp is
/// written after the link, by `scripts/lib/runtime-stamp.ts`), so it reports the manifest
/// version.
pub(super) fn expected_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Fails unless `received`, what `site` reported, is [`expected_version`].
///
/// A binary that reports anything but [`expected_version`] fails here with
/// both values, whichever of its version reads was miswired.
///
/// Usage: `assert_reports_stamp("--version", stdout.trim())`.
pub(super) fn assert_reports_stamp(site: &str, received: &str) {
    assert!(
        received == expected_version(),
        "expected {site} version: {} | received: {received}",
        expected_version()
    );
}

/// Fails unless every `(site, received)` pair is `expected`, and names every site that is not, so
/// a binary that reports the wrong version shows all the reads it miswired and not only the first
/// one the test reached.
///
/// Usage: `assert_all_report("9.8.7", &[("hello", hello_version), ("health", health_version)])`.
pub(super) fn assert_all_report(expected: &str, reports: &[(&str, &str)]) {
    let wrong: Vec<String> = reports
        .iter()
        .filter(|(_, received)| *received != expected)
        .map(|(site, received)| format!("{site}={received}"))
        .collect();
    assert!(
        wrong.is_empty(),
        "expected every site to report version: {expected} | received: {}",
        wrong.join(", ")
    );
}

/// [`assert_all_report`] against [`expected_version`], the release the unstamped test binary reports.
pub(super) fn assert_all_report_stamp(reports: &[(&str, &str)]) {
    assert_all_report(expected_version(), reports);
}

/// A borrowed view of owned `(site, version)` pairs, for [`assert_all_report`].
pub(super) fn borrowed(reports: &[(String, String)]) -> Vec<(&str, &str)> {
    reports
        .iter()
        .map(|(site, version)| (site.as_str(), version.as_str()))
        .collect()
}

/// The `runtimeVersion` of a health report, or a marker naming what was there instead.
pub(super) fn runtime_version_of(report: &serde_json::Value) -> String {
    report["runtimeVersion"]
        .as_str()
        .map_or_else(|| format!("<not a string: {report}>"), str::to_owned)
}

#[test]
fn version_flag_prints_the_crate_version_and_exits_zero() {
    let output = Command::new(binary_path())
        .arg("--version")
        .output()
        .expect("the binary runs");
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    assert_reports_stamp("--version", stdout.trim());
}

#[test]
fn help_flag_prints_usage_and_exits_zero() {
    let output = Command::new(binary_path())
        .arg("--help")
        .output()
        .expect("the binary runs");
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");
    assert!(stdout.contains("Usage: mangostudio-runtime"));
    let header = stdout.lines().next().unwrap_or_default();
    assert_reports_stamp(
        "--help header",
        header
            .strip_prefix("mangostudio-runtime ")
            .unwrap_or(header),
    );
}

#[test]
fn no_arguments_prints_usage_and_exits_zero() {
    let output = Command::new(binary_path())
        .output()
        .expect("the binary runs");
    assert!(output.status.success());
}

#[test]
fn an_unrecognised_argument_exits_non_zero() {
    let output = Command::new(binary_path())
        .arg("--not-a-real-flag")
        .output()
        .expect("the binary runs");
    assert!(!output.status.success());
}

fn scratch_mango_home(name: &str) -> crate::support::scratch::ScratchDir {
    scratch_path(&format!("runtime-binary-test-{name}"))
}

#[cfg(unix)]
#[test]
fn doctor_reports_a_stale_slot_pointer_and_reinstall_recovers_without_reconfiguring() {
    use std::os::unix::fs::symlink;

    let home = scratch_mango_home("doctor-stale-slot");
    let setup = Command::new(binary_path())
        .args(["setup", "--slot", "host", "--profile", "readonly"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    assert!(setup.status.success());

    let slot = home.join("runtime").join("host");
    let config = slot.join("runtime.json");
    let mut configured: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
    let current = slot.join("current");
    symlink("9.9.9", &current).unwrap();

    let stale = Command::new(binary_path())
        .args(["doctor", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    assert_eq!(stale.status.code(), Some(1));
    let report: serde_json::Value = serde_json::from_slice(&stale.stdout).unwrap();
    let slot_finding = report["findings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|finding| finding["title"] == "Slot")
        .expect("doctor reports the stale slot pointer");
    assert_eq!(slot_finding["severity"], "fail");
    assert!(slot_finding["detail"].as_str().unwrap().contains("9.9.9"));
    assert_eq!(
        slot_finding["fix"],
        "mangostudio-runtime install --slot host"
    );

    let reinstall = Command::new(binary_path())
        .args(["install", "--slot", "host", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    assert!(reinstall.status.success());
    let installed: serde_json::Value = serde_json::from_slice(&reinstall.stdout).unwrap();
    let mut after: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
    let current_target = std::fs::read_link(&current).unwrap();
    assert_all_report_stamp(&[
        ("install current link", &current_target.to_string_lossy()),
        (
            "install --json version",
            installed["version"].as_str().unwrap_or("<missing>"),
        ),
        (
            "install-recorded config version",
            after["version"].as_str().unwrap_or("<missing>"),
        ),
    ]);
    for field in ["version", "binaryPath", "digest"] {
        configured.as_object_mut().unwrap().remove(field);
        after.as_object_mut().unwrap().remove(field);
    }
    assert_eq!(after, configured, "reinstall changed setup or consent");

    let recovered = Command::new(binary_path())
        .args(["doctor", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    assert!(recovered.status.success());
    let report: serde_json::Value = serde_json::from_slice(&recovered.stdout).unwrap();
    assert!(
        report["findings"]
            .as_array()
            .unwrap()
            .iter()
            .all(|finding| finding["title"] != "Slot")
    );
}

#[test]
fn setup_reports_when_it_replaces_an_unusable_runtime_config_without_printing_its_contents() {
    let home = scratch_mango_home("setup-replaced-config");
    let remote_dir = home.join("runtime").join("remote");
    std::fs::create_dir_all(&remote_dir).unwrap();
    let secret = "private-consent-marker";
    std::fs::write(remote_dir.join("runtime.json"), format!("{{ {secret}")).unwrap();

    let output = Command::new(binary_path())
        .args(["setup", "--slot", "remote", "--profile", "readonly"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");

    assert!(output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        stderr.contains("replaced unusable") && stderr.contains("runtime.json"),
        "the replacement must be reported: {stderr:?}"
    );
    assert!(
        !stderr.contains(secret),
        "the old contents must stay private"
    );
}

#[test]
fn setup_says_what_shell_means_only_where_it_is_allowed() {
    let home = scratch_mango_home("shell-notice");
    for (args, expected) in [
        (vec!["--profile", "full"], true),
        (vec!["--profile", "full", "--allow", "shell=off"], false),
        (vec!["--profile", "readonly"], false),
        (vec!["--profile", "full", "--json"], false),
    ] {
        let output = Command::new(binary_path())
            .args(["setup", "--slot", "remote"])
            .args(&args)
            .env("MANGO_HOME", &home)
            .output()
            .expect("the binary runs");
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(output.status.success(), "{args:?} failed: {stderr}");
        assert_eq!(
            stderr.contains("Shell is allowed"),
            expected,
            "expected the Shell notice for {args:?}: {expected} | received: {stderr:?}"
        );
    }
}

#[test]
fn serve_and_connect_report_replaced_credentials_without_printing_stored_values() {
    use std::io::{BufRead as _, BufReader};

    for (name, args) in [
        ("serve", vec!["serve", "--listen", "0"]),
        ("connect", vec!["connect", "--hub", "ws://127.0.0.1:1/"]),
    ] {
        let home = scratch_mango_home(&format!("{name}-replaced-credentials"));
        let setup = Command::new(binary_path())
            .args(["setup", "--slot", "remote", "--profile", "readonly"])
            .env("MANGO_HOME", &home)
            .output()
            .unwrap();
        assert!(setup.status.success());

        let secret = "private-credential-marker";
        let credentials = home.join("runtime").join("remote").join("credentials.json");
        std::fs::write(
            &credentials,
            format!(
                r#"{{"schemaVersion":1,"slot":"remote","pairingToken":"{secret}","serveToken":42}}"#
            ),
        )
        .unwrap();

        let mut child = Command::new(binary_path())
            .args(args)
            .env("MANGO_HOME", &home)
            .env("MANGOSTUDIO_RUNTIME_TOKEN", "replacement-token")
            .env_remove("MANGOSTUDIO_RUNTIME_SERVE_TOKEN")
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("the binary runs");
        let stderr = child.stderr.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });

        let mut lines = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            match receiver.recv_timeout(std::time::Duration::from_millis(100)) {
                Ok(line) => {
                    let reported =
                        line.contains("replaced unusable") && line.contains("credentials.json");
                    lines.push(line);
                    if reported {
                        break;
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            lines.iter().any(|line| line.contains("replaced unusable") && line.contains("credentials.json")),
            "{name} must report the replacement: {lines:?}"
        );
        assert!(
            !lines.join("\n").contains(secret),
            "old credentials must stay private"
        );
    }
}

/// `connect` on a slot with no answer yet is the "invocation is consent"
/// case, so this exercises the *other* refusal path: a stored config the
/// binary itself cannot read at all.
#[test]
fn connect_prints_the_setup_pending_signature_on_an_unreadable_config() {
    let home = scratch_mango_home("connect-unreadable");
    let remote_dir = home.join("runtime").join("remote");
    std::fs::create_dir_all(&remote_dir).unwrap();
    std::fs::write(remote_dir.join("runtime.json"), b"{ not json").unwrap();

    let output = Command::new(binary_path())
        .args(["connect", "--hub", "wss://hub.example"])
        .env("MANGO_HOME", &home)
        .env("MANGOSTUDIO_RUNTIME_TOKEN", "irrelevant")
        .output()
        .expect("the binary runs");

    assert!(!output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap().to_lowercase();
    assert!(
        stderr.contains("runtime setup is pending on this machine"),
        "the hub's ssh-failure classifier greps stderr for this exact sentence: {stderr:?}"
    );
}

/// `serve` refuses a slot an installer explicitly armed to `pending`,
/// printing the same signature — never auto-granting the way a genuinely
/// unanswered slot does.
#[test]
fn serve_prints_the_setup_pending_signature_on_a_slot_armed_pending() {
    let home = scratch_mango_home("serve-armed-pending");
    let remote_dir = home.join("runtime").join("remote");
    std::fs::create_dir_all(&remote_dir).unwrap();
    std::fs::write(
        remote_dir.join("runtime.json"),
        br#"{"schemaVersion":1,"slot":"remote","setup":{"state":"pending","at":"2024-01-01T00:00:00.000Z","by":"install"}}"#,
    )
    .unwrap();

    let output = Command::new(binary_path())
        .args(["serve", "--listen", "0"])
        .env("MANGO_HOME", &home)
        .env("MANGOSTUDIO_RUNTIME_SERVE_TOKEN", "irrelevant")
        .output()
        .expect("the binary runs");

    assert!(!output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap().to_lowercase();
    assert!(
        stderr.contains("runtime setup is pending on this machine"),
        "{stderr:?}"
    );
}

/// `serve` with no token anywhere — no `--token`, no
/// `MANGOSTUDIO_RUNTIME_SERVE_TOKEN`, nothing stored — generates one,
/// prints it exactly once, and persists it through the owner-only
/// credentials writer.
#[test]
fn serve_with_no_token_anywhere_generates_one_prints_it_once_and_persists_it() {
    use std::io::{BufRead as _, BufReader};

    let home = scratch_mango_home("serve-bootstrap-token");
    let mut child = Command::new(binary_path())
        .args(["serve", "--listen", "0"])
        .env("MANGO_HOME", &home)
        .env_remove("MANGOSTUDIO_RUNTIME_SERVE_TOKEN")
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("the binary runs");

    // Collects *every* line the process ever prints, rather than stopping at
    // the first match: a reader that stops as soon as it sees one
    // occurrence cannot tell "printed once" apart from "printed twice, and
    // we only looked at the first" — the earlier version of this test made
    // exactly that mistake. Waits for the event, not a window: once the
    // token line has arrived the child is killed, and stderr is then read to
    // its end, so a slow start cannot hide the line and nothing printed later
    // can escape the count. The bound only keeps a broken binary from
    // hanging the suite.
    let stderr = child.stderr.take().expect("stderr was piped");
    let (sender, receiver) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });

    let mut lines = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while !lines
        .iter()
        .any(|line: &String| line.contains("serve token (shown once):"))
    {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        match receiver.recv_timeout(remaining) {
            Ok(line) => lines.push(line),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = child.kill();
                panic!("expected the serve token line within 60s | received only: {lines:?}");
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                panic!(
                    "expected the serve token line before stderr closed | received only: {lines:?}, \
                     exit status {:?}",
                    child.wait()
                );
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    reader
        .join()
        .expect("the stderr reader finishes at end of stream");
    lines.extend(receiver.try_iter());

    let token_lines: Vec<&String> = lines
        .iter()
        .filter(|line| line.contains("serve token (shown once):"))
        .collect();
    assert_eq!(
        token_lines.len(),
        1,
        "expected exactly one token line, got {token_lines:?} in {lines:?}"
    );
    let printed_token = token_lines[0]
        .rsplit_once(": ")
        .map(|(_, token)| token.trim())
        .expect("the line names the token after a colon");

    let credentials =
        std::fs::read_to_string(home.join("runtime").join("remote").join("credentials.json"))
            .expect("bootstrap_serve_token must have written credentials.json");
    let stored: serde_json::Value = serde_json::from_str(&credentials).unwrap();
    assert_eq!(
        stored["serveToken"],
        serde_json::Value::String(printed_token.to_string()),
        "the printed token and the persisted one must be the same value"
    );
}

/// `--token env`/`--token stdin` with nothing to read from that source must
/// refuse outright — never falling back to generating one (that fallback
/// is `EnvOrStored`-only) — and, just as importantly, must never have
/// written `credentials.json` or recorded invocation consent on the way to
/// refusing.
#[test]
fn an_empty_explicit_token_source_refuses_without_writing_credentials() {
    let home = scratch_mango_home("serve-empty-explicit-token-env");
    let output = Command::new(binary_path())
        .args(["serve", "--listen", "0", "--token", "env"])
        .env("MANGO_HOME", &home)
        .env_remove("MANGOSTUDIO_RUNTIME_SERVE_TOKEN")
        .output()
        .expect("the binary runs");
    assert!(!output.status.success());
    assert!(
        !home
            .join("runtime")
            .join("remote")
            .join("credentials.json")
            .exists(),
        "an explicit --token env that found nothing must never write a generated credential"
    );
    assert!(
        !home
            .join("runtime")
            .join("remote")
            .join("runtime.json")
            .exists(),
        "an explicit --token env that found nothing must refuse before recording consent"
    );

    let home = scratch_mango_home("serve-empty-explicit-token-stdin");
    let output = Command::new(binary_path())
        .args(["serve", "--listen", "0", "--token", "stdin"])
        .env("MANGO_HOME", &home)
        // A closed stdin (immediate EOF), not `Stdio::piped()` left
        // unwritten and unclosed: the latter would leave `read_line`
        // blocked forever waiting for input `output()` never sends,
        // deadlocking this test rather than exercising the empty-input
        // refusal.
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");
    assert!(!output.status.success());
    assert!(
        !home
            .join("runtime")
            .join("remote")
            .join("credentials.json")
            .exists(),
        "an explicit --token stdin that found nothing must never write a generated credential"
    );
    assert!(
        !home
            .join("runtime")
            .join("remote")
            .join("runtime.json")
            .exists(),
        "an explicit --token stdin that found nothing must refuse before recording consent"
    );
}

/// A bad `--profile` value says what was wrong with it on stderr, not
/// that the flag is unknown.
#[test]
fn setup_with_an_invalid_profile_says_which_values_it_takes() {
    let home = scratch_mango_home("setup-invalid-profile");
    let output = Command::new(binary_path())
        .args(["setup", "--profile", "everything"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        output.status.code() == Some(1)
            && stderr.contains("--profile takes full, readonly, or none, not \"everything\".")
            && !stderr.contains("unrecognised argument"),
        "expected exit 1 naming the profile choices | received: {:?} {stderr:?}",
        output.status.code()
    );
    assert!(
        output.stdout.is_empty(),
        "expected empty stdout | received: {:?}",
        String::from_utf8_lossy(&output.stdout)
    );
}

/// `setup --profile` writes a real answer non-interactively and exits `0`.
#[test]
fn setup_writes_a_profile_and_exits_zero() {
    let home = scratch_mango_home("setup-writes");
    let output = Command::new(binary_path())
        .args(["setup", "--slot", "remote", "--profile", "readonly"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    assert!(output.status.success());
    let written = std::fs::read_to_string(home.join("runtime").join("remote").join("runtime.json"))
        .expect("setup wrote runtime.json");
    assert!(written.contains("\"readonly\""));
}

/// A never-before-answered `remote` slot is the "invocation is consent"
/// case — but only once the invocation actually has something to grant
/// consent *for*. `connect` with no usable pairing token anywhere must
/// refuse over the missing token, not silently record a `full` grant on a
/// slot that, in the end, never connected to anything: token resolution
/// has to run before consent, not after, or a `pending` slot is
/// permanently converted by an invocation that failed regardless.
#[test]
fn connect_with_no_token_on_a_fresh_slot_refuses_without_recording_consent() {
    let home = scratch_mango_home("connect-no-token-fresh-slot");
    let output = Command::new(binary_path())
        .args(["connect", "--hub", "wss://hub.example"])
        .env("MANGO_HOME", &home)
        .env_remove("MANGOSTUDIO_RUNTIME_TOKEN")
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");

    assert!(!output.status.success());
    let stderr = String::from_utf8(output.stderr).unwrap().to_lowercase();
    assert!(
        stderr.contains("no pairing token"),
        "a missing token must be the refusal reason, not a consent gate that never ran: {stderr:?}"
    );
    assert!(
        !stderr.contains("runtime setup is pending on this machine"),
        "token resolution runs before consent now, so this refusal must never reach the \
         setup-pending message at all: {stderr:?}"
    );

    let runtime_json = home.join("runtime").join("remote").join("runtime.json");
    assert!(
        !runtime_json.exists(),
        "a token-less connect must never record a grant on a slot it failed to serve at all"
    );
}

/// A `connect` that actually has a token persists it through the same
/// owner-only credentials writer `serve`'s bootstrapped token uses, not
/// only the plaintext `hubUrl` — the write happens before the dial loop
/// ever starts, so this does not need a real hub to answer.
#[test]
fn connect_with_a_token_persists_it_before_dialling() {
    let home = scratch_mango_home("connect-persists-token");
    let mut child = Command::new(binary_path())
        .args(["connect", "--hub", "ws://127.0.0.1:1/"])
        .env("MANGO_HOME", &home)
        .env("MANGOSTUDIO_RUNTIME_TOKEN", "the-pairing-token")
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("the binary runs");

    let credentials = home.join("runtime").join("remote").join("credentials.json");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline && !credentials.exists() {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();

    let written = std::fs::read_to_string(&credentials)
        .expect("connect must persist the pairing token before it ever dials");
    let stored: serde_json::Value = serde_json::from_str(&written).unwrap();
    assert_eq!(stored["pairingToken"], "the-pairing-token");
}

/// A fresh slot's invocation-is-consent grant reports a command the
/// operator can actually run: this crate's own `setup` takes no
/// interactive input, so a bare `mangostudio-runtime setup` only ever
/// answers "setup needs --profile full|readonly|none", a dead end.
#[test]
fn connect_on_a_fresh_slot_reports_a_setup_command_that_actually_works() {
    use std::io::{BufRead as _, BufReader};

    let home = scratch_mango_home("connect-recorded-grant-message");
    let mut child = Command::new(binary_path())
        .args(["connect", "--hub", "ws://127.0.0.1:1/"])
        .env("MANGO_HOME", &home)
        .env("MANGOSTUDIO_RUNTIME_TOKEN", "irrelevant-token")
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("the binary runs");

    let stderr = child.stderr.take().expect("stderr was piped");
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });

    let mut lines = Vec::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::time::Instant::now() < deadline {
        match receiver.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(line) => {
                let found_it = line.contains("recorded full permissions");
                lines.push(line);
                if found_it {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();

    let recorded_line = lines
        .iter()
        .find(|line| line.contains("recorded full permissions"))
        .unwrap_or_else(|| panic!("a fresh slot must report the recorded grant: {lines:?}"));
    assert!(
        recorded_line.contains("--profile"),
        "the reported command must name --profile, or it is the same dead end \
         setup_pending_message was fixed for: {recorded_line:?}"
    );
}

/// A `credentials.json` this build refuses (here a schemaVersion a newer
/// build wrote before a rollback) is not "no pairing token": `connect` must
/// name the refusal and the remedy, and never quote the stored token.
#[test]
fn connect_with_a_refused_credentials_file_prints_the_reason_and_remedy_not_the_token() {
    let home = scratch_mango_home("connect-refused-credentials");
    let remote = home.join("runtime").join("remote");
    std::fs::create_dir_all(&remote).unwrap();
    let secret = "future-pairing-token-marker";
    std::fs::write(
        remote.join("credentials.json"),
        format!(r#"{{"schemaVersion":2,"pairingToken":"{secret}"}}"#),
    )
    .unwrap();

    let output = Command::new(binary_path())
        .args(["connect", "--hub", "wss://hub.example"])
        .env("MANGO_HOME", &home)
        .env_remove("MANGOSTUDIO_RUNTIME_TOKEN")
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");

    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(
        output.status.code() == Some(1),
        "expected exit code: 1 | received: {:?} ({stderr:?})",
        output.status.code()
    );
    for expected in ["schemaVersion 2", "Move it aside"] {
        assert!(
            stderr.contains(expected),
            "expected stderr containing: {expected} | received: {stderr:?}"
        );
    }
    for unexpected in ["no pairing token", secret] {
        assert!(
            !stderr.contains(unexpected),
            "expected stderr without: {unexpected} | received: {stderr:?}"
        );
    }
    assert!(
        !remote.join("runtime.json").exists(),
        "expected no consent recorded for a refused connect | received: runtime.json written"
    );
}

/// `setup --json` answers without a terminal and prints the resulting
/// health report, which `health --json` and `doctor` then agree with.
#[test]
fn setup_json_reports_the_answer_that_health_and_doctor_then_read() {
    let home = scratch_mango_home("setup-json");
    let setup = Command::new(binary_path())
        .args(["setup", "--profile", "readonly", "--yes", "--json"])
        .env("MANGO_HOME", &home)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");
    let stdout = String::from_utf8(setup.stdout).unwrap();
    assert!(
        setup.status.success(),
        "expected setup exit 0 | received: {:?} {}",
        setup.status.code(),
        String::from_utf8_lossy(&setup.stderr)
    );
    let report: serde_json::Value = serde_json::from_str(&stdout)
        .unwrap_or_else(|error| panic!("expected a JSON report | received: {stdout:?} ({error})"));
    assert!(
        report["profile"] == "readonly" && report["setup"]["state"] == "configured",
        "expected profile readonly, setup configured | received: {report}"
    );

    let health = Command::new(binary_path())
        .args(["health", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    let health: serde_json::Value = serde_json::from_slice(&health.stdout).unwrap();
    assert_all_report_stamp(&[
        ("setup --json runtimeVersion", &runtime_version_of(&report)),
        ("health --json runtimeVersion", &runtime_version_of(&health)),
    ]);
    assert!(
        health["slot"] == "host" && health["allow"]["shell"] == false,
        "expected slot host with shell denied | received: {health}"
    );

    let doctor = Command::new(binary_path())
        .arg("doctor")
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    let stdout = String::from_utf8(doctor.stdout).unwrap();
    assert!(
        doctor.status.code() == Some(0) && stdout.contains("ok  Consent"),
        "expected doctor exit 0 with an ok Consent line | received: {:?} {stdout:?}",
        doctor.status.code()
    );
}

/// `health` prints the version its caller handed it on a line of its own, and
/// `doctor --json` embeds the same health report: two reads apart from the
/// `runtimeVersion` that `setup --json` and `health --json` carry.
#[test]
fn health_text_and_doctor_json_report_the_stamped_version() {
    let home = scratch_mango_home("health-doctor-version");
    let setup = Command::new(binary_path())
        .args(["setup", "--profile", "readonly", "--yes"])
        .env("MANGO_HOME", &home)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");
    assert!(setup.status.success());

    let health = Command::new(binary_path())
        .arg("health")
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    let stdout = String::from_utf8(health.stdout).expect("utf8 stdout");
    let version_line = stdout
        .lines()
        .find_map(|line| line.strip_prefix("version "))
        .map_or("<no version line>", str::trim);

    let doctor = Command::new(binary_path())
        .args(["doctor", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");
    let doctor: serde_json::Value = serde_json::from_slice(&doctor.stdout).unwrap();
    assert_all_report_stamp(&[
        ("health version line", version_line),
        (
            "doctor --json health.runtimeVersion",
            &runtime_version_of(&doctor["health"]),
        ),
    ]);
}

/// The first `serve` or `connect` on a fresh remote slot records its own
/// consent, and with it the release that was running. That record is what a
/// later `doctor` compares against, so it must carry the stamp.
#[test]
fn serve_and_connect_record_the_stamped_version_with_their_first_consent() {
    let cases: [(&str, &[&str]); 2] = [
        ("serve", &["serve", "--listen", "0"]),
        ("connect", &["connect", "--hub", "ws://127.0.0.1:1/"]),
    ];
    let mut recorded = Vec::new();
    for (command, args) in cases {
        let home = scratch_mango_home(&format!("consent-version-{command}"));
        let mut child = Command::new(binary_path())
            .args(args)
            .env("MANGO_HOME", &home)
            .env("MANGOSTUDIO_RUNTIME_TOKEN", "the-pairing-token")
            .env_remove("MANGOSTUDIO_RUNTIME_SERVE_TOKEN")
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("the binary runs");

        let config = home.join("runtime").join("remote").join("runtime.json");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while std::time::Instant::now() < deadline && !config.exists() {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();

        let written = std::fs::read_to_string(&config).unwrap_or_else(|error| {
            panic!(
                "expected {command} to record consent in {} | received: {error}",
                config.display()
            )
        });
        let stored: serde_json::Value = serde_json::from_str(&written).unwrap();
        recorded.push((
            format!("{command} consent-recorded version"),
            stored["version"].as_str().unwrap_or("<missing>").to_owned(),
        ));
    }
    let recorded: Vec<(&str, &str)> = recorded
        .iter()
        .map(|(site, version)| (site.as_str(), version.as_str()))
        .collect();
    assert_all_report_stamp(&recorded);
}

/// A slot an installer armed `pending` fails `doctor` on Consent, and the
/// fix doctor prints, run as printed (with a profile picked for its
/// placeholder), actually clears it.
#[test]
fn doctor_consent_pending_fix_round_trips_to_a_passing_doctor() {
    let home = scratch_mango_home("doctor-consent-round-trip");
    let host = home.join("runtime").join("host");
    std::fs::create_dir_all(&host).unwrap();
    std::fs::write(
        host.join("runtime.json"),
        br#"{"schemaVersion":1,"slot":"host","setup":{"state":"pending","at":"2024-01-01T00:00:00.000Z","by":"install"}}"#,
    )
    .unwrap();

    let doctor = |home: &std::path::Path| {
        let output = Command::new(binary_path())
            .args(["doctor", "--json"])
            .env("MANGO_HOME", home)
            .stdin(std::process::Stdio::null())
            .output()
            .expect("the binary runs");
        let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let consent = body["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|finding| finding["title"] == "Consent")
            .cloned()
            .unwrap_or_else(|| panic!("expected a Consent finding | received: {body}"));
        (output.status.code(), consent)
    };

    let (code, consent) = doctor(&home);
    assert!(
        code == Some(1) && consent["severity"] == "fail",
        "expected doctor exit 1 with a failing Consent | received: {code:?} {consent}"
    );
    let fix = consent["fix"].as_str().unwrap_or_default().to_owned();
    assert!(
        fix.contains("--profile <full|readonly|none>"),
        "expected a fix that names --profile (setup cannot prompt) | received: {fix:?}"
    );
    let fix = fix.replace("<full|readonly|none>", "readonly");
    let mut words = fix.split_whitespace();
    assert!(
        words.next() == Some("mangostudio-runtime"),
        "expected the fix to start with the binary name | received: {fix:?}"
    );
    let applied = Command::new(binary_path())
        .args(words)
        .env("MANGO_HOME", &home)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");
    assert!(
        applied.status.success(),
        "expected the printed fix {fix:?} to succeed | received: {:?} {}",
        applied.status.code(),
        String::from_utf8_lossy(&applied.stderr)
    );

    let (code, consent) = doctor(&home);
    assert!(
        code == Some(0) && consent["severity"] == "ok",
        "expected doctor exit 0 with an ok Consent after the fix | received: {code:?} {consent}"
    );
}

/// A `--stdio` launch the consent gate refuses exits non-zero with the
/// setup-pending signature on stderr and not one byte on stdout: a hub
/// decoding stdout as frames must see nothing to decode.
#[test]
fn a_refused_stdio_launch_keeps_stdout_byte_empty() {
    let home = scratch_mango_home("stdio-refused-stdout");
    let host = home.join("runtime").join("host");
    std::fs::create_dir_all(&host).unwrap();
    std::fs::write(
        host.join("runtime.json"),
        br#"{"schemaVersion":1,"slot":"host","setup":{"state":"pending","at":"2024-01-01T00:00:00.000Z","by":"install"}}"#,
    )
    .unwrap();
    let output = Command::new(binary_path())
        .arg("--stdio")
        .env("MANGO_HOME", &home)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("the binary runs");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.code() == Some(1)
            && stderr.contains("runtime setup is pending on this machine"),
        "expected exit 1 with the setup-pending signature | received: {:?} {stderr:?}",
        output.status.code()
    );
    assert!(
        output.stdout.is_empty(),
        "expected zero stdout bytes | received: {:?}",
        String::from_utf8_lossy(&output.stdout)
    );
}

/// Garbage on stdin gets the runtime's own hello, then a PROTOCOL_ERROR
/// close naming the refusal, exit 1, and the same reason on stderr.
#[test]
fn garbage_on_stdio_closes_with_protocol_error_and_exits_one() {
    use std::io::Write as _;

    let home = scratch_mango_home("stdio-garbage");
    let mut child = Command::new(binary_path())
        .arg("--stdio")
        .env("MANGO_HOME", &home)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("the binary runs");
    // Held open until the child exits, so the close comes from the garbage,
    // not from end of input.
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(b"this is not json\n").unwrap();
    let output = child.wait_with_output().unwrap();
    drop(stdin);

    let frames: Vec<serde_json::Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).expect("every stdout line is a frame"))
        .collect();
    let types: Vec<&str> = frames
        .iter()
        .map(|frame| frame["type"].as_str().unwrap_or("?"))
        .collect();
    assert!(
        types == ["hello", "close"],
        "expected frames: [hello, close] | received: {types:?}"
    );
    let close = &frames[1];
    assert!(
        close["code"] == 4400
            && close["reason"]
                .as_str()
                .is_some_and(|r| r.contains("invalid-json")),
        "expected close 4400 (PROTOCOL_ERROR) naming invalid-json | received: {close}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.code() == Some(1)
            && stderr.contains("session closed with 4400: invalid-json"),
        "expected exit 1 with the close reason on stderr | received: {:?} {stderr:?}",
        output.status.code()
    );
}

/// A damaged line is a hole in the receipt, so `audit` counts it on stderr instead of hiding it,
/// and `--json` still prints one array of the records it could read.
#[test]
fn audit_says_how_many_lines_it_could_not_read() {
    let home = scratch_mango_home("audit-unreadable-lines");
    let slot = home.join("runtime").join("remote");
    std::fs::create_dir_all(&slot).unwrap();
    let record = |method: &str| {
        serde_json::json!({
            "ts": "2026-09-21T10:59:59Z", "method": method, "hub": "ada@desk",
            "outcome": "ok", "durationMs": 1
        })
        .to_string()
    };
    let mut log = Vec::new();
    // Two records an older runtime joined, the empty line that left behind, and torn bytes.
    log.extend(format!("{}{}\n\n", record("fs.read"), record("fs.list")).bytes());
    log.extend(b"\xff\xfe{\n");
    log.extend(format!("{}\n", record("git.exec")).bytes());
    std::fs::write(slot.join("audit.log"), log).unwrap();

    let output = Command::new(binary_path())
        .args(["audit", "--slot", "remote", "--json"])
        .env("MANGO_HOME", &home)
        .output()
        .expect("the binary runs");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("skipped 2 audit line(s) that could not be read"),
        "expected stderr to count 2 unreadable lines | received: {stderr:?}, stdout {stdout:?}"
    );
    let records: serde_json::Value = serde_json::from_str(&stdout)
        .unwrap_or_else(|error| panic!("expected a JSON array on stdout | {error}: {stdout:?}"));
    assert_eq!(
        records.as_array().map(|records| records
            .iter()
            .map(|record| record["method"].clone())
            .collect::<Vec<_>>()),
        Some(vec![serde_json::json!("git.exec")]),
        "expected only the readable record on stdout | received: {stdout}"
    );
}
