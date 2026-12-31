//! Per-user systemd or launchd operation for a paired remote runtime.

#[cfg(unix)]
use std::fs::{self, OpenOptions};
use std::io;
#[cfg(unix)]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::super::{ServiceAction, ServiceMode};
#[cfg(unix)]
use crate::runtime_home::home_dir;
use crate::runtime_home::{
    RuntimeSlot, read_runtime_slot_config, read_runtime_slot_credentials, slot_current_binary_path,
};

// Pure text handling, compiled off Windows only so its tests run on every host.
#[cfg(any(windows, test))]
mod powershell_output;
#[cfg(test)]
mod process_lifetime_test_receipt;
mod scheduled_task;

#[cfg(target_os = "linux")]
const UNIT: &str = "mangostudio-runtime.service";
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
const LABEL: &str = "com.mangostudio.runtime";
#[cfg(unix)]
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the manager lets a stopping runtime finish before it kills it.
#[cfg(unix)]
const STOP_GRACE: Duration = Duration::from_secs(30);
/// For a command that returns only once the runtime has ended. It outlasts [`STOP_GRACE`], so a
/// runtime that uses all of it is not reported as timed out.
#[cfg(unix)]
const STOP_COMMAND_TIMEOUT: Duration = STOP_GRACE.saturating_add(Duration::from_secs(15));
/// Waits between looks at a job that is stopping: quick at first, then
/// [`LAUNCHD_RETRY_DELAY`]. `bootout` returns at once, so together they last
/// [`STOP_COMMAND_TIMEOUT`].
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn launchd_retry_delays() -> impl Iterator<Item = Duration> {
    let quick = [250, 500, 1000].map(Duration::from_millis);
    let rest = STOP_COMMAND_TIMEOUT.saturating_sub(quick.iter().sum());
    let steady = rest.as_millis().div_ceil(LAUNCHD_RETRY_DELAY.as_millis()) as usize;
    quick
        .into_iter()
        .chain(std::iter::repeat_n(LAUNCHD_RETRY_DELAY, steady))
}
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
const LAUNCHD_RETRY_DELAY: Duration = Duration::from_secs(2);
/// `launchctl` exit codes for a job that is exiting: 5 is EIO, 37 is "operation already in
/// progress".
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
const LAUNCHD_TRANSIENT_EXIT_CODES: [i32; 2] = [5, 37];

/// Waits for a service manager command, killing and reaping it once `timeout` has passed.
/// `describe` names the command in that failure.
///
/// Usage: `wait_bounded(&mut child, COMMAND_TIMEOUT, || "systemctl --user stop".to_owned())?`.
fn wait_bounded(
    child: &mut Child,
    timeout: Duration,
    describe: impl FnOnce() -> String,
) -> io::Result<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            child.kill()?;
            let _ = child.wait();
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("{} exceeded {timeout:?}", describe()),
            ));
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// What a service manager command answered. `code` is `None` when a signal ended it.
#[cfg(unix)]
struct ExecOutput {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

#[cfg(unix)]
impl ExecOutput {
    fn success(&self) -> bool {
        self.code == Some(0)
    }
}

#[cfg(unix)]
trait Exec {
    /// Runs `program`, killing it once `timeout` has passed.
    fn run_within(&self, timeout: Duration, program: &str, args: &[&str])
    -> io::Result<ExecOutput>;

    fn run(&self, program: &str, args: &[&str]) -> io::Result<ExecOutput> {
        self.run_within(COMMAND_TIMEOUT, program, args)
    }

    #[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
    fn sleep(&self, delay: Duration) {
        thread::sleep(delay);
    }
}

#[cfg(unix)]
struct ProcessExec;

/// Reads a child's pipe on its own thread, so a chatty command cannot fill it and stall.
#[cfg(unix)]
fn drain_pipe(
    pipe: Option<impl io::Read + Send + 'static>,
) -> thread::JoinHandle<io::Result<String>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            pipe.read_to_end(&mut bytes)?;
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
}

#[cfg(unix)]
impl Exec for ProcessExec {
    fn run_within(
        &self,
        timeout: Duration,
        program: &str,
        args: &[&str],
    ) -> io::Result<ExecOutput> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let stdout = drain_pipe(child.stdout.take());
        let stderr = drain_pipe(child.stderr.take());
        let status = wait_bounded(&mut child, timeout, || format!("{program} {args:?}"))?;
        let collect = |reader: thread::JoinHandle<io::Result<String>>| {
            reader
                .join()
                .map_err(|_| io::Error::other(format!("{program} output reader panicked")))?
        };
        Ok(ExecOutput {
            code: status.code(),
            stdout: collect(stdout)?,
            stderr: collect(stderr)?,
        })
    }
}

#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn launchd_plist_path(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents")
        .join(format!("{LABEL}.plist"))
}

#[cfg(target_os = "linux")]
fn unit_path(home: &Path) -> PathBuf {
    home.join(".config/systemd/user").join(UNIT)
}

fn configured_mode(requested: Option<ServiceMode>, home: &Path) -> io::Result<ServiceMode> {
    let config = read_runtime_slot_config(RuntimeSlot::Remote, home);
    if let Some(error) = config.error {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("remote runtime config is unusable: {error}; run setup --slot remote"),
        ));
    }
    if let Some(mode) = requested {
        return Ok(mode);
    }
    match (
        config.stored_string("hubUrl").is_some(),
        config.stored_string("serveListen").is_some(),
    ) {
        (true, false) => Ok(ServiceMode::Connect),
        (false, true) => Ok(ServiceMode::Serve),
        (true, true) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "both connect and serve are configured; expected --mode connect or --mode serve",
        )),
        (false, false) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "neither connect nor serve is configured; expected one configured mode",
        )),
    }
}

/// The mode an installed systemd unit or launchd plist runs, read from
/// its command line: `ExecStart=… connect|serve`, or the last
/// `<string>connect|serve</string>` argument.
///
/// Usage: `mode_from_unit_body("ExecStart=/x/mangostudio-runtime serve\n")`
/// is `Some(ServiceMode::Serve)`.
#[cfg(unix)]
fn mode_from_unit_body(body: &str) -> Option<ServiceMode> {
    let exec_start = body
        .lines()
        .find_map(|line| line.strip_prefix("ExecStart="))
        .map(str::trim);
    if let Some(exec_start) = exec_start {
        if exec_start.ends_with(" connect") {
            return Some(ServiceMode::Connect);
        }
        if exec_start.ends_with(" serve") {
            return Some(ServiceMode::Serve);
        }
    }
    let connect = body.rfind("<string>connect</string>");
    let serve = body.rfind("<string>serve</string>");
    match (connect, serve) {
        (Some(connect), Some(serve)) if connect > serve => Some(ServiceMode::Connect),
        (Some(_), None) => Some(ServiceMode::Connect),
        (_, Some(_)) => Some(ServiceMode::Serve),
        (None, None) => None,
    }
}

/// Adds the shared `RuntimeServiceStatusSchema`'s required `mode` to a
/// status report: the installed unit's own mode when it names one, else
/// what the slot's config implies, else `null`.
fn with_mode(mut status: Value, unit_mode: Option<ServiceMode>, home: &Path) -> Value {
    let mode = unit_mode.or_else(|| configured_mode(None, home).ok());
    status["mode"] = mode.map_or(Value::Null, |mode| json!(mode.as_str()));
    status
}

fn check_install(mode: ServiceMode, home: &Path) -> io::Result<PathBuf> {
    let config = read_runtime_slot_config(RuntimeSlot::Remote, home);
    if let Some(error) = config.error {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("remote runtime config is unusable: {error}"),
        ));
    }
    if config
        .stored
        .as_ref()
        .and_then(|value| value.pointer("/setup/state"))
        .and_then(Value::as_str)
        != Some("configured")
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "remote runtime setup is pending; run mangostudio-runtime setup --slot remote",
        ));
    }
    let field = match mode {
        ServiceMode::Connect => "hubUrl",
        ServiceMode::Serve => "serveListen",
    };
    if config.stored_string(field).is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{mode:?} is not configured; expected {field} in remote runtime config"),
        ));
    }
    // A refused file (a schemaVersion this build does not speak, or one it
    // cannot read) names its own reason and the one remedy, pointing at the
    // command that writes credentials.json; `service install` never does.
    // Mirrors `assertServicePreconditions`' `credentialsUnusableMessage`.
    if let Some(reason) = crate::runtime_home::credentials_refusal(RuntimeSlot::Remote, home) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "{reason} Move it aside, then run \"mangostudio-runtime {}\"; it will write a \
                 fresh credentials.json in its place.",
                mode.as_str()
            ),
        ));
    }
    let credentials = read_runtime_slot_credentials(RuntimeSlot::Remote, home);
    if let Some(error) = credentials.error {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("remote credentials are unusable: {error}"),
        ));
    }
    let (credential, remedy) = match mode {
        ServiceMode::Connect => ("pairingToken", "run connect once with its token"),
        // `serve` never writes down a token it was given, so only a run that generates one helps.
        ServiceMode::Serve => (
            "serveToken",
            "run serve once without --token and without MANGOSTUDIO_RUNTIME_SERVE_TOKEN, so it \
             generates a token and stores it; a token passed to serve is never stored",
        ),
    };
    if credentials.stored_string(credential).is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} needs {credential}; {remedy}", mode.as_str()),
        ));
    }
    let binary = slot_current_binary_path(RuntimeSlot::Remote, home);
    if !binary.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!(
                "no runtime binary at {}; expected mangostudio-runtime install --slot remote first",
                binary.display()
            ),
        ));
    }
    #[cfg(windows)]
    if crate::slot_publish::read_slot_current(&crate::runtime_home::slot_dir(
        RuntimeSlot::Remote,
        home,
    ))?
    .is_none()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "{} has no valid current version; expected a published runtime shim",
                binary.display()
            ),
        ));
    }
    Ok(binary)
}

/// One word of a unit setting. systemd reads `%%` as one `%`. `$` stays as it is: systemd expands
/// it only in the arguments after the program, not in the program path or in `Environment=`.
#[cfg(any(target_os = "linux", all(test, target_os = "macos")))]
fn quote_systemd_word(value: &str) -> String {
    let escaped = value.replace('%', "%%");
    if escaped
        .chars()
        .any(|char| char.is_whitespace() || matches!(char, '"' | '\'' | '\\'))
    {
        format!("\"{}\"", escaped.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        escaped
    }
}

#[cfg(any(target_os = "linux", all(test, target_os = "macos")))]
fn render_systemd(binary: &Path, home: &Path, mode: ServiceMode) -> String {
    format!(
        "[Unit]\nDescription=MangoStudio runtime ({})\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nEnvironment={}\nExecStart={} {}\nRestart=on-failure\nRestartSec=5\nKillMode=mixed\nTimeoutStopSec={}s\n\n[Install]\nWantedBy=default.target\n",
        mode.as_str(),
        quote_systemd_word(&format!("MANGO_HOME={}", home.to_string_lossy())),
        quote_systemd_word(&binary.to_string_lossy()),
        mode.as_str(),
        STOP_GRACE.as_secs()
    )
}

#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn render_launchd(binary: &Path, home: &Path, mode: ServiceMode) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>Label</key><string>{LABEL}</string><key>EnvironmentVariables</key><dict><key>MANGO_HOME</key><string>{}</string></dict><key>ProgramArguments</key><array><string>{}</string><string>{}</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ExitTimeOut</key><integer>{}</integer></dict></plist>\n",
        xml_escape(&home.to_string_lossy()),
        xml_escape(&binary.to_string_lossy()),
        mode.as_str(),
        STOP_GRACE.as_secs()
    )
}

#[cfg(unix)]
fn write_unit(path: &Path, body: &str) -> io::Result<()> {
    fs::create_dir_all(path.parent().expect("unit has parent"))?;
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)?;
    file.write_all(body.as_bytes())?;
    file.sync_all()?;
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(())
}

/// The failure of a manager command, with what the manager said.
#[cfg(unix)]
fn command_failure(program: &str, args: &[&str], output: &ExecOutput) -> io::Error {
    let code = output
        .code
        .map_or_else(|| "signal".to_owned(), |code| format!("exit {code}"));
    let said = [&output.stderr, &output.stdout]
        .into_iter()
        .map(|text| text.trim())
        .find(|text| !text.is_empty())
        .map_or_else(String::new, |text| format!(": {text}"));
    io::Error::other(format!(
        "{program} {args:?} failed ({code}); expected a working per-user service manager{said}"
    ))
}

#[cfg(unix)]
fn require_within(
    exec: &impl Exec,
    timeout: Duration,
    program: &str,
    args: &[&str],
) -> io::Result<()> {
    let output = exec.run_within(timeout, program, args)?;
    if output.success() {
        Ok(())
    } else {
        Err(command_failure(program, args, &output))
    }
}

#[cfg(unix)]
fn require(exec: &impl Exec, program: &str, args: &[&str]) -> io::Result<()> {
    require_within(exec, COMMAND_TIMEOUT, program, args)
}

/// What to tell the operator when `loginctl enable-linger` did not work.
#[cfg(target_os = "linux")]
fn linger_warning(result: &io::Result<ExecOutput>) -> Option<String> {
    let said = match result {
        Ok(output) if output.success() => return None,
        Ok(output) => output.stderr.trim().to_owned(),
        Err(error) => error.to_string(),
    };
    let needs_root = [
        "Access denied",
        "not authorized",
        "Interactive authentication required",
    ]
    .iter()
    .any(|marker| said.contains(marker));
    Some(if needs_root {
        "linger was not enabled (needs root). Run:\n  sudo loginctl enable-linger $USER".to_owned()
    } else {
        format!("could not enable user lingering; the service may stop at logout: {said}")
    })
}

/// Whether linger is on for the current user, or `None` when `loginctl` cannot say.
#[cfg(target_os = "linux")]
fn linger_enabled(exec: &impl Exec) -> Option<bool> {
    let uid = exec.run("id", &["-u"]).ok().filter(ExecOutput::success)?;
    let shown = exec
        .run(
            "loginctl",
            &["show-user", uid.stdout.trim(), "-p", "Linger"],
        )
        .ok()
        .filter(ExecOutput::success)?;
    Some(shown.stdout.contains("Linger=yes"))
}

/// Whether launchd still has the job in its domain, running or on its way out.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn launchd_job_loaded(exec: &impl Exec, target: &str) -> io::Result<bool> {
    Ok(exec.run("launchctl", &["print", target])?.success())
}

/// Takes the job out of its domain and waits until it is gone: `bootout` returns while the runtime
/// is still stopping. A failed `bootout` only counts while the job is still there, and not at all
/// for one that was already on its way out.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn stop_launchd(exec: &impl Exec, target: &str) -> io::Result<()> {
    let args = ["bootout", target];
    let result = exec.run_within(STOP_COMMAND_TIMEOUT, "launchctl", &args)?;
    if !launchd_job_loaded(exec, target)? {
        return Ok(());
    }
    let exiting = result.success()
        || result
            .code
            .is_some_and(|code| LAUNCHD_TRANSIENT_EXIT_CODES.contains(&code));
    if !exiting {
        return Err(command_failure("launchctl", &args, &result));
    }
    for delay in launchd_retry_delays() {
        exec.sleep(delay);
        if !launchd_job_loaded(exec, target)? {
            return Ok(());
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        format!(
            "launchctl still lists {target} {} s after bootout; expected it to have stopped",
            STOP_COMMAND_TIMEOUT.as_secs()
        ),
    ))
}

/// Starts the job, ending a running one first, so a runtime that uses all of [`STOP_GRACE`] still
/// fits.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn restart_launchd(exec: &impl Exec, target: &str) -> io::Result<()> {
    let args = ["kickstart", "-k", target];
    require_within(exec, STOP_COMMAND_TIMEOUT, "launchctl", &args)
}

#[cfg(target_os = "linux")]
fn operate(
    action: ServiceAction,
    mode: Option<ServiceMode>,
    force: bool,
    home: &Path,
    account_home: &Path,
    exec: &impl Exec,
) -> io::Result<Value> {
    let path = unit_path(account_home);
    let installed = path.is_file();
    // Exists while a running service may still be on the unit this one replaced. systemd ignores
    // the suffix.
    let restart_due = path.with_extension("service.restart-due");
    match action {
        ServiceAction::Install => {
            let mode = configured_mode(mode, home)?;
            let binary = check_install(mode, home)?;
            require(exec, "systemctl", &["--user", "show-environment"])?;
            let body = render_systemd(&binary, home, mode);
            if installed && fs::read_to_string(&path).ok().as_deref() != Some(body.as_str()) {
                // Written before the unit, so an install that stops anywhere after it is
                // finished by the next one, which finds the unit's text already in place.
                write_unit(&restart_due, "")?;
            }
            write_unit(&path, &body)?;
            require(exec, "systemctl", &["--user", "daemon-reload"])?;
            if restart_due.is_file() {
                // `enable --now` leaves a running service on the unit it was started from.
                // `restart` also starts a stopped one.
                require(exec, "systemctl", &["--user", "enable", UNIT])?;
                require(
                    exec,
                    "systemctl",
                    &["--user", "--no-block", "restart", UNIT],
                )?;
                fs::remove_file(&restart_due)?;
            } else {
                require(exec, "systemctl", &["--user", "enable", "--now", UNIT])?;
            }
            if let Some(warning) = linger_warning(&exec.run("loginctl", &["enable-linger"])) {
                eprintln!("mangostudio-runtime: {warning}");
            }
        }
        ServiceAction::Uninstall => {
            if installed {
                require(exec, "systemctl", &["--user", "disable", UNIT])?;
                require(exec, "systemctl", &["--user", "--no-block", "stop", UNIT])?;
                fs::remove_file(&path)?;
                let _ = fs::remove_file(&restart_due);
                require(exec, "systemctl", &["--user", "daemon-reload"])?;
            }
        }
        ServiceAction::Status => {
            let body = fs::read_to_string(&path).unwrap_or_default();
            let unit_mode = mode_from_unit_body(&body);
            let bus = exec.run("systemctl", &["--user", "show-environment"]);
            match bus.map(|output| output.success()) {
                Err(_) => {
                    return Ok(with_mode(
                        json!({"schemaVersion":1,"platform":"unsupported","unitName":UNIT,"installed":false,"enabled":false,"running":false,"error":"systemd is not available","errorCode":"no-systemd"}),
                        unit_mode,
                        home,
                    ));
                }
                Ok(false) => {
                    return Ok(with_mode(
                        json!({"schemaVersion":1,"platform":"linux","unitName":UNIT,"installed":false,"enabled":false,"running":false,"error":"no session bus","errorCode":"no-session-bus"}),
                        unit_mode,
                        home,
                    ));
                }
                Ok(true) => {}
            }
            let enabled = installed
                && exec
                    .run("systemctl", &["--user", "is-enabled", UNIT])
                    .is_ok_and(|output| output.success());
            let running = installed
                && exec
                    .run("systemctl", &["--user", "is-active", UNIT])
                    .is_ok_and(|output| output.success());
            let current = slot_current_binary_path(RuntimeSlot::Remote, home);
            let mut status = json!({"schemaVersion":1,"platform":"linux","unitName":UNIT,"installed":installed,"enabled":enabled,"running":running,"execUsesCurrent":body.contains(&quote_systemd_word(&current.to_string_lossy())),"currentBinaryPresent":current.is_file(),"manager":{"unitPath":path}});
            if let Some(linger) = linger_enabled(exec) {
                status["linger"] = json!(linger);
            }
            return Ok(with_mode(status, unit_mode, home));
        }
        ServiceAction::Start => require(exec, "systemctl", &["--user", "start", UNIT])?,
        ServiceAction::Stop if force => {
            // The stop job comes first: a runtime killed with none pending counts as a failure,
            // and `Restart=on-failure` starts it again.
            require(exec, "systemctl", &["--user", "--no-block", "stop", UNIT])?;
            let killed = exec.run("systemctl", &["--user", "kill", "--signal=SIGKILL", UNIT])?;
            if !killed.success() {
                // Nothing was left to signal, or the signal was refused. A blocking stop returns
                // only once the unit is down, which covers both.
                require_within(
                    exec,
                    STOP_COMMAND_TIMEOUT,
                    "systemctl",
                    &["--user", "stop", UNIT],
                )?;
            }
        }
        ServiceAction::Stop => require_within(
            exec,
            STOP_COMMAND_TIMEOUT,
            "systemctl",
            &["--user", "stop", UNIT],
        )?,
        ServiceAction::Restart => require(
            exec,
            "systemctl",
            &["--user", "--no-block", "restart", UNIT],
        )?,
    }
    Ok(json!({"ok":true}))
}

#[cfg(target_os = "macos")]
fn operate(
    action: ServiceAction,
    mode: Option<ServiceMode>,
    force: bool,
    home: &Path,
    account_home: &Path,
    exec: &impl Exec,
) -> io::Result<Value> {
    operate_launchd(action, mode, force, home, account_home, exec)
}

/// The launchd verbs. Also built for Linux tests, so they run without a Mac.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
fn operate_launchd(
    action: ServiceAction,
    mode: Option<ServiceMode>,
    force: bool,
    home: &Path,
    account_home: &Path,
    exec: &impl Exec,
) -> io::Result<Value> {
    let path = launchd_plist_path(account_home);
    let id = exec.run("id", &["-u"])?;
    let uid = id.stdout.trim();
    if !id.success() || uid.parse::<u32>().is_err() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("id -u returned {uid:?}; expected a numeric user ID"),
        ));
    }
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{LABEL}");
    let path_text = path.to_string_lossy();
    match action {
        ServiceAction::Install => {
            let mode = configured_mode(mode, home)?;
            let binary = check_install(mode, home)?;
            write_unit(&path, &render_launchd(&binary, home, mode))?;
            stop_launchd(exec, &target)?;
            require(exec, "launchctl", &["bootstrap", &domain, &path_text])?;
        }
        ServiceAction::Uninstall => {
            stop_launchd(exec, &target)?;
            if path.is_file() {
                fs::remove_file(&path)?;
            }
        }
        ServiceAction::Status => {
            let installed = path.is_file();
            let running = installed
                && exec
                    .run("launchctl", &["print", &target])
                    .is_ok_and(|output| {
                        output.success() && output.stdout.contains("state = running")
                    });
            let current = slot_current_binary_path(RuntimeSlot::Remote, home);
            let body = fs::read_to_string(&path).unwrap_or_default();
            let current_xml = xml_escape(&current.to_string_lossy());
            return Ok(with_mode(
                json!({"schemaVersion":1,"platform":"darwin","unitName":LABEL,"installed":installed,"enabled":installed,"running":running,"execUsesCurrent":body.contains(&current_xml),"currentBinaryPresent":current.is_file(),"manager":{"unitPath":path}}),
                mode_from_unit_body(&body),
                home,
            ));
        }
        ServiceAction::Start | ServiceAction::Restart => {
            // A loaded job cannot be loaded again. Loading a job starts it (`RunAtLoad`). A `kickstart -k` on top would be held back
            // for launchd's throttle interval.
            if !launchd_job_loaded(exec, &target)? {
                require(exec, "launchctl", &["bootstrap", &domain, &path_text])?;
            } else if action == ServiceAction::Restart {
                restart_launchd(exec, &target)?;
            } else {
                require(exec, "launchctl", &["kickstart", &target])?;
            }
        }
        ServiceAction::Stop => {
            if force {
                // The exit code is not checked: a job that is not running or not loaded has
                // nothing to kill. The bootout below is what keeps it stopped, since `KeepAlive`
                // revives a killed job that is still in the domain.
                exec.run("launchctl", &["kill", "SIGKILL", &target])?;
            }
            stop_launchd(exec, &target)?;
        }
    }
    Ok(json!({"ok":true}))
}

/// Runs one service verb against systemd on Linux or launchd on macOS.
///
/// Unlike the Windows Scheduled Task path, `stop`, `restart` and `uninstall` do not first wait
/// for an active slot update. The asymmetry is intentional: systemd and launchd send SIGTERM
/// before any kill (systemd waits `TimeoutStopSec=30s`), while `Stop-ScheduledTask` ends the
/// task without a shutdown signal. An update the stop interrupts before its commit leaves only a
/// staged binary, which the next update's `begin` sweeps.
///
/// Usage: `run(ServiceAction::Stop, None, false, &mango_home)`.
#[cfg(unix)]
pub(super) fn run(
    action: ServiceAction,
    mode: Option<ServiceMode>,
    force: bool,
    home: &Path,
) -> io::Result<Value> {
    let account_home = home_dir()?;
    operate(action, mode, force, home, &account_home, &ProcessExec)
}

#[cfg(windows)]
pub(super) fn run(
    action: ServiceAction,
    mode: Option<ServiceMode>,
    force: bool,
    home: &Path,
) -> io::Result<Value> {
    windows::operate(action, mode, force, home, &windows::ProcessExec)
}

#[cfg(windows)]
mod windows {
    use super::scheduled_task::{
        KILL_GRACE, RUNNER_START_ALLOWANCE, SlotProcesses, TASK, TREE_PASS_ALLOWANCE,
        absent_task_script, capture_waiting, verb_script,
    };
    use super::*;
    use crate::powershell::ps_quote;
    use crate::runtime_home::lock::is_windows_access_denied;
    use crate::runtime_home::slot_dir;
    use crate::slot_update_lock::SlotUpdateLock;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    const MANAGER_TIMEOUT: Duration = Duration::from_secs(30);
    const UPDATE_SETTLE: Duration = Duration::from_secs(25);
    /// PowerShell startup (about 1 s) and the verb run after the termination
    /// (`Start-` or `Unregister-ScheduledTask`, under 1 s): what the script costs
    /// outside its `$deadline`.
    const SCRIPT_OVERHEAD: Duration = Duration::from_secs(3);
    /// What the process timeout reserves after the script's wait. The script is
    /// started `remaining` before the timeout and sets `$deadline = start + wait`,
    /// where `wait = remaining - VERB_MARGIN`. Past `$deadline` it can still spend
    /// `KILL_GRACE` (the loop's end is the first kill plus the grace, and no pass
    /// starts after it) plus `TREE_PASS_ALLOWANCE` (orphan capture, first pass, last
    /// pass), so it throws its survivor list at most `KILL_GRACE +
    /// TREE_PASS_ALLOWANCE` = 3.5 s after `$deadline`, then runs the verb above.
    /// That, with startup, must be strictly below the margin: 1 s startup + 3.5 s +
    /// 1 s verb = 5.5 s < 6.5 s. Otherwise the process timeout fires first and the
    /// operator gets a bare `TimedOut` instead of the survivors, with the task still
    /// registered on `uninstall`.
    const VERB_MARGIN: Duration = SCRIPT_OVERHEAD
        .saturating_add(KILL_GRACE)
        .saturating_add(TREE_PASS_ALLOWANCE);

    /// Executes a PowerShell script without interpolating it into a shell command line.
    /// Usage: `ProcessExec.run("Write-Output 'ready'")`.
    pub(super) trait Exec {
        fn run(&self, script: &str, timeout: Duration) -> io::Result<(bool, String)>;
    }

    pub(super) struct ProcessExec;

    impl Exec for ProcessExec {
        fn run(&self, script: &str, timeout: Duration) -> io::Result<(bool, String)> {
            use std::os::windows::process::CommandExt as _;

            // `-EncodedCommand` with a piped stderr makes PowerShell write its streams as
            // CLIXML. This silences the progress records (a cold start emits "Preparing
            // modules for first use."); the error records cannot be silenced on 5.1, so
            // the failure text below is decoded. The module path is cut to the folder that ships
            // with Windows, which has every command used here: PowerShell looks through all of it
            // for the first command of each module, over 20 s with many modules installed. Same
            // line, so error positions keep their line numbers.
            let encoded = encode_script(&format!(
                "$ProgressPreference = 'SilentlyContinue'; $env:PSModulePath = \"$PSHOME\\Modules\"; {script}"
            ));
            let mut child = Command::new("powershell.exe")
                // No console window for the manager call: `service` and
                // `doctor` also run from a hub-driven ssh session or a
                // service-hosted parent, where a flashing console is noise.
                // Only the operator CLI reaches this; no runtime method does.
                // `windows_job`'s flag helper builds `CreateProcessW` flags
                // for a `ProcessRequest`, not a std `Command`, so the Win32
                // constant is used directly here.
                .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-EncodedCommand",
                    &encoded,
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()?;
            wait_bounded(&mut child, timeout, || {
                "PowerShell Scheduled Task command".to_owned()
            })?;
            let output = child.wait_with_output()?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            Ok((
                output.status.success(),
                if output.status.success() {
                    stdout.trim().to_owned()
                } else {
                    // Operators read this in `service` errors: a leftover CLIXML
                    // envelope becomes the message it carries.
                    super::powershell_output::decode_clixml(&stderr)
                        .trim()
                        .to_owned()
                },
            ))
        }
    }

    fn encode_script(script: &str) -> String {
        let utf16 = script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        STANDARD.encode(utf16)
    }

    /// Runs the shim again after every failed exit: at once for the update code (75), otherwise after
    /// 30 s. Task Scheduler does not run a task again whose program failed, whatever its restart
    /// settings say. Stopping the task ends this runner.
    pub(super) fn task_runner(shim: &Path, home: &Path, mode: ServiceMode) -> String {
        format!(
            "$ErrorActionPreference = 'Stop'\n$env:MANGO_HOME = {}\nwhile ($true) {{\n  $global:LASTEXITCODE = $null\n  try {{ & {} {} }} catch {{ }}\n  if ($LASTEXITCODE -eq 0) {{ exit 0 }}\n  Start-Sleep -Milliseconds $(if ($LASTEXITCODE -eq 75) {{ 250 }} else {{ 30000 }})\n}}",
            ps_quote(&home.to_string_lossy()),
            ps_quote(&shim.to_string_lossy()),
            ps_quote(mode.as_str())
        )
    }

    pub(super) fn task_arguments(shim: &Path, home: &Path, mode: ServiceMode) -> String {
        format!(
            "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand {}",
            encode_script(&task_runner(shim, home, mode))
        )
    }

    pub(super) fn install_script(
        shim: &Path,
        home: &Path,
        mode: ServiceMode,
    ) -> io::Result<String> {
        let args = task_arguments(shim, home, mode);
        if args.len() > 8192 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "Scheduled Task arguments have {} characters; expected at most 8192",
                    args.len()
                ),
            ));
        }
        Ok(format!(
            "$ErrorActionPreference = 'Stop'\n$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()\n$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument {} -WorkingDirectory {}\n$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.User.Value\n$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries\n$principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited\nRegister-ScheduledTask -TaskPath '\\' -TaskName {} -Description 'MangoStudio remote runtime' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null\nStart-ScheduledTask -TaskPath '\\' -TaskName {}",
            ps_quote(&args),
            ps_quote(&shim.parent().unwrap_or(Path::new(".")).to_string_lossy()),
            ps_quote(TASK),
            ps_quote(TASK)
        ))
    }

    /// Only a task that is not there counts as absent: any other failed query fails the script, so
    /// `uninstall` never reports a task as removed that it could not look up.
    pub(super) fn status_script() -> String {
        let waiting = capture_waiting(&ps_quote(TASK), RUNNER_START_ALLOWANCE);
        format!(
            "$ErrorActionPreference = 'Stop'\ntry {{ $task = Get-ScheduledTask -TaskPath '\\' -TaskName {} }} catch {{ if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') {{ throw }}; '{{\"installed\":false}}'; exit 0 }}\n$action = @($task.Actions)[0]\n$principal = [string]$task.Principal.UserId\n$principalSid = $null\ntry {{ if ($principal -match '^S-\\d+(?:-\\d+)+$') {{ $principalSid = $principal }} else {{ $principalSid = ([System.Security.Principal.NTAccount]::new($principal)).Translate([System.Security.Principal.SecurityIdentifier]).Value }} }} catch {{}}\n{waiting}\n@{{ installed = $true; state = [string]$task.State; enabled = [bool]$task.Settings.Enabled; execute = [string]$action.Execute; arguments = [string]$action.Arguments; principal = $principal; principalSid = $principalSid; currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; waiting = $waiting }} | ConvertTo-Json -Compress",
            ps_quote(TASK)
        )
    }

    fn require(exec: &impl Exec, script: &str, timeout: Duration, action: &str) -> io::Result<()> {
        let (success, output) = exec.run(script, timeout)?;
        if success {
            Ok(())
        } else {
            Err(io::Error::other(format!(
                "{action} failed for {TASK}; expected a working per-user Scheduled Task manager: {output}"
            )))
        }
    }

    /// Waits, up to [`UPDATE_SETTLE`], for any runtime update to release the
    /// remote slot, and claims it so none starts while the service stops.
    ///
    /// Retries while the slot is busy and, on the assumption that it is a
    /// lock or reclaim marker still delete-pending behind another handle,
    /// while a claim is denied access: [`SlotUpdateLock::acquire`]'s own
    /// retries cover a short window, and this budget covers a longer one. A
    /// denial that outlasts the budget is a real one and is returned with its
    /// own message.
    fn settle_update(home: &Path) -> io::Result<SlotUpdateLock> {
        let slot = slot_dir(RuntimeSlot::Remote, home);
        let deadline = Instant::now() + UPDATE_SETTLE;
        loop {
            match SlotUpdateLock::acquire(
                &slot,
                format!(
                    "service-{}-{:?}",
                    std::process::id(),
                    std::thread::current().id()
                ),
            ) {
                Ok(claim) => return Ok(claim),
                Err(error) if settle_retries(&error) && Instant::now() < deadline => {
                    thread::sleep(Duration::from_millis(100))
                }
                Err(error) => {
                    return Err(io::Error::new(
                        error.kind(),
                        format!(
                            "could not settle active runtime update before service stop: {error}"
                        ),
                    ));
                }
            }
        }
    }

    /// Whether [`settle_update`] tries again after `error`, deadline allowing.
    pub(super) fn settle_retries(error: &io::Error) -> bool {
        error.kind() == io::ErrorKind::WouldBlock || is_windows_access_denied(error)
    }

    /// The task's status, once it is known to be absent or the current user's.
    fn inspect_task_owner(home: &Path, exec: &impl Exec) -> io::Result<Value> {
        let status = operate(ServiceAction::Status, None, false, home, exec)?;
        if status["error"]
            .as_str()
            .is_some_and(|error| error.starts_with("Get-ScheduledTask failed"))
        {
            return Err(io::Error::other(format!(
                "could not inspect Scheduled Task {TASK}: {}",
                status["error"]
            )));
        }
        if status["installed"] == true && status["ownerMatchesCurrentUser"] != true {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Scheduled Task {TASK} belongs to another user; expected the current user's task"
                ),
            ));
        }
        Ok(status)
    }

    /// Operates the current user's root Scheduled Task. Usage: `operate(ServiceAction::Status, None, false, home, &ProcessExec)`.
    pub(super) fn operate(
        action: ServiceAction,
        mode: Option<ServiceMode>,
        force: bool,
        home: &Path,
        exec: &impl Exec,
    ) -> io::Result<Value> {
        let deadline = Instant::now() + MANAGER_TIMEOUT;
        let shim = slot_current_binary_path(RuntimeSlot::Remote, home);
        match action {
            ServiceAction::Install => {
                let mode = configured_mode(mode, home)?;
                let shim = check_install(mode, home)?;
                let status = inspect_task_owner(home, exec)?;
                let runs_this_action = status["running"] == true
                    && status["execUsesCurrent"] == true
                    && status["mode"] == mode.as_str();
                if status["installed"] == true && !runs_this_action {
                    // Registering leaves the running instance on its old action, and
                    // `Start-ScheduledTask` ignores a task that is already running. A task that
                    // is not running can still have a runtime left by a stop that failed halfway.
                    operate(ServiceAction::Stop, None, false, home, exec)?;
                }
                require(
                    exec,
                    &install_script(&shim, home, mode)?,
                    MANAGER_TIMEOUT,
                    "Register-ScheduledTask",
                )?;
            }
            ServiceAction::Status => {
                let (ok, output) = exec.run(&status_script(), MANAGER_TIMEOUT)?;
                if !ok {
                    return Ok(with_mode(
                        json!({"schemaVersion":1,"platform":"win32","unitName":TASK,"installed":false,"enabled":false,"running":false,"error":format!("Get-ScheduledTask failed: {output}")}),
                        None,
                        home,
                    ));
                }
                let task: Value = serde_json::from_str(&output).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, format!("Get-ScheduledTask returned {output:?}; expected JSON task status: {error}")))?;
                let installed = task["installed"] == true;
                let owner_matches =
                    installed && task["principalSid"].as_str() == task["currentSid"].as_str();
                let args = task["arguments"].as_str().unwrap_or_default();
                let task_mode = [ServiceMode::Connect, ServiceMode::Serve]
                    .into_iter()
                    .find(|mode| installed && args == task_arguments(&shim, home, *mode));
                let exec_uses_current = installed
                    && task["execute"]
                        .as_str()
                        .and_then(|value| Path::new(value).file_name())
                        .is_some_and(|value| {
                            value
                                .to_string_lossy()
                                .eq_ignore_ascii_case("powershell.exe")
                        })
                    && task_mode.is_some();
                let current =
                    crate::slot_publish::read_slot_current(&slot_dir(RuntimeSlot::Remote, home));
                let current_binary_present = current.is_ok_and(|version| version.is_some());
                let error = if installed && !owner_matches {
                    Some(format!(
                        "Scheduled Task {TASK} principal {:?} could not be verified as the current user's SID",
                        task["principal"].as_str().unwrap_or_default()
                    ))
                } else if installed && !exec_uses_current {
                    Some(format!(
                        "Scheduled Task {TASK} action does not launch the current remote runtime shim"
                    ))
                } else {
                    None
                };
                let mut status = json!({"schemaVersion":1,"platform":"win32","unitName":TASK,"installed":installed,"enabled":installed && task["enabled"] == true,"running":installed && task["state"] == "Running" && task["waiting"] != true,"execUsesCurrent":exec_uses_current,"currentBinaryPresent":current_binary_present,"ownerMatchesCurrentUser":owner_matches,"manager":{"label":TASK,"taskPath":"\\"}});
                // `RuntimeServiceStatusSchema` types `activeState` as a
                // string; an absent task reports no state at all.
                if let Some(state) = task["state"].as_str() {
                    status["manager"]["activeState"] = json!(state);
                }
                if let Some(error) = error {
                    status["error"] = json!(error);
                }
                return Ok(with_mode(status, task_mode, home));
            }
            ServiceAction::Uninstall | ServiceAction::Stop | ServiceAction::Restart => {
                let installed = inspect_task_owner(home, exec)?["installed"] == true;
                if !installed && action == ServiceAction::Restart {
                    return Err(io::Error::new(
                        io::ErrorKind::NotFound,
                        format!(
                            "Scheduled Task {TASK} is not installed; expected `mangostudio-runtime service install` first"
                        ),
                    ));
                }
                let _claim = if force {
                    None
                } else {
                    Some(settle_update(home)?)
                };
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining <= VERB_MARGIN {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        format!(
                            "runtime update left {remaining:?} of the 30-second service stop cap; expected more than {VERB_MARGIN:?} to stop the task"
                        ),
                    ));
                }
                let slot_dir = slot_dir(RuntimeSlot::Remote, home);
                let slot_dir = slot_dir.to_string_lossy();
                let shim_path = shim.to_string_lossy();
                let slot = SlotProcesses {
                    slot_dir: &slot_dir,
                    shim: &shim_path,
                };
                let wait = remaining - VERB_MARGIN;
                let script = if installed {
                    verb_script(action, wait, &slot)
                } else {
                    absent_task_script(wait, &slot)
                };
                require(exec, &script, remaining, "Scheduled Task service action")?;
            }
            ServiceAction::Start => {
                let status = inspect_task_owner(home, exec)?;
                if status["running"] == false && status["manager"]["activeState"] == "Running" {
                    // The runner waits to start a failed runtime again, and Task Scheduler ignores
                    // the start of a task that is already running.
                    return operate(ServiceAction::Restart, None, false, home, exec);
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Scheduled Task inspection exceeded the 30-second service start cap",
                    ));
                }
                require(
                    exec,
                    &verb_script(
                        action,
                        Duration::ZERO,
                        &SlotProcesses {
                            slot_dir: "",
                            shim: "",
                        },
                    ),
                    remaining,
                    "Start-ScheduledTask",
                )?;
            }
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::process_lifetime_test_receipt::{
        ensure_capture_unchanged, ensure_live_control, ensure_stopped,
    };
    use super::windows::{Exec, operate};
    use super::*;
    use crate::subprocess::{
        ProcessRequest, fixture_cleanup::inspect_then_cleanup, windows_fixture::WindowsFixture,
    };
    use crate::test_support::scratch_dir;
    use std::sync::Mutex;

    // Capture complete CIM lifetimes before teardown, then query the same API.
    const PROCESS_LIFETIME_HELPERS: &str =
        include_str!("../../tests/fixtures/windows-service-process-lifetimes.ps1");
    const PROCESS_LIFETIME_PROBE: &str =
        include_str!("../../tests/fixtures/windows-service-process-lifetimes.probe.ps1");
    const PROCESS_CHILD_DISCOVERY_PROBE: &str =
        include_str!("../../tests/fixtures/windows-service-child-discovery.probe.ps1");
    // Failure reports for the fixtures (#2737). Dot-sourced, never inlined: the tree test's
    // inlined script is within a few hundred characters of the 32,767-character encoded
    // argv limit, and adding these to it failed with os error 206.
    const STALL_REPORT_HELPERS: &str =
        include_str!("../../tests/fixtures/windows-service-stall-report.ps1");
    // Seams that shape what the tree termination sees: a stale first snapshot with a late
    // child, and a kill that lands late or never (#2776). Dot-sourced for the same reason.
    const TREE_SEAM_HELPERS: &str =
        include_str!("../../tests/fixtures/windows-service-tree-seams.ps1");

    /// Writes the lifetime helpers, the stall reports and the tree seams to a scratch
    /// directory and returns the script lines that load them, after the progress
    /// preamble. The scratch directory is returned too: it is removed when the caller
    /// drops it.
    fn dot_sourced_report_fixtures(label: &str) -> (crate::test_support::ScratchDir, Vec<String>) {
        let fixture = scratch_dir(label);
        let helpers = fixture.join("lifetimes.ps1");
        let reports = fixture.join("stall-report.ps1");
        let seams = fixture.join("tree-seams.ps1");
        std::fs::write(&helpers, PROCESS_LIFETIME_HELPERS)
            .expect("write the lifetime helper fixture");
        std::fs::write(&reports, STALL_REPORT_HELPERS).expect("write the stall report fixture");
        std::fs::write(&seams, TREE_SEAM_HELPERS).expect("write the tree seam fixture");
        let lines = vec![
            FIXTURE_SCRIPT_PREAMBLE.to_owned(),
            format!(
                ". {}",
                crate::powershell::ps_quote(&helpers.to_string_lossy())
            ),
            format!(
                ". {}",
                crate::powershell::ps_quote(&reports.to_string_lossy())
            ),
            format!(
                ". {}",
                crate::powershell::ps_quote(&seams.to_string_lossy())
            ),
        ];
        (fixture, lines)
    }

    /// Hang guard for one real PowerShell fixture script, not a product budget.
    /// Production keeps `MANAGER_TIMEOUT` (30 s) because an operator waits on
    /// it. A fixture starts a cold PowerShell and runs CIM queries, and the
    /// assertions read the output, never the elapsed time. On a starved
    /// `windows-latest` runner one fixture needed 41 s, and a 30 s cap turns
    /// that into a bare `TimedOut` instead of the fixture's own message. Each
    /// script also polls for its processes for at most 20 s, below this cap.
    const FIXTURE_SCRIPT_TIMEOUT: Duration = Duration::from_secs(60);

    /// First line of the fixtures that poll for processes. Without the
    /// progress preference, a cold PowerShell writes its module-loading
    /// progress to stderr as CLIXML, and a failed fixture reports that record
    /// instead of the message it threw.
    const FIXTURE_SCRIPT_PREAMBLE: &str =
        "$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'";

    struct FakeTaskExec {
        calls: Mutex<Vec<String>>,
        timeouts: Mutex<Vec<Duration>>,
        output: String,
    }

    impl Exec for FakeTaskExec {
        fn run(&self, script: &str, timeout: Duration) -> io::Result<(bool, String)> {
            self.calls.lock().unwrap().push(script.to_owned());
            self.timeouts.lock().unwrap().push(timeout);
            Ok((true, self.output.clone()))
        }
    }

    #[test]
    fn status_flags_foreign_task_owner_and_missing_current_shim() {
        let home = scratch_dir("win-service-status");
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":true,"state":"Ready","enabled":true,"execute":"other.exe","arguments":"stale","principal":"S-1-5-21-1","currentSid":"S-1-5-21-2"}"#.into(),
        };
        let status = operate(ServiceAction::Status, None, false, &home, &exec).unwrap();
        assert_eq!(status["installed"], true);
        assert_eq!(status["running"], false);
        assert_eq!(status["execUsesCurrent"], false);
        assert_eq!(status["currentBinaryPresent"], false);
        assert_eq!(status["ownerMatchesCurrentUser"], false);
        assert!(
            status["error"]
                .as_str()
                .is_some_and(|error| error.contains("could not be verified"))
        );
    }

    #[test]
    fn absent_task_status_matches_the_shared_runtime_service_status_schema() {
        let home = scratch_dir("win-service-absent-schema");
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":false}"#.into(),
        };
        let status = operate(ServiceAction::Status, None, false, &home, &exec).unwrap();
        let verdict = mangostudio_runtime_contract::schemas::validate_runtime_home(
            mangostudio_runtime_contract::schemas::RuntimeHomeDocument::ServiceStatus,
            &status,
        );
        assert!(
            verdict.is_ok(),
            "expected a RuntimeServiceStatusSchema-valid status | received: {status} ({verdict:?})"
        );
        assert!(
            status["mode"].is_null(),
            "expected mode: null for an unconfigured slot | received: {}",
            status["mode"]
        );
    }

    #[test]
    fn absent_task_status_omits_optional_error() {
        let home = scratch_dir("win-service-absent");
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":false}"#.into(),
        };
        let status = operate(ServiceAction::Status, None, false, &home, &exec).unwrap();
        assert_eq!(status["installed"], false);
        assert!(status.get("error").is_none());
    }

    #[test]
    fn stop_and_uninstall_end_a_runtime_whose_task_was_deleted_and_restart_says_so() {
        let home = scratch_dir("win-service-deleted-task");
        for action in [
            ServiceAction::Stop,
            ServiceAction::Uninstall,
            ServiceAction::Restart,
        ] {
            let exec = FakeTaskExec {
                calls: Mutex::new(Vec::new()),
                timeouts: Mutex::new(Vec::new()),
                output: r#"{"installed":false}"#.into(),
            };
            let outcome = operate(action, None, true, &home, &exec);
            let calls = exec.calls.lock().unwrap();
            if action == ServiceAction::Restart {
                let error = outcome.unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::NotFound);
                assert_eq!(calls.len(), 1, "expected only the status query");
                continue;
            }
            outcome.unwrap();
            let sweep = &calls[1];
            assert!(
                sweep.contains("$orphans") && !sweep.contains("ScheduledTask "),
                "expected {action:?} to look only for the slot's processes | received:\n{sweep}"
            );
        }
    }

    #[test]
    fn status_accepts_a_task_principal_returned_as_an_account_name() {
        let home = scratch_dir("win-service-account-name");
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":true,"state":"Running","enabled":true,"execute":"powershell.exe","arguments":"stale","principal":"julio","principalSid":"S-1-5-21-1","currentSid":"S-1-5-21-1"}"#.into(),
        };
        let status = operate(ServiceAction::Status, None, false, &home, &exec).unwrap();
        assert_eq!(status["ownerMatchesCurrentUser"], true);
        assert_eq!(status["execUsesCurrent"], false);
    }

    #[test]
    fn mutating_commands_refuse_a_foreign_task_before_running_a_verb() {
        let home = scratch_dir("win-service-foreign-commands");
        for (action, force) in [
            (ServiceAction::Start, false),
            (ServiceAction::Stop, false),
            (ServiceAction::Stop, true),
            (ServiceAction::Restart, false),
            (ServiceAction::Uninstall, false),
        ] {
            let exec = FakeTaskExec {
                calls: Mutex::new(Vec::new()),
                timeouts: Mutex::new(Vec::new()),
                output: r#"{"installed":true,"state":"Running","enabled":true,"execute":"powershell.exe","arguments":"stale","principal":"other","principalSid":"S-1-5-21-1","currentSid":"S-1-5-21-2"}"#.into(),
            };
            let error = operate(action, None, force, &home, &exec).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
            let calls = exec.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert!(calls[0].contains("Get-ScheduledTask"));
            assert!(!calls[0].contains("Stop-ScheduledTask"));
            assert!(!calls[0].contains("Start-ScheduledTask"));
            assert!(!calls[0].contains("Unregister-ScheduledTask"));
        }
    }

    /// Task Scheduler keeps calling a task running while its runner waits to start a failed
    /// runtime again, and ignores a start.
    #[test]
    fn a_waiting_runner_is_not_running_and_a_start_bounces_it() {
        let home = scratch_dir("win-service-waiting");
        for (waiting, stops) in [(true, true), (false, false)] {
            let exec = FakeTaskExec {
                calls: Mutex::new(Vec::new()),
                timeouts: Mutex::new(Vec::new()),
                output: json!({
                    "installed": true,
                    "state": "Running",
                    "waiting": waiting,
                    "enabled": true,
                    "execute": "powershell.exe",
                    "arguments": "stale",
                    "principal": "julio",
                    "principalSid": "S-1-5-21-1",
                    "currentSid": "S-1-5-21-1",
                })
                .to_string(),
            };
            let status = operate(ServiceAction::Status, None, false, &home, &exec).unwrap();
            assert_eq!(status["running"], !waiting, "waiting: {waiting}");
            assert_eq!(status["manager"]["activeState"], "Running");

            operate(ServiceAction::Start, None, false, &home, &exec).unwrap();
            let calls = exec.calls.lock().unwrap();
            let last = calls.last().unwrap();
            assert!(last.contains("Start-ScheduledTask"), "received: {last}");
            assert_eq!(
                last.contains("Stop-ScheduledTask"),
                stops,
                "expected a stop before the start: {stops} | received: {last}"
            );
        }
    }

    #[test]
    fn restart_waits_for_installer_claim_and_then_stops_before_starting() {
        let home = scratch_dir("win-service-restart");
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":true,"state":"Running","enabled":true,"execute":"powershell.exe","arguments":"stale","principal":"julio","principalSid":"S-1-5-21-1","currentSid":"S-1-5-21-1"}"#.into(),
        };
        operate(ServiceAction::Restart, None, false, &home, &exec).unwrap();
        let calls = exec.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].contains("Get-ScheduledTask"));
        assert!(calls[1].contains("Stop-ScheduledTask"));
        assert!(calls[1].contains("Start-ScheduledTask"));
        assert!(calls[1].find("Stop-ScheduledTask") < calls[1].find("Start-ScheduledTask"));
        assert!(calls[1].contains("AddMilliseconds("));
        assert!(!home.join("runtime/remote/runtime-update.lock").exists());
    }

    /// `Start-ScheduledTask` ignores a running task, so a reinstall that changes the action has
    /// to stop the old one first, and one that changes nothing must leave it running.
    #[test]
    fn reinstalling_stops_everything_but_a_task_running_the_same_action() {
        use crate::runtime_home::{write_runtime_slot_config, write_runtime_slot_credentials};

        let home = scratch_dir("win-service-reinstall");
        std::fs::create_dir_all(&*home).unwrap();
        write_runtime_slot_config(
            RuntimeSlot::Remote,
            &home,
            &[
                ("setup", Some(json!({"state":"configured","by":"cli"}))),
                ("hubUrl", Some(json!("wss://hub.example"))),
                ("serveListen", Some(json!("0.0.0.0:8787"))),
            ],
        )
        .unwrap();
        write_runtime_slot_credentials(
            RuntimeSlot::Remote,
            &home,
            &[
                ("pairingToken", Some(json!("pairing"))),
                ("serveToken", Some(json!("serving"))),
            ],
        )
        .unwrap();
        let source = home.join("downloaded-runtime.exe");
        std::fs::write(&source, b"runtime bytes").unwrap();
        super::super::install_source(&source, RuntimeSlot::Remote, "1.2.3", &home).unwrap();
        let shim = slot_current_binary_path(RuntimeSlot::Remote, &home);
        let connect_task = |state: &str| {
            json!({
                "installed": true,
                "state": if state == "Waiting" { "Running" } else { state },
                "waiting": state == "Waiting",
                "enabled": true,
                "execute": "powershell.exe",
                "arguments": super::windows::task_arguments(&shim, &home, ServiceMode::Connect),
                "principal": "julio",
                "principalSid": "S-1-5-21-1",
                "currentSid": "S-1-5-21-1",
            })
        };
        for (state, mode, expected) in [
            ("Running", ServiceMode::Connect, vec!["register"]),
            ("Running", ServiceMode::Serve, vec!["stop", "register"]),
            // What a stop that could not end the old runtime leaves behind.
            ("Ready", ServiceMode::Connect, vec!["stop", "register"]),
            ("Ready", ServiceMode::Serve, vec!["stop", "register"]),
            // The runner waits to start a failed runtime again.
            ("Waiting", ServiceMode::Connect, vec!["stop", "register"]),
        ] {
            let exec = FakeTaskExec {
                calls: Mutex::new(Vec::new()),
                timeouts: Mutex::new(Vec::new()),
                output: connect_task(state).to_string(),
            };
            operate(ServiceAction::Install, Some(mode), false, &home, &exec).unwrap();
            let calls = exec.calls.lock().unwrap();
            let received: Vec<_> = calls
                .iter()
                .filter_map(|script| {
                    if script.contains("Register-ScheduledTask") {
                        Some("register")
                    } else if script.contains("Stop-ScheduledTask") {
                        Some("stop")
                    } else {
                        None
                    }
                })
                .collect();
            assert_eq!(
                received,
                expected,
                "expected {expected:?} installing {} over a {state} connect task | \
                 received: {received:?}",
                mode.as_str()
            );
        }
    }

    /// A settle waits out a busy slot and an access denial (a lock or
    /// reclaim marker still delete-pending) alike; any other failure, such
    /// as a denial reported without its OS code, ends it at once.
    #[test]
    fn a_settle_retries_a_busy_slot_and_an_access_denial_but_nothing_else() {
        use super::windows::settle_retries;
        let cases = [
            ("busy", io::Error::from(io::ErrorKind::WouldBlock), true),
            ("os error 5", io::Error::from_raw_os_error(5), true),
            (
                "denied without an OS code",
                io::Error::new(io::ErrorKind::PermissionDenied, "not a delete-pending open"),
                false,
            ),
            ("not found", io::Error::from(io::ErrorKind::NotFound), false),
        ];
        for (name, error, expected) in cases {
            let received = settle_retries(&error);
            assert_eq!(
                received, expected,
                "expected {name} retried: {expected} | received: {received}"
            );
        }
    }

    #[test]
    fn stop_wait_ends_before_the_budget_left_after_a_slow_update_settles() {
        use crate::slot_update_lock::SlotUpdateLock;
        let home = scratch_dir("win-service-slow-settle");
        let claim = SlotUpdateLock::acquire(
            &crate::runtime_home::slot_dir(RuntimeSlot::Remote, &home),
            "slow-installer".into(),
        )
        .unwrap();
        let installer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            drop(claim);
        });
        let exec = FakeTaskExec {
            calls: Mutex::new(Vec::new()),
            timeouts: Mutex::new(Vec::new()),
            output: r#"{"installed":true,"state":"Running","enabled":true,"execute":"powershell.exe","arguments":"stale","principal":"julio","principalSid":"S-1-5-21-1","currentSid":"S-1-5-21-1"}"#.into(),
        };
        operate(ServiceAction::Restart, None, false, &home, &exec).unwrap();
        installer.join().unwrap();
        let calls = exec.calls.lock().unwrap();
        let timeout = exec.timeouts.lock().unwrap()[1];
        let wait_in = |unit: &str, scale: u64| {
            calls[1]
                .split_once(&format!("{unit}("))
                .and_then(|(_, rest)| rest.split_once(')'))
                .and_then(|(value, _)| value.parse::<u64>().ok())
                .map(|value| Duration::from_millis(value * scale))
        };
        let wait = wait_in("AddMilliseconds", 1)
            .or_else(|| wait_in("AddSeconds", 1000))
            .unwrap_or_else(|| panic!("expected a stop wait in the verb | received: {}", calls[1]));
        // The script can run past its `$deadline` by the kill grace plus the passes'
        // allowance, then startup (about 1 s) and the verb after it (under 1 s) still
        // have to fit: the margin must be strictly larger, or the process timeout fires
        // before the script throws its survivor list.
        let needed = Duration::from_secs(2)
            + super::scheduled_task::KILL_GRACE
            + super::scheduled_task::TREE_PASS_ALLOWANCE;
        let margin = timeout.saturating_sub(wait);
        assert!(
            margin > needed,
            "expected the kill timeout {timeout:?} to outlast the stop wait {wait:?} by more than {needed:?} (startup, verb, kill grace, pass allowance) | received margin: {margin:?}"
        );
    }

    #[test]
    fn fixture_receipts_distinguish_original_and_reused_process_lifetimes() {
        use super::windows::ProcessExec;

        let fixture = scratch_dir("win-service-lifetime-fixtures");
        let helpers = fixture.join("lifetimes.ps1");
        let probe = fixture.join("lifetimes.probe.ps1");
        std::fs::write(&helpers, PROCESS_LIFETIME_HELPERS)
            .expect("write the lifetime helper fixture");
        std::fs::write(&probe, PROCESS_LIFETIME_PROBE).expect("write the named CIM query fixtures");
        // Dot-source the owned files instead of approaching Windows' encoded argv limit.
        let script = format!(
            ". {}\n. {}\nInvoke-ServiceTestIdentityProbe | ConvertTo-Json -Compress -Depth 5",
            crate::powershell::ps_quote(&helpers.to_string_lossy()),
            crate::powershell::ps_quote(&probe.to_string_lossy()),
        );
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the named CIM query fakes");
        assert!(
            ok,
            "expected strict process-lifetime fixtures | received: {output}"
        );
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected a fixture JSON report | received: {output:?}: {error}")
        });
        assert_eq!(
            report["count"], 12,
            "expected twelve fixture groups | received: {report}"
        );
        assert_eq!(
            report["cases"],
            json!([
                "gone",
                "original-alive",
                "original-with-different-image",
                "reused-pid",
                "reused-pid-same-image",
                "single-leaf",
                "multiple-leaves",
                "query-error-is-not-gone",
                "mismatched-query-pid",
                "duplicate-query-rows",
                "unknown-query-identity",
                "invalid-capture",
            ]),
            "expected all twelve named fixture groups in order | received: {report}"
        );
        assert_eq!(report["native"], false, "received: {report}");
        let single_gone = report["singleGoneReceiptJson"].as_str().unwrap_or_else(|| {
            panic!("expected serialized one-PID gone receipt | received: {report}")
        });
        ensure_stopped(single_gone).unwrap_or_else(|error| {
            panic!("expected native one-PID gone receipt accepted | received: {error}")
        });
    }

    #[test]
    fn fixture_child_capture_excludes_lifetimes_older_than_each_parent() {
        use super::windows::ProcessExec;

        let fixture = scratch_dir("win-service-child-discovery-fixtures");
        let helpers = fixture.join("lifetimes.ps1");
        let assertions = fixture.join("lifetimes.probe.ps1");
        let probe = fixture.join("children.probe.ps1");
        let reports = fixture.join("stall-report.ps1");
        std::fs::write(&helpers, PROCESS_LIFETIME_HELPERS)
            .expect("write the lifetime helper fixture");
        std::fs::write(&reports, STALL_REPORT_HELPERS).expect("write the stall report fixture");
        std::fs::write(&assertions, PROCESS_LIFETIME_PROBE)
            .expect("write the existing fixture assertions");
        std::fs::write(&probe, PROCESS_CHILD_DISCOVERY_PROBE)
            .expect("write the named child discovery fixtures");
        let script = format!(
            ". {}\n. {}\n. {}\n. {}\nInvoke-ServiceChildDiscoveryProbe | ConvertTo-Json -Compress -Depth 5",
            crate::powershell::ps_quote(&helpers.to_string_lossy()),
            crate::powershell::ps_quote(&reports.to_string_lossy()),
            crate::powershell::ps_quote(&assertions.to_string_lossy()),
            crate::powershell::ps_quote(&probe.to_string_lossy()),
        );
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the named child-query fakes");
        assert!(
            ok,
            "expected lifetime-aware fixture child discovery | received: {output}"
        );
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected a child discovery JSON report | received: {output:?}: {error}")
        });
        assert_eq!(
            report["cases"],
            json!([
                "stale-parent-pid-is-not-ready",
                "shell-edge-excludes-older-lifetime",
                "leaf-edge-keeps-all-eligible-images",
                "equal-creation-is-eligible",
                "empty-snapshot-is-not-ready",
                "query-error-is-not-empty",
                "invalid-parent-fails-before-query",
                "unknown-child-lifetime-is-not-ignored",
                "wrong-parent-query-row-fails",
                "invalid-parent-reference-shape-fails",
                "duplicate-query-rows-fail",
                "self-parent-query-row-fails",
                "stall-report-names-the-wait-and-its-processes",
            ]),
            "expected all named child discovery cases | received: {report}"
        );
        assert_eq!(report["count"], 13, "received: {report}");
        assert_eq!(report["native"], false, "received: {report}");
        assert_eq!(
            report["capturedProcessIds"],
            json!([100, 200, 400, 500]),
            "expected every eligible synthetic lifetime and no stale parent-PID row | received: {report}"
        );
    }

    /// `service` shows `ProcessExec`'s failure text to operators. PowerShell writes a piped
    /// stderr as CLIXML under `-EncodedCommand`, so a failing script used to surface as
    /// `#< CLIXML <Objs ...><S S="Error">boom_x000D__x000A_</S>...`. The text must be the
    /// script's own message, for a terminating error, a non-terminating one and one that
    /// follows a progress record, each with the script's failure reported.
    #[test]
    fn a_failing_script_reports_its_message_as_plain_text_not_clixml() {
        use super::windows::ProcessExec;

        let cases = [
            (
                "a terminating error",
                "throw 'boom-terminating'",
                "boom-terminating",
            ),
            (
                "a non-terminating error and an exit code",
                "Write-Error 'boom-nonterminating'; exit 4",
                "boom-nonterminating",
            ),
            (
                "an error after a progress record",
                "Write-Progress -Activity act -Status st; throw 'boom-after-progress'",
                "boom-after-progress",
            ),
        ];
        for (label, script, message) in cases {
            let (ok, text) = ProcessExec
                .run(script, FIXTURE_SCRIPT_TIMEOUT)
                .expect("PowerShell runs the failing script");
            assert!(
                !ok,
                "expected {label} to report failure | received success with: {text}"
            );
            assert!(
                text.contains(message),
                "expected {label} to name '{message}' | received: {text:?}"
            );
            assert!(
                !text.contains("CLIXML") && !text.contains("<Objs") && !text.contains("_x000D_"),
                "expected plain text for {label} | received: {text:?}"
            );
        }
    }

    /// What `Stop-ScheduledTask` leaves behind, rebuilt without Task Scheduler: a
    /// `powershell.exe` runner whose `cmd.exe` child runs a long-lived process,
    /// with the runner itself terminated. The verbs' tree walk must end both
    /// orphans from the dead runner's record and confirm they are gone.
    #[test]
    fn the_runner_tree_is_terminated_after_the_runner_itself_is_gone() {
        use super::windows::ProcessExec;

        let request = ProcessRequest::new(
            "powershell.exe",
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "& cmd.exe /d /c 'ping -n 120 127.0.0.1 >nul'",
            ],
        );
        let mut runner = WindowsFixture::spawn(&request).expect("the owned stand-in runner starts");
        let pid = runner.id();
        // One literal per line: `spawn_boundary`'s brace scanner reads line by line.
        let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-runner-tree");
        script_lines.extend([
            format!("$runners = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
            format!("if ($runners.Count -ne 1) {{ throw ('expected one owned runner CIM row for PID {pid} | received: ' + $runners.Count) }}"),
            "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
            // The clock and poll counters let a stall name where its time went (#2737):
            // 20.8 s on windows-11-arm fit both "the children never appeared" and
            // "they appeared late and the shared deadline cut the cleanup wait".
            "$clock = [Diagnostics.Stopwatch]::StartNew(); $polls = 0; $slowestPollMs = 0".to_owned(),
            "$shell = @(); $leaf = @(); $ready = $false".to_owned(),
            "while ((-not $ready) -and ((Get-Date) -lt $deadline)) { $pollStartedMs = $clock.ElapsedMilliseconds; $shell = @(Find-ServiceTestChildren $runners[0]); $leaf = @($shell | ForEach-Object { Find-ServiceTestChildren $_ }); $cmdIds = @($shell | Where-Object { $_.Name -eq 'cmd.exe' } | ForEach-Object { $_.ProcessId }); $ready = @($leaf | Where-Object { ($_.Name -eq 'PING.EXE') -and ($cmdIds -contains $_.ParentProcessId) }).Count -gt 0; $polls++; $slowestPollMs = [Math]::Max($slowestPollMs, $clock.ElapsedMilliseconds - $pollStartedMs); Start-Sleep -Milliseconds 100 }".to_owned(),
            format!("if (-not $ready) {{ $sample = Get-ServiceTestStallSample {pid}; throw (Format-ServiceTestStall 'expected the stand-in runner to start cmd.exe and its child' $clock.ElapsedMilliseconds $polls $slowestPollMs $sample.CpuLoadPercent $sample.Processes) }}"),
            "$discoveryMs = $clock.ElapsedMilliseconds".to_owned(),
            "$serviceTestCaptured = @(Capture-ServiceTestIdentities (@($runners) + @($shell) + @($leaf)))".to_owned(),
            format!("Stop-Process -Id {pid} -Force"),
            "Start-Sleep -Milliseconds 300".to_owned(),
            // The 2026-11-28 failure was "cmd.exe and PING.EXE still running after the task
            // stopped", raised by the cleanup wait at 20.77 s. Two causes fit it. Discovery
            // finished late and left that wait the tail of the one 20 s `$deadline` (the
            // wait breaks as soon as the deadline has passed, so no grace remained). Or the
            // kill really did not land for 20 s. `terminate_runner_tree` discards
            // `Stop-Process` errors, so it cannot say which. Give the cleanup its own
            // deadline, as a verb script does from launch, and on failure report both
            // phase times plus each survivor's state with a retried kill's error kept.
            "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
            "try {".to_owned(),
            super::scheduled_task::terminate_runner_tree(),
            "} catch { throw ($_.Exception.Message + ' | discovery took ' + $discoveryMs + ' ms, cleanup ' + ($clock.ElapsedMilliseconds - $discoveryMs) + ' ms; survivors: ' + (Get-ServiceTestSurvivorReport @($alive))) }".to_owned(),
            "Get-ServiceTestReceipt $serviceTestCaptured | ConvertTo-Json -Compress -Depth 5".to_owned(),
        ]);
        let script = script_lines.join("\n");
        inspect_then_cleanup(&mut runner, |runner| {
            runner.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected runner tree cleanup | received: {output}"
                )));
            }
            ensure_stopped(&output).map_err(io::Error::other)
        })
        .unwrap_or_else(|error| {
            panic!("expected runner {pid} and all captured descendants stopped | received: {error}")
        });
    }

    /// A runner that sleeps between two tries waits; one with the shim under it does not, nor does
    /// one that has only just started. Task Scheduler is stubbed, the processes are real.
    #[test]
    fn a_runner_waits_once_it_is_settled_and_has_no_shim_under_it() {
        use super::scheduled_task::capture_waiting;
        use super::windows::ProcessExec;

        const JUST_STARTED: Duration = Duration::from_secs(600);
        for (marker, command, allowance, waiting) in [
            (
                "ping -n 118",
                "& cmd.exe /d /c 'ping -n 118 127.0.0.1 >nul'",
                Duration::ZERO,
                "False",
            ),
            (
                "Start-Sleep -Seconds 117",
                "Start-Sleep -Seconds 117",
                Duration::ZERO,
                "True",
            ),
            (
                "Start-Sleep -Seconds 116",
                "Start-Sleep -Seconds 116",
                JUST_STARTED,
                "False",
            ),
        ] {
            let request = ProcessRequest::new(
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-Command", command],
            );
            let mut runner = WindowsFixture::spawn(&request).expect("the stand-in runner starts");
            let script = [
                format!("function Get-ScheduledTask {{ [pscustomobject]@{{ State = 'Running'; Actions = @([pscustomobject]@{{ Arguments = '{marker}' }}) }} }}"),
                "$until = (Get-Date).AddSeconds(20)".to_owned(),
                "do {".to_owned(),
                capture_waiting("'stub'", allowance),
                format!("$settled = ($runners.Count -eq 1) -and ([string]$waiting -eq '{waiting}')"),
                "} while ((-not $settled) -and ((Get-Date) -lt $until))".to_owned(),
                "\"$($runners.Count) $waiting\"".to_owned(),
            ]
            .join("\n");
            inspect_then_cleanup(&mut runner, |runner| {
                runner.start()?;
                let (_, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
                if output.trim() == format!("1 {waiting}") {
                    return Ok(());
                }
                Err(io::Error::other(format!(
                    "expected one runner, waiting: {waiting} | received: {output}"
                )))
            })
            .unwrap_or_else(|error| panic!("{command}: {error}"));
        }
    }

    /// The runner the late-kill fixtures share with the tree test above: a `powershell.exe`
    /// whose `cmd.exe` child runs a long-lived `ping`.
    fn ping_runner_request() -> ProcessRequest {
        ProcessRequest::new(
            "powershell.exe",
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "& cmd.exe /d /c 'ping -n 120 127.0.0.1 >nul'",
            ],
        )
    }

    /// The script lines that record the stand-in runner's tree before the termination
    /// runs: `$runners`, `$orphans`, the `$standIn` shell and leaf, and
    /// `$serviceTestCaptured` for the receipt. One literal per line.
    fn record_runner_tree_lines(pid: u32) -> Vec<String> {
        vec![
            format!("$runners = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
            format!("if ($runners.Count -ne 1) {{ throw ('expected one owned runner CIM row for PID {pid} | received: ' + $runners.Count) }}"),
            "$orphans = @()".to_owned(),
            "$standIn = Wait-ServiceTestRunnerTree $runners[0]".to_owned(),
            "$serviceTestCaptured = @(Capture-ServiceTestIdentities (@($runners) + @($standIn.Shell) + @($standIn.Leaf)))".to_owned(),
        ]
    }

    /// The regression for #2776's first gap: a tree member started a child after the
    /// snapshot the walk used, so that child was neither killed nor reported and the
    /// verb passed. The shell here waits for a gate file and starts its `ping` only
    /// then; the seam creates the gate after the first snapshot is taken, waits for the
    /// child to exist, and hands the script that stale snapshot. A second snapshot has
    /// to find the child under its dead parent.
    #[test]
    fn a_child_started_after_the_first_snapshot_is_terminated_too() {
        use super::windows::ProcessExec;

        let (fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-late-child");
        let gate = fixture.join("late-child.gate");
        let shell_script = fixture.join("late-child.cmd");
        std::fs::write(
            &shell_script,
            format!(
                "@echo off\r\n:wait\r\nif exist \"{}\" goto late\r\nping -n 2 127.0.0.1 >nul\r\ngoto wait\r\n:late\r\nping -n 59 127.0.0.1 >nul\r\n",
                gate.display()
            ),
        )
        .expect("write the gated shell script");
        // `call` keeps the separately quoted script path intact.
        let request = ProcessRequest::new(
            "cmd.exe",
            [
                std::ffi::OsString::from("/d"),
                "/c".into(),
                "call".into(),
                shell_script.as_os_str().into(),
            ],
        );
        let mut shell = WindowsFixture::spawn(&request).expect("the gated shell starts");
        let pid = shell.id();
        script_lines.extend([
            format!("$runners = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
            format!("if ($runners.Count -ne 1) {{ throw ('expected one owned shell CIM row for PID {pid} | received: ' + $runners.Count) }}"),
            "$orphans = @()".to_owned(),
            "$serviceTestCaptured = @(Capture-ServiceTestIdentities @($runners))".to_owned(),
            "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
            format!(
                "Use-ServiceTestLateChild {pid} {} '-n 59'",
                crate::powershell::ps_quote(&gate.to_string_lossy())
            ),
            super::scheduled_task::terminate_runner_tree(),
            // The late child was never in the snapshot the first pass walked: it joins the
            // receipt here, so a child the termination missed shows up as a survivor.
            "$late = $global:ServiceTestLate.child".to_owned(),
            "$serviceTestCaptured = @($serviceTestCaptured) + @(Capture-ServiceTestIdentities @($late))".to_owned(),
            "$receipt = Get-ServiceTestReceipt $serviceTestCaptured".to_owned(),
            // Leave nothing behind when the termination missed it.
            "Complete-ServiceTestKills @($late.ProcessId)".to_owned(),
            "$receipt | ConvertTo-Json -Compress -Depth 5".to_owned(),
        ]);
        let script = script_lines.join("\n");
        inspect_then_cleanup(&mut shell, |shell| {
            shell.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected the termination to end the shell {pid} and its late child | received: {output}"
                )));
            }
            ensure_stopped(&output).map_err(io::Error::other)
        })
        .unwrap_or_else(|error| {
            panic!(
                "expected shell {pid} and the child it started after the snapshot stopped | received: {error}"
            )
        });
    }

    /// The regression for #2776's second gap: with the shared `$deadline` already spent,
    /// the survivor check ran once right after an asynchronous `Stop-Process`. The seam
    /// lands the kill on the second check after the request, halfway through a grace that
    /// it counts in checks, so only a check that repeats within the grace sees the tree
    /// gone and the verb does not throw, however slow one poll is.
    #[test]
    fn a_tree_is_terminated_when_the_deadline_is_spent_before_the_kill_lands() {
        use super::scheduled_task::{KILL_GRACE, terminate_runner_tree};
        use super::windows::ProcessExec;

        let mut runner = WindowsFixture::spawn(&ping_runner_request())
            .expect("the owned stand-in runner starts");
        let pid = runner.id();
        let (_fixture, mut script_lines) =
            dot_sourced_report_fixtures("win-service-expired-deadline");
        script_lines.extend(record_runner_tree_lines(pid));
        script_lines.extend([
            format!(
                "Use-ServiceTestDelayedKill 2 {}",
                KILL_GRACE.as_millis() / 4
            ),
            // The stop wait and the snapshot have used the whole budget by now.
            "$deadline = (Get-Date).AddSeconds(-5)".to_owned(),
            terminate_runner_tree(),
            "Restore-ServiceTestClock".to_owned(),
            "Get-ServiceTestReceipt $serviceTestCaptured | ConvertTo-Json -Compress -Depth 5"
                .to_owned(),
        ]);
        let script = script_lines.join("\n");
        inspect_then_cleanup(&mut runner, |runner| {
            runner.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected a kill that lands within the grace to leave no survivor with the deadline spent | received: {output}"
                )));
            }
            ensure_stopped(&output).map_err(io::Error::other)
        })
        .unwrap_or_else(|error| {
            panic!("expected runner {pid} and its tree stopped after a late kill | received: {error}")
        });
    }

    /// A process whose kill never lands is still reported, named by id and image, but only
    /// after the kill had its grace: the failure means "survived a kill", not "checked
    /// too early".
    #[test]
    fn a_survivor_of_a_kill_that_never_lands_is_named_after_the_grace() {
        use super::scheduled_task::{KILL_GRACE, terminate_runner_tree};
        use super::windows::ProcessExec;

        let mut runner = WindowsFixture::spawn(&ping_runner_request())
            .expect("the owned stand-in runner starts");
        let pid = runner.id();
        let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-late-survivor");
        script_lines.extend(record_runner_tree_lines(pid));
        script_lines.extend([
            "Use-ServiceTestDelayedKill 0".to_owned(),
            "$deadline = (Get-Date).AddSeconds(-5)".to_owned(),
            "$failure = $null; $clock = [Diagnostics.Stopwatch]::StartNew()".to_owned(),
            "try {".to_owned(),
            terminate_runner_tree(),
            "} catch { $failure = $_.Exception.Message }".to_owned(),
            "$elapsedMs = $clock.ElapsedMilliseconds".to_owned(),
            "Complete-ServiceTestKills @($serviceTestCaptured | ForEach-Object { $_.processId })".to_owned(),
            "[pscustomobject]@{ failure = $failure; elapsedMs = $elapsedMs; shellId = @($standIn.Shell | Where-Object { $_.Name -eq 'cmd.exe' })[0].ProcessId; leafId = @($standIn.Leaf | Where-Object { $_.Name -eq 'PING.EXE' })[0].ProcessId } | ConvertTo-Json -Compress".to_owned(),
        ]);
        let script = script_lines.join("\n");
        let output = inspect_then_cleanup(&mut runner, |runner| {
            runner.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected the fixture to report the failure, not fail | received: {output}"
                )));
            }
            Ok(output)
        })
        .unwrap_or_else(|error| {
            panic!("expected the stand-in runner {pid} cleaned up | received: {error}")
        });
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected a survivor JSON report | received: {output:?}: {error}")
        });
        let failure = report["failure"].as_str().unwrap_or_default();
        let shell = report["shellId"]
            .as_u64()
            .expect("the fixture reports the shell id");
        let leaf = report["leafId"]
            .as_u64()
            .expect("the fixture reports the leaf id");
        for survivor in [format!("{shell} cmd.exe"), format!("{leaf} PING.EXE")] {
            assert!(
                failure.contains(&survivor),
                "expected the failure to name survivor '{survivor}' | received: {failure:?}"
            );
        }
        assert!(
            failure.contains("still running after the task stopped"),
            "expected the survivor failure text | received: {failure:?}"
        );
        let elapsed = report["elapsedMs"]
            .as_u64()
            .expect("the fixture reports its elapsed time");
        let grace = u64::try_from(KILL_GRACE.as_millis()).expect("a grace in milliseconds");
        assert!(
            elapsed >= grace,
            "expected the survivors reported at least {grace} ms after the first kill, even with the deadline spent | received: {elapsed} ms ({report})"
        );
    }

    /// A tree that keeps producing a new child every pass must not hold the verb past the
    /// fixed end (`$deadline` or the grace after the first kill): without it the loop would
    /// run until the process timeout, which reports a bare `TimedOut` and no survivor.
    #[test]
    fn a_tree_that_keeps_producing_children_still_ends_at_the_fixed_stop() {
        use super::scheduled_task::{KILL_GRACE, terminate_runner_tree};
        use super::windows::ProcessExec;

        let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-endless-tree");
        script_lines.extend([
            "$sleeper = Start-Process -FilePath ping.exe -ArgumentList '-n','60','127.0.0.1' -PassThru -WindowStyle Hidden".to_owned(),
            "$runners = @(Get-CimInstance Win32_Process -Filter \"ProcessId = $($sleeper.Id)\" -ErrorAction Stop)".to_owned(),
            "$orphans = @()".to_owned(),
            "Use-ServiceTestEndlessChildren $sleeper.Id".to_owned(),
            "$deadline = (Get-Date).AddSeconds(-5)".to_owned(),
            "$failure = $null; $clock = [Diagnostics.Stopwatch]::StartNew()".to_owned(),
            "try {".to_owned(),
            terminate_runner_tree(),
            "} catch { $failure = $_.Exception.Message }".to_owned(),
            "$elapsedMs = $clock.ElapsedMilliseconds".to_owned(),
            "Complete-ServiceTestKills @($sleeper.Id)".to_owned(),
            "[pscustomobject]@{ failure = $failure; elapsedMs = $elapsedMs; sleeperId = $sleeper.Id } | ConvertTo-Json -Compress".to_owned(),
        ]);
        let script = script_lines.join("\n");
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the endless tree fixture");
        assert!(
            ok,
            "expected the fixture to report, not fail | received: {output}"
        );
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected an endless tree JSON report | received: {output:?}: {error}")
        });
        let failure = report["failure"].as_str().unwrap_or_default();
        let sleeper = report["sleeperId"]
            .as_u64()
            .expect("the fixture reports its sleeper");
        for survivor in [format!("{sleeper} PING.EXE"), "endless.exe".to_owned()] {
            assert!(
                failure.contains(&survivor),
                "expected the failure to name '{survivor}', the late descendant included | received: {failure:?}"
            );
        }
        let grace = u64::try_from(KILL_GRACE.as_millis()).expect("a grace in milliseconds");
        let elapsed = report["elapsedMs"]
            .as_u64()
            .expect("the fixture reports its elapsed time");
        assert!(
            (grace..grace + 8_000).contains(&elapsed),
            "expected the verb to end between the grace {grace} ms and {} ms after its first kill, however many children appear | received: {elapsed} ms ({report})",
            grace + 8_000
        );
    }

    /// Process-id reuse is remembered across passes. A recorded member (id 1001) is seen
    /// gone, then a child of that id appears that was created after it died: it belongs to
    /// whoever reused the id, even if that owner has exited by the next pass, so the
    /// termination must not adopt and kill it. A child created before the member died
    /// still keeps its id and must be killed. The process table is scripted, so the order
    /// of the passes is exact; nothing real is killed.
    #[test]
    fn a_reused_id_is_remembered_across_passes_and_a_real_orphan_is_still_killed() {
        use super::scheduled_task::terminate_runner_tree;
        use super::windows::ProcessExec;

        const CHILD: u64 = 1003;
        // (case, first pass's table, second pass's table, whether the child is killed)
        let cases = [
            (
                "the id's new owner seen in the first pass, gone in the second",
                "@((New-ServiceTestProcess 1002 1 'sibling.exe' $base), (New-ServiceTestProcess 1001 1 'new-owner.exe' $base.AddMinutes(1)))",
                "@((New-ServiceTestProcess 1003 1001 'child.exe' $base.AddMinutes(2)))",
                false,
            ),
            (
                "the member seen gone, its id reused and its owner exited before the second pass",
                "@((New-ServiceTestProcess 1002 1 'sibling.exe' $base))",
                "@((New-ServiceTestProcess 1003 1001 'child.exe' (Get-Date)))",
                false,
            ),
            (
                "a child created before its parent died",
                "@((New-ServiceTestProcess 1001 1 'runner.exe' $base), (New-ServiceTestProcess 1002 1 'sibling.exe' $base))",
                "@((New-ServiceTestProcess 1003 1001 'child.exe' $base.AddMinutes(1)))",
                true,
            ),
        ];
        for (case, first, second, child_is_killed) in cases {
            let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-reused-id");
            script_lines.extend([
                "$base = (Get-Date).AddMinutes(-10)".to_owned(),
                "$runners = @((New-ServiceTestProcess 1001 1 'runner.exe' $base), (New-ServiceTestProcess 1002 1 'sibling.exe' $base))".to_owned(),
                "$orphans = @()".to_owned(),
                "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
                format!("Use-ServiceTestScriptedSnapshots @({{ {first} }}, {{ {second} }})"),
                "$failure = $null".to_owned(),
                "try {".to_owned(),
                terminate_runner_tree(),
                "} catch { $failure = $_.Exception.Message }".to_owned(),
                "[pscustomobject]@{ failure = $failure; requested = @($global:ServiceTestScript.requested.Keys) } | ConvertTo-Json -Compress".to_owned(),
            ]);
            let script = script_lines.join("\n");
            let (ok, output) = ProcessExec
                .run(&script, FIXTURE_SCRIPT_TIMEOUT)
                .expect("PowerShell runs the scripted process table");
            assert!(
                ok,
                "expected the fixture to report for {case} | received: {output}"
            );
            let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
                panic!("expected a scripted-table JSON report for {case} | received: {output:?}: {error}")
            });
            assert!(
                report["failure"].is_null(),
                "expected no survivor for {case} | received: {report}"
            );
            let requested = report["requested"].as_array().cloned().unwrap_or_default();
            let killed = requested.iter().any(|id| id.as_u64() == Some(CHILD));
            assert_eq!(
                killed, child_is_killed,
                "expected child {CHILD} killed: {child_is_killed} for {case} | received requests: {requested:?}"
            );
        }
    }

    /// This command's ancestors are never killed, and a tree whose only live members are
    /// such ancestors fails at once, naming them, instead of polling until the deadline.
    #[test]
    fn a_tree_holding_only_this_commands_ancestors_fails_at_once_without_killing_them() {
        use super::scheduled_task::terminate_runner_tree;
        use super::windows::ProcessExec;

        let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-ancestor-only");
        script_lines.extend([
            // This script's own PowerShell is the recorded root, so it is its own ancestor.
            "$runners = @(Get-CimInstance Win32_Process -Filter \"ProcessId = $PID\" -ErrorAction Stop)".to_owned(),
            "$orphans = @()".to_owned(),
            // Kills are simulated: nothing real is terminated, and this process's own
            // console host, a child of it, "dies" without ending the fixture.
            "Use-ServiceTestSimulatedKill".to_owned(),
            "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
            "$failure = $null; $clock = [Diagnostics.Stopwatch]::StartNew()".to_owned(),
            "try {".to_owned(),
            terminate_runner_tree(),
            "} catch { $failure = $_.Exception.Message }".to_owned(),
            "[pscustomobject]@{ pid = $PID; failure = $failure; elapsedMs = $clock.ElapsedMilliseconds; requested = @($global:ServiceTestKill.requested.Keys) } | ConvertTo-Json -Compress".to_owned(),
        ]);
        let script = script_lines.join("\n");
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the ancestor fixture");
        assert!(
            ok,
            "expected the fixture to report, not fail | received: {output}"
        );
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected an ancestor JSON report | received: {output:?}: {error}")
        });
        let pid = report["pid"].as_u64().expect("the fixture reports its pid");
        let failure = report["failure"].as_str().unwrap_or_default();
        assert!(
            failure.contains(&format!("{pid} powershell.exe")),
            "expected the failure to name the spared ancestor '{pid} powershell.exe' | received: {failure:?}"
        );
        let requested = report["requested"].as_array().cloned().unwrap_or_default();
        assert!(
            !requested.iter().any(|id| id.as_u64() == Some(pid)),
            "expected no kill request for this command's own process {pid} | received: {requested:?}"
        );
        let elapsed = report["elapsedMs"]
            .as_u64()
            .expect("the fixture reports its elapsed time");
        assert!(
            elapsed < 10_000,
            "expected a tree of only ancestors to fail well before the 20000 ms deadline | received: {elapsed} ms ({report})"
        );
    }

    /// The sample a stalled poll attaches to its failure (#2737) must see the
    /// process it was asked about and read the CPU load; otherwise the report
    /// would say "none" about a runner that is alive.
    #[test]
    fn a_stall_sample_names_the_runner_process_and_reads_the_cpu_load() {
        use super::windows::ProcessExec;

        let (_fixture, mut script_lines) = dot_sourced_report_fixtures("win-service-stall-sample");
        script_lines.extend([
            // The script's own PowerShell is the "runner": a process certain to exist.
            "$sample = Get-ServiceTestStallSample $PID".to_owned(),
            "[pscustomobject]@{ pid = $PID; sampled = @($sample.Processes | ForEach-Object { $_.ProcessId }); load = $sample.CpuLoadPercent; report = (Format-ServiceTestStall 'expected X' 1 1 1 $sample.CpuLoadPercent $sample.Processes) } | ConvertTo-Json -Compress -Depth 4".to_owned(),
        ]);
        let script = script_lines.join("\n");
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the stall sample");
        assert!(ok, "expected the stall sample to run | received: {output}");
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected a stall sample JSON report | received: {output:?}: {error}")
        });
        let pid = report["pid"].as_u64().expect("the script reports its pid");
        let sampled = match &report["sampled"] {
            Value::Array(ids) => ids.iter().filter_map(Value::as_u64).collect::<Vec<_>>(),
            // ConvertTo-Json unwraps a one-element array into a bare number.
            single => single.as_u64().into_iter().collect(),
        };
        assert!(
            sampled.contains(&pid),
            "expected the sample to list the queried process {pid} | received: {report}"
        );
        // Some virtualised hosts report no LoadPercentage; the report then prints "unknown".
        assert!(
            report["load"].is_number() || report["load"].is_null(),
            "expected a CPU load percentage or null | received: {report}"
        );
        let text = report["report"].as_str().unwrap_or_default();
        assert!(
            text.contains(&format!("{pid}<-")),
            "expected the report to name process {pid} with its parent | received: {text}"
        );
    }

    /// The survivor report a failed cleanup attaches (#2737) must name each
    /// listed process, report what the retried kill said, and print `none`
    /// for an empty list instead of throwing on the empty pipeline.
    #[test]
    fn a_survivor_report_names_each_process_and_its_retried_kill() {
        use super::windows::ProcessExec;

        let (_fixture, mut script_lines) =
            dot_sourced_report_fixtures("win-service-survivor-report");
        script_lines.extend([
            "$sleeper = Start-Process -FilePath ping.exe -ArgumentList '-n','60','127.0.0.1' -PassThru -WindowStyle Hidden".to_owned(),
            "$row = Get-CimInstance Win32_Process -Filter \"ProcessId = $($sleeper.Id)\" -ErrorAction Stop".to_owned(),
            "[pscustomobject]@{ pid = $sleeper.Id; report = (Get-ServiceTestSurvivorReport @($row)); empty = (Get-ServiceTestSurvivorReport @()); gone = (Get-ServiceTestSurvivorReport @($row)) } | ConvertTo-Json -Compress -Depth 4".to_owned(),
        ]);
        let script = script_lines.join("\n");
        let (ok, output) = ProcessExec
            .run(&script, FIXTURE_SCRIPT_TIMEOUT)
            .expect("PowerShell runs the survivor report");
        assert!(
            ok,
            "expected the survivor report to run | received: {output}"
        );
        let report: Value = serde_json::from_str(&output).unwrap_or_else(|error| {
            panic!("expected a survivor report JSON | received: {output:?}: {error}")
        });
        let pid = report["pid"].as_u64().expect("the script reports its pid");
        let text = report["report"].as_str().unwrap_or_default();
        assert!(
            text.starts_with(&format!("{pid} PING.EXE exited=False"))
                && text.ends_with("retry=stop accepted"),
            "expected '{pid} PING.EXE exited=False handles=<n> retry=stop accepted' | received: {text}"
        );
        assert_eq!(
            report["empty"], "none",
            "expected an empty survivor list to read 'none' | received: {report}"
        );
        // The second report runs after the first one's kill: the process is gone, and the
        // retry must carry Stop-Process's own error instead of raising out of the report.
        let gone = report["gone"].as_str().unwrap_or_default();
        assert!(
            gone.contains(&format!("{pid} PING.EXE")) && gone.contains("retry="),
            "expected a report line for the already-ended {pid} with its retry result | received: {gone}"
        );
    }

    /// A runtime started by hand through the shim, with no task run behind
    /// it: the runner capture finds nothing, so the slot fallback must find
    /// the shim's `cmd.exe` by its command line and end it with its child.
    #[test]
    fn the_slot_fallback_ends_a_shim_run_that_no_task_started() {
        use super::scheduled_task::{SlotProcesses, capture_slot_orphans, terminate_runner_tree};
        use super::windows::ProcessExec;

        let home = scratch_dir("win-service-slot-orphan with O'Brien spaces");
        let slot_dir = home.join("runtime").join("remote");
        std::fs::create_dir_all(&slot_dir).unwrap();
        let shim = slot_dir.join("mangostudio-runtime.cmd");
        std::fs::write(&shim, "@ping -n 120 127.0.0.1 >nul\r\n").unwrap();
        // Keep `serve` bare for the production orphan matcher; `call` preserves the
        // separately quoted shim path without embedding cmd syntax in an argv value.
        let request = ProcessRequest::new(
            "cmd.exe",
            [
                std::ffi::OsString::from("/d"),
                "/c".into(),
                "call".into(),
                shim.as_os_str().into(),
                "serve".into(),
            ],
        );
        let mut orphan = WindowsFixture::spawn(&request).expect("the owned hand-started shim runs");
        let pid = orphan.id();
        let slot_dir_text = slot_dir.to_string_lossy();
        let shim_text = shim.to_string_lossy();
        let slot = SlotProcesses {
            slot_dir: &slot_dir_text,
            shim: &shim_text,
        };
        // One literal per line: `spawn_boundary`'s brace scanner reads line by line.
        let script = [
            FIXTURE_SCRIPT_PREAMBLE.to_owned(),
            PROCESS_LIFETIME_HELPERS.to_owned(),
            "$runners = @()".to_owned(),
            "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
            format!("$ownedRoot = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
            format!("if ($ownedRoot.Count -ne 1) {{ throw ('expected one owned shim CIM row for PID {pid} | received: ' + $ownedRoot.Count) }}"),
            "$leaf = @(); $ready = $false".to_owned(),
            "while ((-not $ready) -and ((Get-Date) -lt $deadline)) { $leaf = @(Find-ServiceTestChildren $ownedRoot[0]); $ready = @($leaf | Where-Object { $_.Name -eq 'PING.EXE' }).Count -gt 0; Start-Sleep -Milliseconds 100 }".to_owned(),
            "if (-not $ready) { throw 'the hand-started shim never started its child' }".to_owned(),
            capture_slot_orphans(&slot),
            format!("if (@($orphans | Where-Object {{ $_.ProcessId -eq {pid} }}).Count -ne 1) {{ throw ('expected the shim cmd.exe {pid} among the orphans | received: ' + (($orphans | ForEach-Object {{ $_.ProcessId }}) -join ',')) }}"),
            "$serviceTestCaptured = @(Capture-ServiceTestIdentities (@($orphans) + @($leaf)))".to_owned(),
            terminate_runner_tree(),
            "Get-ServiceTestReceipt $serviceTestCaptured | ConvertTo-Json -Compress -Depth 5".to_owned(),
        ]
        .join("\n");
        inspect_then_cleanup(&mut orphan, |orphan| {
            orphan.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected hand-started shim cleanup | received: {output}"
                )));
            }
            ensure_stopped(&output).map_err(io::Error::other)
        })
        .unwrap_or_else(|error| {
            panic!("expected shim {pid} and all captured descendants stopped | received: {error}")
        });
    }

    /// Modules of the user and of other products can number in the hundreds, and searching them
    /// takes longer than an operator's command may.
    #[test]
    fn a_script_finds_its_commands_in_the_modules_that_ship_with_windows_alone() {
        use super::windows::ProcessExec;

        let commands = "'Get-ScheduledTask', 'Get-CimInstance', 'ConvertTo-Json', 'Start-Sleep'";
        let script = format!(
            "$ErrorActionPreference = 'Stop'\n$env:PSModulePath -eq \"$PSHOME\\Modules\"\n@({commands} | ForEach-Object {{ Get-Command $_ }}).Count"
        );
        let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT).unwrap();
        assert!(
            ok && output.split_whitespace().eq(["True", "4"]),
            "expected only PowerShell's own module folder and 4 commands in it | received: {ok} {output}"
        );
    }

    #[test]
    fn only_a_missing_task_is_absent_and_a_failed_query_is_an_error() {
        use super::windows::{ProcessExec, status_script};

        let query = |name: &str, setup: &str| {
            let script = status_script().replace(super::scheduled_task::TASK, name);
            ProcessExec
                .run(&format!("{setup}\n{script}"), FIXTURE_SCRIPT_TIMEOUT)
                .unwrap()
        };
        let (found, output) = query("MangoStudio Test Task That Does Not Exist", "");
        assert!(
            found && output.contains(r#""installed":false"#),
            "expected a missing task to be absent | received: {found} {output}"
        );
        for setup in [
            "function Get-ScheduledTask { throw 'the scheduler does not answer' }",
            // An unknown command is `ObjectNotFound` too, like a missing task.
            "function Get-ScheduledTask { Get-NoSuchMangoCommand }",
        ] {
            let (answered, output) = query("unused", setup);
            assert!(
                !answered && !output.contains("installed"),
                "expected {setup:?} to fail the query | received: {answered} {output}"
            );
        }
    }

    /// Without the task there is no telling which processes it runs, so it is left alone.
    #[test]
    fn a_task_that_cannot_be_looked_up_is_not_stopped() {
        use super::scheduled_task::{SlotProcesses, verb_script};
        use super::windows::ProcessExec;

        let slot = SlotProcesses {
            slot_dir: r"C:\mangostudio-test-no-such-slot",
            shim: r"C:\mangostudio-test-no-such-slot\mangostudio-runtime.cmd",
        };
        // Like the real cmdlet, the lookup writes an error that `-ErrorAction` can hide.
        let script = format!(
            "function Get-ScheduledTask {{ [CmdletBinding()] param($TaskPath, $TaskName) Write-Error 'the scheduler does not answer' }}\n\
             function Stop-ScheduledTask {{ throw 'stopped a task that was not looked up' }}\n\
             {}",
            verb_script(ServiceAction::Stop, Duration::from_secs(5), &slot)
        );
        let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT).unwrap();
        assert!(
            !ok && output.contains("the scheduler does not answer"),
            "expected the lookup's own error before any stop | received: {ok} {output}"
        );
    }

    #[test]
    fn a_runner_whose_task_was_deleted_is_ended_with_its_shim() {
        use super::scheduled_task::{SlotProcesses, absent_task_script};
        use super::windows::{ProcessExec, task_arguments};

        let home = scratch_dir("win-service-deleted-runner with O'Brien spaces");
        let slot_dir = home.join("runtime").join("remote");
        std::fs::create_dir_all(&slot_dir).unwrap();
        let shim = slot_dir.join("mangostudio-runtime.cmd");
        std::fs::write(&shim, "@ping -n 120 127.0.0.1 >nul\r\n").unwrap();
        let arguments = task_arguments(&shim, &home, ServiceMode::Serve);
        let request = ProcessRequest::new("powershell.exe", arguments.split(' '));
        let mut runner = WindowsFixture::spawn(&request).expect("the owned runner runs");
        let pid = runner.id();
        let slot_dir_text = slot_dir.to_string_lossy();
        // Paths ignore case on Windows, and `MANGO_HOME` is used as typed.
        let shim_text = shim.to_string_lossy().to_uppercase();
        let slot = SlotProcesses {
            slot_dir: &slot_dir_text,
            shim: &shim_text,
        };
        // One literal per line: `spawn_boundary`'s brace scanner reads line by line.
        let script = [
            FIXTURE_SCRIPT_PREAMBLE.to_owned(),
            PROCESS_LIFETIME_HELPERS.to_owned(),
            "$readyBy = (Get-Date).AddSeconds(20)".to_owned(),
            format!("$ownedRoot = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
            "$leaf = @(); $ready = $false".to_owned(),
            "while ((-not $ready) -and ((Get-Date) -lt $readyBy)) { $leaf = @(Find-ServiceTestChildren $ownedRoot[0]); $ready = @($leaf | Where-Object { $_.Name -eq 'cmd.exe' }).Count -gt 0; Start-Sleep -Milliseconds 100 }".to_owned(),
            "if (-not $ready) { throw 'the runner never started its shim' }".to_owned(),
            "$serviceTestCaptured = @(Capture-ServiceTestIdentities (@($ownedRoot) + @($leaf)))".to_owned(),
            absent_task_script(Duration::from_secs(20), &slot),
            "Get-ServiceTestReceipt $serviceTestCaptured | ConvertTo-Json -Compress -Depth 5".to_owned(),
        ]
        .join("\n");
        inspect_then_cleanup(&mut runner, |runner| {
            runner.start()?;
            let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
            if !ok {
                return Err(io::Error::other(format!(
                    "expected the deleted task's runner to be ended | received: {output}"
                )));
            }
            ensure_stopped(&output).map_err(io::Error::other)
        })
        .unwrap_or_else(|error| {
            panic!("expected runner {pid} and its shim stopped | received: {error}")
        });
    }

    #[test]
    fn owned_fixture_fallback_preserves_failure_and_independently_ends_captured_lifetimes() {
        use super::windows::ProcessExec;

        for early_failure in [true, false] {
            let request = ProcessRequest::new(
                "powershell.exe",
                [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "& cmd.exe /d /c 'ping -n 120 127.0.0.1 >nul'",
                ],
            );
            let mut fixture = WindowsFixture::spawn(&request).expect("owned control starts");
            let pid = fixture.id();
            let script = [
                FIXTURE_SCRIPT_PREAMBLE.to_owned(),
                PROCESS_LIFETIME_HELPERS.to_owned(),
                format!("$root = @(Get-CimInstance Win32_Process -Filter \"ProcessId = {pid}\" -ErrorAction Stop)"),
                "$deadline = (Get-Date).AddSeconds(20)".to_owned(),
                "$shell = @(); $leaf = @(); $ready = $false".to_owned(),
                "while ((-not $ready) -and ((Get-Date) -lt $deadline)) { $shell = @(Find-ServiceTestChildren $root[0]); $leaf = @($shell | ForEach-Object { Find-ServiceTestChildren $_ }); $cmdIds = @($shell | Where-Object { $_.Name -eq 'cmd.exe' } | ForEach-Object { $_.ProcessId }); $ready = @($leaf | Where-Object { ($_.Name -eq 'PING.EXE') -and ($cmdIds -contains $_.ParentProcessId) }).Count -gt 0; Start-Sleep -Milliseconds 100 }".to_owned(),
                "if (-not $ready) { throw 'expected owned control root, shell and leaf ready' }".to_owned(),
                "$captured = @(Capture-ServiceTestIdentities (@($root) + @($shell) + @($leaf)))".to_owned(),
                "Get-ServiceTestReceipt $captured | ConvertTo-Json -Compress -Depth 5".to_owned(),
            ].join("\n");
            let mut original = String::new();
            let result = inspect_then_cleanup(&mut fixture, |fixture| {
                fixture.start()?;
                let (ok, output) = ProcessExec.run(&script, FIXTURE_SCRIPT_TIMEOUT)?;
                if !ok {
                    return Err(io::Error::other(format!(
                        "expected control capture | received: {output}"
                    )));
                }
                // Keep exact pre-fallback evidence. The fallback cannot rewrite this verdict.
                original = output;
                if early_failure {
                    return Err(io::Error::other(
                        "named early CIM failure before production cleanup",
                    ));
                }
                ensure_stopped(&original).map_err(io::Error::other)
            });
            let error = result.expect_err("expected the pre-fallback operation to fail");
            assert!(
                !error.to_string().contains("cleanup also failed"),
                "received: {error}"
            );
            if early_failure {
                assert_eq!(
                    error.to_string(),
                    "named early CIM failure before production cleanup"
                );
            }
            let refusal = ensure_stopped(&original).expect_err("expected live receipt refused");
            assert!(
                refusal.contains("received same-lifetime survivors:"),
                "expected a survivor refusal | received: {refusal}"
            );
            if !early_failure {
                assert_eq!(error.to_string(), refusal);
            }
            let report: Value =
                serde_json::from_str(&original).expect("control captured native identities");
            ensure_live_control(&original, pid).unwrap_or_else(|error| {
                panic!("expected complete live fallback control | received: {error}")
            });
            let captured = crate::powershell::ps_quote(&report["captured"].to_string());
            let verify = format!(
                "$ErrorActionPreference = 'Stop'\n{PROCESS_LIFETIME_HELPERS}\n$captured = {captured} | ConvertFrom-Json\nGet-ServiceTestReceipt $captured | ConvertTo-Json -Compress -Depth 5"
            );
            let (ok, output) = ProcessExec
                .run(&verify, FIXTURE_SCRIPT_TIMEOUT)
                .expect("independent CIM post-fallback query");
            assert!(ok, "expected independent native query | received: {output}");
            ensure_capture_unchanged(&original, &output).unwrap_or_else(|error| {
                panic!(
                    "expected all original native lifetimes gone after fallback | received: {error}"
                )
            });
        }
    }

    #[test]
    fn encoded_runner_relaunches_after_failures_without_exposing_credentials() {
        use super::windows::{install_script, task_runner};
        let shim =
            Path::new(r"C:\Users\O'Brien & Sons\Mango\runtime\remote\mangostudio-runtime.cmd");
        let home = Path::new(r"C:\Users\O'Brien & Sons\Mango");
        let runner = task_runner(shim, home, ServiceMode::Connect);
        assert!(runner.contains("O''Brien & Sons"));
        // Only a clean exit ends the runner: Task Scheduler does not retry a failed task.
        assert_eq!(runner.matches("exit 0").count(), 1);
        assert!(runner.contains("if ($LASTEXITCODE -eq 0) { exit 0 }"));
        assert!(runner.contains("if ($LASTEXITCODE -eq 75) { 250 } else { 30000 }"));
        assert!(runner.contains("$env:MANGO_HOME"));
        let install = install_script(shim, home, ServiceMode::Connect).unwrap();
        assert!(install.contains("New-ScheduledTaskPrincipal"));
        assert!(install.contains("-LogonType Interactive -RunLevel Limited"));
        assert!(install.contains("-MultipleInstances IgnoreNew"));
        assert!(!install.contains("pairingToken"));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_manager_command_past_its_timeout_is_killed_and_named() {
        let mut child = Command::new("sleep")
            .arg("60")
            .spawn()
            .expect("spawn sleep");
        let error = wait_bounded(&mut child, Duration::from_millis(100), || {
            "sleep 60".to_owned()
        })
        .expect_err("sleep 60 outlives the timeout");
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(
            error.to_string() == "sleep 60 exceeded 100ms",
            "expected the command and its timeout named | received: {error}"
        );
        let status = child.try_wait().expect("the child was reaped");
        assert!(
            status.is_some_and(|status| !status.success()),
            "expected the child killed and reaped | received: {status:?}"
        );
    }

    #[test]
    fn a_manager_command_that_ends_in_time_reports_its_own_status() {
        let mut child = Command::new("false").spawn().expect("spawn false");
        let status =
            wait_bounded(&mut child, COMMAND_TIMEOUT, String::new).expect("false ends in time");
        assert_eq!(status.code(), Some(1));
    }

    #[cfg(target_os = "linux")]
    use crate::runtime_home::{write_runtime_slot_config, write_runtime_slot_credentials};
    #[cfg(target_os = "linux")]
    use crate::test_support::scratch_dir;
    #[cfg(target_os = "linux")]
    use std::sync::Mutex;

    #[cfg(target_os = "linux")]
    fn answered(code: i32, stdout: &str, stderr: &str) -> io::Result<ExecOutput> {
        Ok(ExecOutput {
            code: Some(code),
            stdout: stdout.to_owned(),
            stderr: stderr.to_owned(),
        })
    }

    /// Records every call and succeeds, as a manager with a running job would.
    #[cfg(target_os = "linux")]
    struct FakeExec(Mutex<Vec<String>>);
    #[cfg(target_os = "linux")]
    impl Exec for FakeExec {
        fn run_within(
            &self,
            _timeout: Duration,
            program: &str,
            args: &[&str],
        ) -> io::Result<ExecOutput> {
            let mut calls = self.0.lock().unwrap();
            // launchd lists a job until a `bootout`, and again from the next `bootstrap`.
            let booted_out = calls
                .iter()
                .rfind(|call| call.contains("bootout") || call.contains("bootstrap"))
                .is_some_and(|call| call.contains("bootout"));
            calls.push(format!("{program} {}", args.join(" ")));
            let stdout = match (program, args.first()) {
                ("id", _) => "501\n",
                ("launchctl", Some(&"print")) if booted_out => return answered(113, "", ""),
                ("launchctl", Some(&"print")) => "state = running",
                ("loginctl", Some(&"show-user")) => "Linger=yes\n",
                _ => "",
            };
            answered(0, stdout, "")
        }
    }

    /// A [`FakeExec`] with scripted failures: each `(word, code, stderr)` answers the next call
    /// whose arguments include `word`, once, in order. It records timeouts and waits, and never
    /// sleeps.
    #[cfg(target_os = "linux")]
    struct ScriptedExec {
        answers: Mutex<Vec<(&'static str, i32, &'static str)>>,
        inner: FakeExec,
        timeouts: Mutex<Vec<Duration>>,
        sleeps: Mutex<Vec<u128>>,
    }
    #[cfg(target_os = "linux")]
    impl ScriptedExec {
        fn new(answers: &[(&'static str, i32, &'static str)]) -> Self {
            Self {
                answers: Mutex::new(answers.to_vec()),
                inner: FakeExec(Mutex::new(Vec::new())),
                timeouts: Mutex::new(Vec::new()),
                sleeps: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.inner.0.lock().unwrap().clone()
        }
    }
    #[cfg(target_os = "linux")]
    impl Exec for ScriptedExec {
        fn run_within(
            &self,
            timeout: Duration,
            program: &str,
            args: &[&str],
        ) -> io::Result<ExecOutput> {
            let usual = self.inner.run_within(timeout, program, args)?;
            self.timeouts.lock().unwrap().push(timeout);
            let mut answers = self.answers.lock().unwrap();
            match answers.iter().position(|(word, ..)| args.contains(word)) {
                Some(index) => {
                    let (_, code, stderr) = answers.remove(index);
                    answered(code, "", stderr)
                }
                None => Ok(usual),
            }
        }

        fn sleep(&self, delay: Duration) {
            self.sleeps.lock().unwrap().push(delay.as_millis());
        }
    }

    #[cfg(target_os = "linux")]
    struct NoBusExec;
    #[cfg(target_os = "linux")]
    impl Exec for NoBusExec {
        fn run_within(
            &self,
            _timeout: Duration,
            _program: &str,
            _args: &[&str],
        ) -> io::Result<ExecOutput> {
            answered(1, "", "Failed to connect to bus")
        }
    }

    #[test]
    fn a_manager_command_reports_its_exit_code_and_both_streams() {
        let output = ProcessExec
            .run("sh", &["-c", "echo said; echo refused >&2; exit 5"])
            .expect("run sh");
        assert_eq!(
            (output.code, output.stdout.as_str(), output.stderr.as_str()),
            (Some(5), "said\n", "refused\n")
        );
    }

    #[test]
    fn systemd_unit_names_current_and_thirty_second_stop_cap() {
        let text = render_systemd(
            Path::new("/tmp/remote/current/mangostudio-runtime"),
            Path::new("/tmp"),
            ServiceMode::Connect,
        );
        assert!(text.contains("ExecStart=/tmp/remote/current/mangostudio-runtime connect"));
        assert!(text.contains("TimeoutStopSec=30s"));
        assert!(text.contains("KillMode=mixed"));
    }

    #[test]
    fn systemd_unit_keeps_a_dollar_in_the_program_path() {
        let text = render_systemd(
            Path::new("/tmp/a$b/remote/current/mangostudio-runtime"),
            Path::new("/tmp/a$b"),
            ServiceMode::Connect,
        );
        assert!(
            text.contains("ExecStart=/tmp/a$b/remote/current/mangostudio-runtime connect"),
            "expected ExecStart with the path's `$` as written; received unit:\n{text}"
        );
    }

    #[test]
    fn launchd_plist_names_current_and_thirty_second_stop_cap() {
        let text = render_launchd(
            Path::new("/tmp/mango & co/remote/current/mangostudio-runtime"),
            Path::new("/tmp/mango & co"),
            ServiceMode::Serve,
        );
        assert!(text.contains("/current/mangostudio-runtime"));
        assert!(text.contains("/tmp/mango &amp; co/remote/current"));
        assert!(text.contains("<key>ExitTimeOut</key><integer>30</integer>"));
    }

    /// The service manager starts the runtime without the shell's environment, so a runtime
    /// installed under a custom `MANGO_HOME` would otherwise read `~/.mango`.
    #[test]
    fn units_carry_the_mango_home_they_were_installed_under() {
        let home = Path::new(r#"/data/50% o'mango $home "x""#);
        let binary = home.join("runtime/remote/current/mangostudio-runtime");
        let systemd = render_systemd(&binary, home, ServiceMode::Connect);
        let expected = r#"Environment="MANGO_HOME=/data/50%% o'mango $home \"x\"""#;
        assert!(
            systemd.lines().any(|line| line == expected),
            "expected the line {expected} | received unit:\n{systemd}"
        );
        let launchd = render_launchd(&binary, home, ServiceMode::Connect);
        let expected = "<key>EnvironmentVariables</key><dict><key>MANGO_HOME</key>\
                        <string>/data/50% o'mango $home &quot;x&quot;</string></dict>";
        assert!(
            launchd.contains(expected),
            "expected {expected} | received plist:\n{launchd}"
        );
    }

    /// Units written before `MANGO_HOME` was added stay on disk until the next install.
    #[test]
    fn the_mode_is_read_from_units_with_and_without_a_mango_home() {
        let home = Path::new("/data/mango");
        let binary = home.join("runtime/remote/current/mangostudio-runtime");
        for mode in [ServiceMode::Connect, ServiceMode::Serve] {
            let systemd = render_systemd(&binary, home, mode);
            let launchd = render_launchd(&binary, home, mode);
            let old_systemd = systemd.replace("Environment=MANGO_HOME=/data/mango\n", "");
            let old_launchd = launchd.replace(
                "<key>EnvironmentVariables</key><dict><key>MANGO_HOME</key>\
                 <string>/data/mango</string></dict>",
                "",
            );
            assert!(
                !old_systemd.contains("MANGO_HOME") && !old_launchd.contains("MANGO_HOME"),
                "expected old units without MANGO_HOME | received:\n{old_systemd}\n{old_launchd}"
            );
            for body in [&systemd, &launchd, &old_systemd, &old_launchd] {
                let received = mode_from_unit_body(body);
                assert!(
                    received == Some(mode),
                    "expected mode {} | received {:?} from:\n{body}",
                    mode.as_str(),
                    received.map(ServiceMode::as_str)
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    const TARGET: &str = "gui/501/com.mangostudio.runtime";

    #[cfg(target_os = "linux")]
    #[test]
    fn launchd_stop_reports_a_failed_bootout_when_job_is_still_loaded() {
        let loaded = ScriptedExec::new(&[
            ("bootout", 1, "Boot-out failed: 1: not permitted"),
            ("print", 0, ""),
        ]);
        let error = stop_launchd(&loaded, TARGET).expect_err("the job is still loaded");
        assert!(
            error
                .to_string()
                .contains("Boot-out failed: 1: not permitted"),
            "expected the manager's text | received: {error}"
        );
        assert!(
            loaded.sleeps.lock().unwrap().is_empty(),
            "expected no wait for a refusal that is not transient"
        );
        let absent = ScriptedExec::new(&[("bootout", 3, ""), ("print", 113, "")]);
        stop_launchd(&absent, TARGET).expect("a job that is not loaded is already stopped");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn launchd_stop_waits_for_a_job_that_is_still_exiting() {
        let exiting = ScriptedExec::new(&[
            ("bootout", 37, ""),
            ("print", 0, ""),
            ("print", 0, ""),
            ("print", 113, ""),
        ]);
        stop_launchd(&exiting, TARGET).expect("the job left its domain");
        assert_eq!(*exiting.sleeps.lock().unwrap(), [250, 500]);
        let timeout = exiting.timeouts.lock().unwrap()[0];
        assert!(
            timeout > STOP_GRACE,
            "expected bootout to get more than {STOP_GRACE:?} | received: {timeout:?}"
        );
    }

    /// A home whose launchd install passes every precondition.
    #[cfg(target_os = "linux")]
    fn launchd_home(name: &str) -> crate::test_support::ScratchDir {
        configured_home(
            name,
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[("pairingToken", Some(json!("pairing")))],
            true,
        )
    }

    #[cfg(target_os = "linux")]
    fn launchd(
        action: ServiceAction,
        force: bool,
        home: &Path,
        exec: &ScriptedExec,
    ) -> io::Result<Value> {
        operate_launchd(action, None, force, home, home, exec)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_launchd_reinstall_waits_for_the_old_job_and_starts_the_new_one_once() {
        let home = launchd_home("service-launchd-reinstall");
        // `bootout` succeeds while the old runtime is still stopping.
        let exec = ScriptedExec::new(&[("print", 0, ""), ("print", 0, "")]);
        launchd(ServiceAction::Install, false, &home, &exec).expect("the new job loads");
        let print = format!("launchctl print {TARGET}");
        assert_eq!(
            exec.calls(),
            [
                "id -u".to_owned(),
                format!("launchctl bootout {TARGET}"),
                print.clone(),
                print.clone(),
                print,
                format!(
                    "launchctl bootstrap gui/501 {}",
                    launchd_plist_path(&home).display()
                ),
            ]
        );
        assert_eq!(*exec.sleeps.lock().unwrap(), [250, 500]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_launchd_job_that_never_stops_fails_the_reinstall_after_the_stop_limit() {
        let home = launchd_home("service-launchd-stuck");
        let exec = ScriptedExec::new(&[("print", 0, ""); 100]);
        let error = launchd(ServiceAction::Install, false, &home, &exec)
            .expect_err("the old job never goes");
        assert!(
            error.to_string().contains("expected it to have stopped"),
            "expected the job named as still there | received: {error}"
        );
        let waited: u128 = exec.sleeps.lock().unwrap().iter().sum();
        let limit = STOP_COMMAND_TIMEOUT.as_millis();
        assert!(
            (limit..limit + LAUNCHD_RETRY_DELAY.as_millis()).contains(&waited),
            "expected a wait of about {limit} ms | received: {waited} ms"
        );
        assert!(!exec.calls().iter().any(|call| call.contains("bootstrap")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_failed_launchd_bootstrap_is_reported_without_a_kickstart() {
        const REFUSED: &str = "Bootstrap failed: 78: Function not implemented";
        let home = launchd_home("service-launchd-refused");
        let exec = ScriptedExec::new(&[("bootstrap", 78, REFUSED)]);
        let error =
            launchd(ServiceAction::Install, false, &home, &exec).expect_err("bootstrap fails");
        assert!(
            error.to_string().contains(REFUSED),
            "expected the manager's text | received: {error}"
        );
        assert!(!exec.calls().iter().any(|call| call.contains("kickstart")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_launchd_restart_outlasts_the_stop_grace() {
        let home = launchd_home("service-launchd-restart-limit");
        let exec = ScriptedExec::new(&[]);
        launchd(ServiceAction::Restart, false, &home, &exec).unwrap();
        assert_eq!(
            exec.calls().last(),
            Some(&format!("launchctl kickstart -k {TARGET}"))
        );
        let timeout = *exec.timeouts.lock().unwrap().last().unwrap();
        assert!(
            timeout > STOP_GRACE,
            "expected the kickstart to get more than {STOP_GRACE:?} | received: {timeout:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_forced_launchd_stop_boots_the_job_out_and_start_loads_it_again() {
        let home = scratch_dir("service-launchd-force");
        let stop = ScriptedExec::new(&[]);
        launchd(ServiceAction::Stop, true, &home, &stop).unwrap();
        assert_eq!(
            stop.calls(),
            [
                "id -u".to_owned(),
                format!("launchctl kill SIGKILL {TARGET}"),
                format!("launchctl bootout {TARGET}"),
                format!("launchctl print {TARGET}"),
            ]
        );

        let start = ScriptedExec::new(&[("print", 113, "")]);
        launchd(ServiceAction::Start, false, &home, &start).unwrap();
        assert_eq!(
            start.calls(),
            [
                "id -u".to_owned(),
                format!("launchctl print {TARGET}"),
                format!(
                    "launchctl bootstrap gui/501 {}",
                    launchd_plist_path(&home).display()
                ),
            ]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn restart_is_nonblocking_and_stop_asks_supervisor_once() {
        let home = scratch_dir("service-actions");
        fs::create_dir_all(&*home).unwrap();
        let exec = ScriptedExec::new(&[]);
        for (action, force) in [
            (ServiceAction::Restart, false),
            (ServiceAction::Stop, false),
            (ServiceAction::Stop, true),
            (ServiceAction::Start, false),
        ] {
            operate(action, None, force, &home, &home, &exec).unwrap();
        }
        assert_eq!(
            exec.calls(),
            [
                "systemctl --user --no-block restart mangostudio-runtime.service",
                "systemctl --user stop mangostudio-runtime.service",
                "systemctl --user --no-block stop mangostudio-runtime.service",
                "systemctl --user kill --signal=SIGKILL mangostudio-runtime.service",
                "systemctl --user start mangostudio-runtime.service",
            ]
        );
        let timeout = exec.timeouts.lock().unwrap()[1];
        assert!(
            timeout > STOP_GRACE,
            "expected a blocking stop to get more than {STOP_GRACE:?} | received: {timeout:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_forced_stop_waits_for_the_unit_when_the_kill_signals_nothing() {
        let home = scratch_dir("service-force-nothing");
        let exec = ScriptedExec::new(&[("kill", 1, "Failed to kill unit")]);
        operate(ServiceAction::Stop, None, true, &home, &home, &exec).unwrap();
        assert_eq!(
            exec.calls().last().map(String::as_str),
            Some("systemctl --user stop mangostudio-runtime.service")
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_failed_stop_reports_the_managers_text() {
        let home = scratch_dir("service-stop-text");
        let exec = ScriptedExec::new(&[("stop", 5, "Unit is not loaded.")]);
        let error = operate(ServiceAction::Stop, None, false, &home, &home, &exec)
            .expect_err("the manager refused the stop");
        assert!(
            error.to_string().contains("(exit 5)")
                && error.to_string().ends_with(": Unit is not loaded."),
            "expected the exit code and the manager's text | received: {error}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_refused_linger_names_the_command_that_needs_root() {
        for said in [
            "Could not enable linger: Access denied",
            "Interactive authentication required.",
        ] {
            let warning = linger_warning(&answered(1, "", said)).unwrap_or_default();
            assert!(
                warning.ends_with("sudo loginctl enable-linger $USER"),
                "expected the root command for {said:?} | received: {warning:?}"
            );
        }
        let other = linger_warning(&answered(1, "", "bus is gone")).unwrap_or_default();
        assert!(
            other.ends_with(": bus is gone"),
            "expected the manager's text | received: {other:?}"
        );
        assert_eq!(linger_warning(&answered(0, "", "")), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn uninstall_reports_a_manager_failure_before_removing_the_unit() {
        let home = scratch_dir("service-uninstall-failure");
        let path = unit_path(&home);
        write_unit(&path, "[Service]\n").unwrap();
        let failing = ScriptedExec::new(&[("disable", 1, "")]);
        let error = operate(
            ServiceAction::Uninstall,
            None,
            false,
            &home,
            &home,
            &failing,
        )
        .unwrap_err();
        assert!(error.to_string().contains("disable"));
        assert!(path.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_requires_answered_consent_and_publishes_a_current_unit() {
        let home = scratch_dir("service-install");
        fs::create_dir_all(&home).unwrap();
        let source = home.join("downloaded-runtime");
        fs::write(&source, b"runtime bytes").unwrap();
        super::super::install_source(&source, RuntimeSlot::Remote, "1.2.3", &home).unwrap();
        let fake = FakeExec(Mutex::new(Vec::new()));
        let refused = operate(
            ServiceAction::Install,
            Some(ServiceMode::Connect),
            false,
            &home,
            &home,
            &fake,
        )
        .unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied);
        assert!(!unit_path(&home).exists());

        write_runtime_slot_config(
            RuntimeSlot::Remote,
            &home,
            &[
                ("setup", Some(json!({"state":"configured","by":"cli"}))),
                ("hubUrl", Some(json!("wss://hub.example"))),
            ],
        )
        .unwrap();
        write_runtime_slot_credentials(
            RuntimeSlot::Remote,
            &home,
            &[("pairingToken", Some(json!("stored-token")))],
        )
        .unwrap();
        let slot = home.join("runtime/remote");
        let config = fs::read(slot.join("runtime.json")).unwrap();
        let credentials = fs::read(slot.join("credentials.json")).unwrap();
        let no_bus = operate(
            ServiceAction::Install,
            Some(ServiceMode::Connect),
            false,
            &home,
            &home,
            &NoBusExec,
        )
        .unwrap_err();
        assert!(no_bus.to_string().contains("show-environment"));
        assert!(!unit_path(&home).exists());
        operate(
            ServiceAction::Install,
            Some(ServiceMode::Connect),
            false,
            &home,
            &home,
            &fake,
        )
        .unwrap();
        let body = fs::read_to_string(unit_path(&home)).unwrap();
        assert!(body.contains("/current/mangostudio-runtime connect"));
        assert!(!body.contains("stored-token"));
        assert_eq!(
            *fake.0.lock().unwrap(),
            vec![
                "systemctl --user show-environment",
                "systemctl --user daemon-reload",
                "systemctl --user enable --now mangostudio-runtime.service",
                "loginctl enable-linger",
            ]
        );
        let lifecycle_start = fake.0.lock().unwrap().len();

        let status = operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap();
        for field in [
            "installed",
            "enabled",
            "running",
            "execUsesCurrent",
            "currentBinaryPresent",
        ] {
            assert_eq!(status[field], true, "service status {field}");
        }
        assert_eq!(status["linger"], true, "service status linger");
        for action in [
            ServiceAction::Start,
            ServiceAction::Restart,
            ServiceAction::Stop,
            ServiceAction::Uninstall,
        ] {
            operate(action, None, false, &home, &home, &fake).unwrap();
        }
        assert!(!unit_path(&home).exists());
        assert_eq!(fs::read(slot.join("runtime.json")).unwrap(), config);
        assert_eq!(
            fs::read(slot.join("credentials.json")).unwrap(),
            credentials
        );
        assert_eq!(
            &fake.0.lock().unwrap()[lifecycle_start..],
            [
                "systemctl --user show-environment",
                "systemctl --user is-enabled mangostudio-runtime.service",
                "systemctl --user is-active mangostudio-runtime.service",
                "id -u",
                "loginctl show-user 501 -p Linger",
                "systemctl --user start mangostudio-runtime.service",
                "systemctl --user --no-block restart mangostudio-runtime.service",
                "systemctl --user stop mangostudio-runtime.service",
                "systemctl --user disable mangostudio-runtime.service",
                "systemctl --user --no-block stop mangostudio-runtime.service",
                "systemctl --user daemon-reload",
            ]
        );
    }

    /// A remote slot with setup answered, `config` merged into
    /// `runtime.json`, `credentials` stored, and (when `publish`) a binary
    /// published through `current`.
    #[cfg(target_os = "linux")]
    fn configured_home(
        name: &str,
        config: &[(&str, Option<Value>)],
        credentials: &[(&str, Option<Value>)],
        publish: bool,
    ) -> crate::test_support::ScratchDir {
        let home = scratch_dir(name);
        fs::create_dir_all(&*home).unwrap();
        let mut update = vec![("setup", Some(json!({"state":"configured","by":"cli"})))];
        update.extend_from_slice(config);
        write_runtime_slot_config(RuntimeSlot::Remote, &home, &update).unwrap();
        if !credentials.is_empty() {
            write_runtime_slot_credentials(RuntimeSlot::Remote, &home, credentials).unwrap();
        }
        if publish {
            let source = home.join("downloaded-runtime");
            fs::write(&source, b"runtime bytes").unwrap();
            super::super::install_source(&source, RuntimeSlot::Remote, "1.2.3", &home).unwrap();
        }
        home
    }

    #[cfg(target_os = "linux")]
    fn assert_matches_status_schema(status: &Value) {
        let verdict = mangostudio_runtime_contract::schemas::validate_runtime_home(
            mangostudio_runtime_contract::schemas::RuntimeHomeDocument::ServiceStatus,
            status,
        );
        assert!(
            verdict.is_ok(),
            "expected a RuntimeServiceStatusSchema-valid status | received: {status} ({verdict:?})"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn status_mode_comes_from_the_installed_unit_before_the_config() {
        let home = configured_home(
            "service-status-mode",
            &[
                ("hubUrl", Some(json!("wss://hub.example"))),
                ("serveListen", Some(json!("0.0.0.0:8787"))),
            ],
            &[],
            false,
        );
        let fake = FakeExec(Mutex::new(Vec::new()));
        let unconfigured =
            operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap();
        assert!(
            unconfigured["mode"].is_null(),
            "expected mode: null with both modes configured and no unit | received: {}",
            unconfigured["mode"]
        );

        let binary = slot_current_binary_path(RuntimeSlot::Remote, &home);
        write_unit(
            &unit_path(&home),
            &render_systemd(&binary, &home, ServiceMode::Serve),
        )
        .unwrap();
        let installed = operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap();
        assert!(
            installed["mode"] == "serve",
            "expected mode: serve from the unit | received: {}",
            installed["mode"]
        );

        let connect_only = configured_home(
            "service-status-config-mode",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[],
            false,
        );
        let inferred = operate(
            ServiceAction::Status,
            None,
            false,
            &connect_only,
            &connect_only,
            &NoBusExec,
        )
        .unwrap();
        assert!(
            inferred["mode"] == "connect",
            "expected mode: connect inferred from hubUrl | received: {}",
            inferred["mode"]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn status_json_matches_the_shared_runtime_service_status_schema() {
        let home = configured_home(
            "service-status-schema",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[("pairingToken", Some(json!("stored-token")))],
            true,
        );
        let fake = FakeExec(Mutex::new(Vec::new()));
        assert_matches_status_schema(
            &operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap(),
        );
        assert_matches_status_schema(
            &operate(ServiceAction::Status, None, false, &home, &home, &NoBusExec).unwrap(),
        );
        operate(ServiceAction::Install, None, false, &home, &home, &fake).unwrap();
        assert_matches_status_schema(
            &operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap(),
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reinstalling_restarts_the_service_only_when_its_unit_changed() {
        let home = configured_home(
            "service-reinstall",
            &[
                ("hubUrl", Some(json!("wss://hub.example"))),
                ("serveListen", Some(json!("0.0.0.0:8787"))),
            ],
            &[
                ("pairingToken", Some(json!("pairing"))),
                ("serveToken", Some(json!("serving"))),
            ],
            true,
        );
        let enable_now = "systemctl --user enable --now mangostudio-runtime.service";
        let enable = "systemctl --user enable mangostudio-runtime.service";
        let restart = "systemctl --user --no-block restart mangostudio-runtime.service";
        for (step, mode, expected) in [
            ("a first install", ServiceMode::Connect, vec![enable_now]),
            (
                "an unchanged reinstall",
                ServiceMode::Connect,
                vec![enable_now],
            ),
            ("a changed mode", ServiceMode::Serve, vec![enable, restart]),
        ] {
            let fake = FakeExec(Mutex::new(Vec::new()));
            operate(
                ServiceAction::Install,
                Some(mode),
                false,
                &home,
                &home,
                &fake,
            )
            .unwrap();
            let calls = fake.0.lock().unwrap();
            let received: Vec<_> = calls
                .iter()
                .map(String::as_str)
                .filter(|call| call.contains(" enable ") || call.contains(" restart "))
                .collect();
            assert_eq!(
                received, expected,
                "expected {step} to run {expected:?} | received: {received:?}"
            );
        }

        let body = fs::read_to_string(unit_path(&home)).unwrap();
        assert!(
            body.contains("/current/mangostudio-runtime serve\n"),
            "expected the rewritten unit to run serve | received:\n{body}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_reports_a_failed_enable() {
        let home = configured_home(
            "service-enable-failure",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[("pairingToken", Some(json!("pairing")))],
            true,
        );
        let exec = ScriptedExec::new(&[("enable", 1, "")]);
        let error = operate(ServiceAction::Install, None, false, &home, &home, &exec)
            .expect_err("a failed enable must fail the install");
        assert!(
            error.to_string().contains("enable"),
            "expected an error naming enable | received: {error}"
        );
        let calls = exec.calls();
        assert!(
            calls.last().map(String::as_str)
                == Some("systemctl --user enable --now mangostudio-runtime.service"),
            "expected the install to stop at enable | received: {calls:?}"
        );
    }

    /// The unit already has its new text after any of these failures, so the text alone cannot
    /// tell the next install that the running service is still on the old one.
    #[cfg(target_os = "linux")]
    #[test]
    fn installing_again_finishes_a_change_that_failed_halfway() {
        for failing in ["daemon-reload", "enable", "restart"] {
            let home = configured_home(
                &format!("service-half-{failing}"),
                &[
                    ("hubUrl", Some(json!("wss://hub.example"))),
                    ("serveListen", Some(json!("0.0.0.0:8787"))),
                ],
                &[
                    ("pairingToken", Some(json!("pairing"))),
                    ("serveToken", Some(json!("serving"))),
                ],
                true,
            );
            let install = |mode, exec: &ScriptedExec| {
                operate(
                    ServiceAction::Install,
                    Some(mode),
                    false,
                    &home,
                    &home,
                    exec,
                )
            };
            install(ServiceMode::Connect, &ScriptedExec::new(&[])).unwrap();
            install(ServiceMode::Serve, &ScriptedExec::new(&[(failing, 1, "")]))
                .expect_err("the manager refused a step of the change");

            for (attempt, restarts) in [("the next install", 1), ("the one after it", 0)] {
                let exec = ScriptedExec::new(&[]);
                install(ServiceMode::Serve, &exec).unwrap();
                let calls = exec.calls();
                let received = calls
                    .iter()
                    .filter(|call| call.contains(" restart "))
                    .count();
                assert_eq!(
                    received, restarts,
                    "expected {attempt} after a failed {failing} to restart the service \
                     {restarts} time(s) | received: {calls:?}"
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_refuses_a_missing_current_binary_before_any_manager_call() {
        let home = configured_home(
            "service-binary-missing",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[("pairingToken", Some(json!("pairing")))],
            false,
        );
        let fake = FakeExec(Mutex::new(Vec::new()));
        let error = operate(ServiceAction::Install, None, false, &home, &home, &fake)
            .expect_err("no binary through current must refuse the install");
        assert!(
            error.kind() == io::ErrorKind::NotFound
                && error.to_string().contains("install --slot remote"),
            "expected NotFound naming `install --slot remote` | received: {:?} {error}",
            error.kind()
        );
        assert!(
            !unit_path(&home).exists(),
            "expected no unit written | received: one"
        );
        let calls = fake.0.lock().unwrap();
        assert!(
            calls.is_empty(),
            "expected no manager calls | received: {calls:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_with_neither_mode_configured_names_both() {
        let home = configured_home("service-neither-mode", &[], &[], false);
        let error = configured_mode(None, &home).expect_err("no mode is configured");
        assert!(
            error.kind() == io::ErrorKind::InvalidInput
                && error
                    .to_string()
                    .contains("neither connect nor serve is configured"),
            "expected InvalidInput naming neither mode | received: {:?} {error}",
            error.kind()
        );
        let both = configured_home(
            "service-both-modes",
            &[
                ("hubUrl", Some(json!("wss://hub.example"))),
                ("serveListen", Some(json!("0.0.0.0:8787"))),
            ],
            &[],
            false,
        );
        let error = configured_mode(None, &both).expect_err("both modes are configured");
        assert!(
            error
                .to_string()
                .contains("expected --mode connect or --mode serve"),
            "expected the refusal to ask for --mode | received: {error}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn install_refuses_an_unconfigured_mode_and_an_unusable_credential() {
        let home = configured_home(
            "service-unconfigured-mode",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[("pairingToken", Some(json!("pairing")))],
            true,
        );
        let error = check_install(ServiceMode::Serve, &home).expect_err("serve is unconfigured");
        assert!(
            error.to_string().contains("expected serveListen"),
            "expected the refusal to name serveListen | received: {error}"
        );

        let secret = "future-token-marker";
        fs::write(
            home.join("runtime/remote/credentials.json"),
            format!(r#"{{"schemaVersion":2,"pairingToken":"{secret}"}}"#),
        )
        .unwrap();
        let error = check_install(ServiceMode::Connect, &home)
            .expect_err("a refused credentials file must refuse the install");
        let message = error.to_string();
        for expected in [
            "schemaVersion 2",
            "Move it aside, then run \"mangostudio-runtime connect\"",
        ] {
            assert!(
                message.contains(expected),
                "expected refusal containing: {expected} | received: {message}"
            );
        }
        assert!(
            !message.contains(secret),
            "expected no stored token in the refusal | received: {message}"
        );
    }

    /// `serve --token -` does not store its token, so telling the operator to run serve "with its
    /// token" leads back to the same refusal.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_missing_token_names_the_run_that_stores_one() {
        for (mode, expected) in [
            (
                ServiceMode::Connect,
                "connect needs pairingToken; run connect once with its token",
            ),
            (
                ServiceMode::Serve,
                "serve needs serveToken; run serve once without --token",
            ),
        ] {
            let home = configured_home(
                "service-missing-token",
                &[
                    ("hubUrl", Some(json!("wss://hub.example"))),
                    ("serveListen", Some(json!("0.0.0.0:8787"))),
                ],
                &[],
                true,
            );
            let error = check_install(mode, &home).expect_err("no token is stored");
            assert!(
                error.to_string().starts_with(expected),
                "expected a refusal starting with: {expected} | received: {error}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_uses_current_is_false_for_a_unit_pointing_at_another_homes_current() {
        let home = configured_home(
            "service-foreign-home",
            &[("hubUrl", Some(json!("wss://hub.example")))],
            &[],
            true,
        );
        let foreign = scratch_dir("service-foreign-home-other");
        let foreign_binary = slot_current_binary_path(RuntimeSlot::Remote, &foreign);
        write_unit(
            &unit_path(&home),
            &render_systemd(&foreign_binary, &foreign, ServiceMode::Connect),
        )
        .unwrap();
        let fake = FakeExec(Mutex::new(Vec::new()));
        let status = operate(ServiceAction::Status, None, false, &home, &home, &fake).unwrap();
        assert!(
            status["execUsesCurrent"] == false,
            "expected execUsesCurrent: false for another home's current | received: {}",
            status["execUsesCurrent"]
        );
    }
}
