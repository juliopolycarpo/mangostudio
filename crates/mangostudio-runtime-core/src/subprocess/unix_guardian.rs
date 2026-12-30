//! Unix process-group containment owned by a small post-fork guardian.
//!
//! The runtime process prepares every allocation, environment entry, and descriptor before
//! forking. The guardian, its parent-death watchdog, and the target then use only direct libc
//! calls. The target creates its own process group while it is still held behind a start gate;
//! the watchdog receives that group before the runtime can release `execve`. The watchdog stays
//! alive until the runtime acknowledges final capture, which closes the leader-exit gap for
//! ordinary descendants that do not retain stdout or stderr.

#![cfg(unix)]
#![allow(
    unsafe_code,
    unsafe_op_in_unsafe_fn,
    reason = "the guardian's post-fork path is deliberately limited to async-signal-safe libc calls"
)]

use std::ffi::{CString, OsStr};
use std::io;
#[cfg(any(target_os = "linux", target_os = "android"))]
use std::ops::ControlFlow;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::pin::Pin;
use std::process::ExitStatus;
use std::sync::{Mutex, OnceLock};
use std::task::{Context, Poll};

use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::unix::pipe::{Receiver, Sender};
use tokio::task::JoinHandle;

use super::{ProcessRequest, ProcessStdin};
use crate::blocking::run_blocking;

const READY: u8 = b'R';
const RELEASE: u8 = b'G';
const FINALIZE: u8 = b'F';
/// [`FINALIZE`], plus: kill the session escapees this guardian adopted. Sent only for a bounded
/// child the supervisor stopped, never for a terminal.
const FINALIZE_SWEEP: u8 = b'S';
/// Exit status of a guardian whose target left processes in its group that it then had to kill.
const LEFTOVERS_ENDED_EXIT: libc::c_int = 3;
const STATUS_BYTES: usize = std::mem::size_of::<libc::c_int>();
const READY_BYTES: usize = STATUS_BYTES + 1;
/// Seconds the guardian may spend sweeping a terminal session. Typed `i32`, not
/// `libc::time_t`: musl's `time_t` is deprecated in `libc` because it is moving
/// to 64 bits (rust-lang/libc#1848), so this widens into whatever `tv_sec` is
/// on each target instead of naming that alias.
pub(super) const TERMINAL_SESSION_CLEANUP_SECONDS: i32 = 10;

/// What the runtime keeps to steer a terminal besides its byte streams.
struct PtyControl {
    master: OwnedFd,
    /// Path of the side the shell uses. An open descriptor to it would keep the terminal from
    /// reporting its end, so it is opened only for the moment it is needed.
    replica: Option<CString>,
}

pub struct GuardianChild {
    pid: libc::pid_t,
    target_pid: Option<libc::pid_t>,
    stdin: Option<Box<dyn AsyncWrite + Send + Unpin>>,
    stdout: Option<Box<dyn AsyncRead + Send + Unpin>>,
    stderr: Option<Receiver>,
    pty_control: Option<PtyControl>,
    ready: Receiver,
    status: Receiver,
    exec_error: Receiver,
    start: Option<OwnedFd>,
    finalize: Option<OwnedFd>,
    // Keeping this endpoint alive is the parent-death lease. Dropping it makes the watchdog
    // kill the whole group, including the guardian, before any detached worker can leak it.
    _liveness: OwnedFd,
    wait: JoinHandle<io::Result<ExitStatus>>,
    ended_leftovers: bool,
}

impl GuardianChild {
    pub(crate) fn resize(
        &self,
        cols: u16,
        rows: u16,
    ) -> io::Result<impl std::future::Future<Output = io::Result<()>> + Send + 'static> {
        let master = self
            .pty_control
            .as_ref()
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::Unsupported, "process has no pseudo-terminal")
            })?
            .master
            .try_clone()?;
        Ok(async move {
            run_blocking(move || {
                let size = libc::winsize {
                    ws_row: rows,
                    ws_col: cols,
                    ws_xpixel: 0,
                    ws_ypixel: 0,
                };
                // SAFETY: `master` stays open for this call, and `size` has the platform layout.
                if unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &raw const size) } < 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            })
            .await
        })
    }

    /// See [`super::PtyChild::input_discarder`].
    pub(super) fn input_discarder(&self) -> Option<super::InputDiscarder> {
        let control = self.pty_control.as_ref()?;
        let replica = control.replica.clone()?;
        let master = control.master.try_clone().ok()?;
        Some(std::sync::Arc::new(move || {
            discard_interrupted_input(&master, &replica)
        }))
    }

    pub(super) fn id(&self) -> Option<u32> {
        u32::try_from(self.target_pid.unwrap_or(self.pid)).ok()
    }

    pub(super) async fn wait_ready(&mut self) -> io::Result<()> {
        let mut message = [0; READY_BYTES];
        self.ready.read_exact(&mut message).await?;
        if message[0] != READY {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "process guardian reported an invalid readiness byte",
            ));
        }
        let mut target = [0; STATUS_BYTES];
        target.copy_from_slice(&message[1..]);
        let target = libc::c_int::from_ne_bytes(target);
        if target <= 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "process guardian reported an invalid target process group",
            ));
        }
        self.target_pid = Some(target);
        Ok(())
    }

    pub(super) fn release_start(&mut self) -> io::Result<()> {
        let Some(start) = self.start.take() else {
            return Ok(());
        };
        write_one_parent(start.as_raw_fd(), RELEASE)
    }

    /// Closes the start gate without allowing the target to execute its requested program.
    ///
    /// This is used only after the guardian already exists but before the supervisor has handed
    /// out a public control. The target sees EOF and exits through its pre-exec failure path,
    /// while the guardian remains available for the normal status and finalization handshake.
    pub(super) fn abort_start(&mut self) {
        let _ = self.start.take();
    }

    /// Waits for the direct target's status, before the guardian tears down the remaining group.
    pub(super) async fn wait_target(&mut self) -> io::Result<ExitStatus> {
        let mut bytes = [0; STATUS_BYTES];
        self.status.read_exact(&mut bytes).await?;
        Ok(ExitStatus::from_raw(libc::c_int::from_ne_bytes(bytes)))
    }

    /// Waits for a pre-`execve` error, or EOF once `execve` closed the error pipe successfully.
    pub(super) async fn wait_exec(&mut self) -> io::Result<()> {
        let mut first = [0];
        if self.exec_error.read(&mut first).await? == 0 {
            return Ok(());
        }
        let mut bytes = [0; STATUS_BYTES];
        bytes[0] = first[0];
        if let Err(error) = self.exec_error.read_exact(&mut bytes[1..]).await {
            return Err(io::Error::other(format!(
                "process exec-error pipe ended after byte {}: {error}",
                first[0]
            )));
        }
        Err(io::Error::from_raw_os_error(libc::c_int::from_ne_bytes(
            bytes,
        )))
    }

    /// Lets the guardian terminate its group after capture has reached a bounded conclusion.
    pub(super) fn finalize(&mut self) -> io::Result<()> {
        self.finalize_with(false)
    }

    /// [`Self::finalize`], and when `sweep_escapees` is set, also kill the descendants that left
    /// the target's process group (a `setsid` child) and were adopted by the guardian. Linux
    /// only: elsewhere the guardian is no subreaper and the byte means a plain finalize.
    ///
    /// Usage: `child.finalize_with(stopped_by_supervisor)`.
    pub(super) fn finalize_with(&mut self, sweep_escapees: bool) -> io::Result<()> {
        let Some(finalize) = self.finalize.take() else {
            return Ok(());
        };
        let byte = if sweep_escapees {
            FINALIZE_SWEEP
        } else {
            FINALIZE
        };
        write_one_parent(finalize.as_raw_fd(), byte)
    }

    pub(super) fn take_stdout(&mut self) -> Option<Box<dyn tokio::io::AsyncRead + Send + Unpin>> {
        self.stdout.take()
    }

    pub(super) fn take_stderr(&mut self) -> Option<Box<dyn tokio::io::AsyncRead + Send + Unpin>> {
        self.stderr
            .take()
            .map(|stderr| Box::new(stderr) as Box<dyn tokio::io::AsyncRead + Send + Unpin>)
    }

    pub(super) fn take_stdin(&mut self) -> Option<Box<dyn AsyncWrite + Send + Unpin>> {
        self.stdin.take()
    }

    /// Reaps the guardian after it has been finalized or force-killed.
    pub(super) async fn wait_guardian(&mut self) -> io::Result<()> {
        let status = (&mut self.wait).await.map_err(|error| {
            io::Error::other(format!("process guardian wait task failed: {error}"))
        })??;
        if self.pty_control.is_some() && !status.success() {
            return Err(io::Error::other(format!(
                "terminal guardian exited before session cleanup: {status}"
            )));
        }
        self.ended_leftovers = status.code() == Some(LEFTOVERS_ENDED_EXIT);
        Ok(())
    }

    /// Whether final cleanup killed processes the target had left running in its own group. Known
    /// once [`Self::wait_guardian`] has returned; always `false` for a terminal.
    ///
    /// Usage: `child.wait_guardian().await?; let ended = child.ended_leftovers();`
    pub(super) fn ended_leftovers(&self) -> bool {
        self.ended_leftovers
    }

    pub(super) fn interrupt(&mut self) -> io::Result<()> {
        signal_group(self.id(), libc::SIGTERM)
    }

    /// Delivers SIGINT to the target's process group, the graceful interrupt a CLI traps.
    pub(super) fn interrupt_gracefully(&mut self) -> io::Result<()> {
        signal_group(self.id(), libc::SIGINT)
    }

    pub(super) fn force(&mut self) -> io::Result<()> {
        signal_group(self.id(), libc::SIGKILL)
    }
}

pub(super) fn spawn(request: &ProcessRequest) -> io::Result<GuardianChild> {
    let raw = spawn_raw(request, None)?;
    GuardianChild::from_raw(raw)
}

pub(crate) fn spawn_pty(
    request: &ProcessRequest,
    cols: u16,
    rows: u16,
) -> io::Result<GuardianChild> {
    let raw = spawn_raw(request, Some((cols, rows)))?;
    GuardianChild::from_raw(raw)
}

impl GuardianChild {
    fn from_raw(raw: RawGuardianChild) -> io::Result<Self> {
        Self::from_raw_with(raw, set_nonblocking)
    }

    /// Adopts a freshly forked guardian, with `nonblocking` as the step that makes each parent
    /// endpoint nonblocking. [`Self::from_raw`] passes [`set_nonblocking`]; a test passes a
    /// failing one to exercise the setup-error path.
    ///
    /// The reaper is spawned before any fallible step. When a later step fails, the endpoints
    /// drop with the error, the guardian sees its handshake pipes close and exits, and this
    /// detached wait reaps it instead of leaving a zombie until the runtime exits.
    ///
    /// ```ignore
    /// let child = GuardianChild::from_raw_with(raw, set_nonblocking)?;
    /// ```
    fn from_raw_with(
        raw: RawGuardianChild,
        nonblocking: impl Fn(&OwnedFd) -> io::Result<()>,
    ) -> io::Result<Self> {
        let RawGuardianChild {
            pid,
            stdin,
            stdout,
            stderr,
            pty_control,
            ready,
            status,
            exec_error,
            start,
            finalize,
            liveness,
        } = raw;
        let wait = tokio::task::spawn_blocking(move || wait_for_guardian(pid));
        nonblocking(&ready)?;
        nonblocking(&status)?;
        nonblocking(&exec_error)?;
        nonblocking(&stdout)?;
        nonblocking(&stderr)?;
        if let Some(stdin) = &stdin {
            nonblocking(stdin)?;
        }

        let ready = Receiver::from_owned_fd(ready)?;
        let status = Receiver::from_owned_fd(status)?;
        let exec_error = Receiver::from_owned_fd(exec_error)?;
        let stdout: Box<dyn AsyncRead + Send + Unpin> = if pty_control.is_some() {
            Box::new(PtyReader(register_pty_fd(stdout)?))
        } else {
            Box::new(Receiver::from_owned_fd(stdout)?)
        };
        let stderr = Receiver::from_owned_fd(stderr)?;
        let stdin = stdin
            .map(|fd| -> io::Result<Box<dyn AsyncWrite + Send + Unpin>> {
                if pty_control.is_some() {
                    Ok(Box::new(PtyWriter(register_pty_fd(fd)?)))
                } else {
                    Ok(Box::new(Sender::from_owned_fd(fd)?))
                }
            })
            .transpose()?;

        Ok(Self {
            pid,
            target_pid: None,
            stdin,
            stdout: Some(stdout),
            stderr: Some(stderr),
            pty_control,
            ready,
            status,
            exec_error,
            start: Some(start),
            finalize: Some(finalize),
            _liveness: liveness,
            wait,
            ended_leftovers: false,
        })
    }
}

/// Registers a PTY master descriptor with the Tokio reactor for [`PtyReader`] and [`PtyWriter`].
///
/// ```ignore
/// let reader = PtyReader(register_pty_fd(master)?);
/// ```
fn register_pty_fd(fd: OwnedFd) -> io::Result<AsyncFd<OwnedFd>> {
    // SAFETY: the `AsyncFd` owns `fd`, so the descriptor stays open and `as_raw_fd` returns the
    // same number until the `AsyncFd` drops it.
    Ok(unsafe { AsyncFd::register(fd) }?)
}

/// A PTY master is a character device, so Tokio's Unix pipe wrapper refuses it. `AsyncFd`
/// registers the already-nonblocking descriptor with the reactor instead.
struct PtyReader(AsyncFd<OwnedFd>);

impl AsyncRead for PtyReader {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        loop {
            let mut guard = match self.0.poll_read_ready(cx) {
                Poll::Ready(Ok(guard)) => guard,
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => return Poll::Pending,
            };
            let result = guard.try_io(|inner| {
                // SAFETY: `buf` offers valid writable spare capacity; the descriptor is owned by
                // `inner` for this call and was configured nonblocking before reactor registration.
                let read = unsafe {
                    libc::read(
                        inner.get_ref().as_raw_fd(),
                        buf.unfilled_mut().as_mut_ptr().cast(),
                        buf.remaining(),
                    )
                };
                if read < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(read as usize)
                }
            });
            match result {
                Ok(Ok(read)) => {
                    // SAFETY: the successful read initialized exactly `read` bytes in the buffer.
                    unsafe { buf.assume_init(read) };
                    buf.advance(read);
                    return Poll::Ready(Ok(()));
                }
                Ok(Err(error)) if error.kind() == io::ErrorKind::Interrupted => continue,
                Ok(Err(error)) => return Poll::Ready(Err(error)),
                Err(_) => continue,
            }
        }
    }
}

struct PtyWriter(AsyncFd<OwnedFd>);

impl AsyncWrite for PtyWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        loop {
            // Tried before asking whether there is room: macOS does not report the room that
            // `discard_interrupted_input` makes, and the Ctrl+C written next would wait for good.
            // SAFETY: `buf` is readable for its full length and the owned fd is nonblocking.
            let written = unsafe {
                libc::write(self.0.get_ref().as_raw_fd(), buf.as_ptr().cast(), buf.len())
            };
            if written >= 0 {
                return Poll::Ready(Ok(written as usize));
            }
            let error = io::Error::last_os_error();
            match error.kind() {
                io::ErrorKind::Interrupted => continue,
                io::ErrorKind::WouldBlock => {}
                _ => return Poll::Ready(Err(error)),
            }
            // The next round writes again after clearing, so room that appeared meanwhile is used.
            match self.0.poll_write_ready(cx) {
                Poll::Ready(Ok(mut guard)) => guard.clear_ready(),
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Pending => return Poll::Pending,
            }
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

struct RawGuardianChild {
    pid: libc::pid_t,
    stdin: Option<OwnedFd>,
    stdout: OwnedFd,
    stderr: OwnedFd,
    pty_control: Option<PtyControl>,
    ready: OwnedFd,
    status: OwnedFd,
    exec_error: OwnedFd,
    start: OwnedFd,
    finalize: OwnedFd,
    liveness: OwnedFd,
}

struct GuardianFds {
    terminal: bool,
    liveness_read: RawFd,
    ready_write: RawFd,
    status_write: RawFd,
    exec_error_write: RawFd,
    start_read: RawFd,
    finalize_read: RawFd,
    stdin_target: RawFd,
    stdout_target: RawFd,
    stderr_target: RawFd,
    target_ready_read: RawFd,
    target_ready_write: RawFd,
    watchdog_target_read: RawFd,
    watchdog_target_write: RawFd,
    descriptor_limit: RawFd,
}

struct ExecSpec {
    programs: Vec<CString>,
    _arguments: Vec<CString>,
    argv: Vec<*const libc::c_char>,
    _environment: Vec<CString>,
    envp: Vec<*const libc::c_char>,
    cwd: Option<CString>,
}

impl ExecSpec {
    fn from_request(request: &ProcessRequest) -> io::Result<Self> {
        let program = cstring(request.program.as_os_str(), "program")?;
        let mut arguments = Vec::with_capacity(request.args.len() + 1);
        arguments.push(program.clone());
        for argument in &request.args {
            arguments.push(cstring(argument, "argument")?);
        }
        let argv = pointer_list(&arguments);

        let environment = match &request.env {
            Some(environment) => environment
                .iter()
                .map(|(key, value)| environment_entry(key, value))
                .collect::<io::Result<Vec<_>>>()?,
            None => inherited_environment(),
        };
        let envp = pointer_list(&environment);
        let path = environment
            .iter()
            .find_map(|entry| entry.to_bytes().strip_prefix(b"PATH="));
        let programs = program_candidates(&program, path)?;
        let cwd = request
            .cwd
            .as_deref()
            .map(|cwd| cstring(cwd.as_os_str(), "cwd"))
            .transpose()?;

        Ok(Self {
            programs,
            _arguments: arguments,
            argv,
            _environment: environment,
            envp,
            cwd,
        })
    }
}

fn cstring(value: &OsStr, name: &str) -> io::Result<CString> {
    CString::new(value.as_bytes()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("process {name} contains a NUL byte"),
        )
    })
}

fn environment_entry(key: &OsStr, value: &OsStr) -> io::Result<CString> {
    let key = key.as_bytes();
    if key.is_empty() || key.contains(&b'=') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "process environment key must be non-empty and cannot contain '='",
        ));
    }
    let mut entry = Vec::with_capacity(key.len() + value.as_bytes().len() + 1);
    entry.extend_from_slice(key);
    entry.push(b'=');
    entry.extend_from_slice(value.as_bytes());
    CString::new(entry).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "process environment value contains a NUL byte",
        )
    })
}

fn inherited_environment() -> Vec<CString> {
    // Snapshot before fork so the target never reads process-global environment state in its
    // post-fork path. This is child execution inheritance, not host configuration parsing.
    collect_inheritable(std::env::vars_os())
}

/// Keeps every inherited entry `execve` can carry, dropping the ones it cannot.
///
/// A real OS environment holds no NUL byte, but [`environment_entry`] also rejects an empty key
/// and a key containing `=` — and `std::env::vars_os` deliberately preserves a *leading* `=`
/// as part of the name (glibc's own rule, which keeps drive-relative entries such as `=C:` whole
/// under WSL interop). Refusing to launch any child at all because one such entry exists in this
/// process's environment is not the contract; inheriting everything `execve` accepts is.
fn collect_inheritable(
    entries: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) -> Vec<CString> {
    entries
        .filter_map(|(key, value)| environment_entry(&key, &value).ok())
        .collect()
}

fn pointer_list(strings: &[CString]) -> Vec<*const libc::c_char> {
    let mut pointers = strings
        .iter()
        .map(|value| value.as_ptr())
        .collect::<Vec<_>>();
    pointers.push(std::ptr::null());
    pointers
}

fn program_candidates(program: &CString, path: Option<&[u8]>) -> io::Result<Vec<CString>> {
    let program = program.to_bytes();
    if program.contains(&b'/') {
        return Ok(vec![
            CString::new(program).expect("a validated program has no NUL"),
        ]);
    }
    let Some(path) = path else {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "PATH is required for a program name without '/'; supply an executable path",
        ));
    };
    Ok(path
        .split(|byte| *byte == b':')
        .map(|directory| {
            let directory = if directory.is_empty() {
                b"."
            } else {
                directory
            };
            let mut candidate = Vec::with_capacity(directory.len() + program.len() + 1);
            candidate.extend_from_slice(directory);
            candidate.push(b'/');
            candidate.extend_from_slice(program);
            CString::new(candidate).expect("a validated PATH and program have no NUL")
        })
        .collect::<Vec<_>>())
}

/// Whether `request`'s program resolves to an existing non-directory somewhere the launch would
/// look: the one path when the program contains a separator, else each `PATH` candidate in order.
///
/// Uses the same [`program_candidates`] the guardian walks. A candidate whose directory cannot be
/// searched does not stat, so an unsearchable `PATH` entry is no evidence the program exists. The
/// stat blocks, so callers run it off the async threads.
pub(super) fn program_exists(request: &ProcessRequest) -> bool {
    let Ok(program) = cstring(request.program.as_os_str(), "program") else {
        return false;
    };
    let path = match &request.env {
        Some(environment) => environment
            .get(OsStr::new("PATH"))
            .map(|value| value.as_bytes().to_vec()),
        None => inherited_environment()
            .iter()
            .find_map(|entry| entry.to_bytes().strip_prefix(b"PATH=").map(<[u8]>::to_vec)),
    };
    let Ok(candidates) = program_candidates(&program, path.as_deref()) else {
        return false;
    };
    candidates.iter().any(|candidate| {
        let candidate = Path::new(OsStr::from_bytes(candidate.to_bytes()));
        // The guardian changes into the cwd before `execve`, so a relative candidate is
        // relative to it, not to this process.
        let resolved = match &request.cwd {
            Some(cwd) if candidate.is_relative() => cwd.join(candidate),
            _ => candidate.to_path_buf(),
        };
        std::fs::metadata(resolved).is_ok_and(|meta| !meta.is_dir())
    })
}

fn raw_spawn_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn descriptor_limit() -> io::Result<RawFd> {
    // `sysconf` is called in the parent before fork. It provides a finite bound even when the
    // resource limit is `RLIM_INFINITY`, which lets the non-Linux post-fork fallback close every
    // unrelated descriptor without allocating or consulting process state.
    // SAFETY: `_SC_OPEN_MAX` has no pointer arguments.
    let limit = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
    if limit <= 0 || limit > libc::c_long::from(RawFd::MAX) {
        return Err(io::Error::other(
            "could not determine a finite Unix descriptor limit",
        ));
    }
    Ok(limit as RawFd)
}

fn spawn_raw(request: &ProcessRequest, pty: Option<(u16, u16)>) -> io::Result<RawGuardianChild> {
    let spec = ExecSpec::from_request(request)?;
    let descriptor_limit = descriptor_limit()?;
    // Serialize descriptor creation and `fork` among supervisor launches. Platforms without
    // `pipe2(O_CLOEXEC)` use `pipe` plus `fcntl`; this lock prevents another supervisor guardian
    // from observing that brief setup interval. Every guardian also closes a strict descriptor
    // whitelist after fork, protecting it from unrelated descriptors already open in the runtime.
    let _fork_lock = raw_spawn_lock()
        .lock()
        .map_err(|_| io::Error::other("supervisor fork lock was poisoned"))?;
    let (liveness_read, liveness_write) = pipe_cloexec()?;
    let (ready_read, ready_write) = pipe_cloexec()?;
    let (status_read, status_write) = pipe_cloexec()?;
    let (exec_error_read, exec_error_write) = pipe_cloexec()?;
    let (target_ready_read, target_ready_write) = pipe_cloexec()?;
    let (watchdog_target_read, watchdog_target_write) = pipe_cloexec()?;
    let (start_read, start_write) = pipe_cloexec()?;
    let (finalize_read, finalize_write) = pipe_cloexec()?;
    let (stderr_read, pipe_stderr_write) = pipe_cloexec()?;
    let (stdin_target, stdin_parent, stdout_read, stdout_write, stderr_write, pty_control) =
        if let Some((cols, rows)) = pty {
            let (master, slave) = open_pty(cols, rows)?;
            let input = master.try_clone()?;
            let control = PtyControl {
                master: master.try_clone()?,
                replica: replica_path(&slave),
            };
            (
                slave.try_clone()?,
                Some(input),
                master,
                slave.try_clone()?,
                slave,
                Some(control),
            )
        } else {
            let (stdout_read, stdout_write) = pipe_cloexec()?;
            let (stdin_target, stdin_parent) = match request.stdin {
                ProcessStdin::Bytes(_) => {
                    let (target, parent) = pipe_cloexec()?;
                    (target, Some(parent))
                }
                ProcessStdin::Null => (open_null_stdin()?, None),
            };
            (
                stdin_target,
                stdin_parent,
                stdout_read,
                stdout_write,
                pipe_stderr_write,
                None,
            )
        };
    let fds = GuardianFds {
        terminal: pty.is_some(),
        liveness_read: liveness_read.as_raw_fd(),
        ready_write: ready_write.as_raw_fd(),
        status_write: status_write.as_raw_fd(),
        exec_error_write: exec_error_write.as_raw_fd(),
        start_read: start_read.as_raw_fd(),
        finalize_read: finalize_read.as_raw_fd(),
        stdin_target: stdin_target.as_raw_fd(),
        stdout_target: stdout_write.as_raw_fd(),
        stderr_target: stderr_write.as_raw_fd(),
        target_ready_read: target_ready_read.as_raw_fd(),
        target_ready_write: target_ready_write.as_raw_fd(),
        watchdog_target_read: watchdog_target_read.as_raw_fd(),
        watchdog_target_write: watchdog_target_write.as_raw_fd(),
        descriptor_limit,
    };

    // SAFETY: all Rust-owned launch data is complete before fork. The child path calls only
    // `guardian_main`, which returns only through libc `_exit`.
    let pid = unsafe { libc::fork() };
    if pid < 0 {
        return Err(io::Error::last_os_error());
    }
    if pid == 0 {
        // SAFETY: see the fork safety invariant above.
        unsafe { guardian_main(fds, &spec) };
    }

    drop(liveness_read);
    drop(ready_write);
    drop(status_write);
    drop(exec_error_write);
    drop(target_ready_read);
    drop(target_ready_write);
    drop(watchdog_target_read);
    drop(watchdog_target_write);
    drop(start_read);
    drop(finalize_read);
    drop(stdin_target);
    drop(stdout_write);
    drop(stderr_write);
    Ok(RawGuardianChild {
        pid,
        stdin: stdin_parent,
        stdout: stdout_read,
        stderr: stderr_read,
        pty_control,
        ready: ready_read,
        status: status_read,
        exec_error: exec_error_read,
        start: start_write,
        finalize: finalize_write,
        liveness: liveness_write,
    })
}

fn open_pty(cols: u16, rows: u16) -> io::Result<(OwnedFd, OwnedFd)> {
    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: both output pointers and the winsize are valid for the duration of the call.
    if unsafe {
        libc::openpty(
            &raw mut master,
            &raw mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful openpty returned two uniquely owned descriptors.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    set_cloexec(&master)?;
    set_cloexec(&slave)?;
    Ok((master, slave))
}

/// The byte Ctrl+C sends.
const INTERRUPT_BYTE: libc::cc_t = 0x03;

/// Path of a terminal's replica side, or `None` when the system cannot name it.
fn replica_path(replica: &OwnedFd) -> Option<CString> {
    let mut name = [0_u8; 256];
    // SAFETY: `name` is writable for the length passed and `replica` is an open terminal.
    let failed =
        unsafe { libc::ttyname_r(replica.as_raw_fd(), name.as_mut_ptr().cast(), name.len()) };
    if failed != 0 {
        return None;
    }
    std::ffi::CStr::from_bytes_until_nul(&name)
        .ok()
        .map(CString::from)
}

/// Throws away input the terminal's program has not read, if Ctrl+C means "interrupt" there.
///
/// The kernel does the same when it processes Ctrl+C, but once its input queue is full the
/// Ctrl+C itself cannot get in. Flushing the master side leaves the line discipline's part of
/// the queue in place, so this flushes the replica.
fn discard_interrupted_input(master: &OwnedFd, replica: &CString) -> io::Result<bool> {
    // SAFETY: `termios` is a plain C structure that `tcgetattr` fills before it is read.
    let mut attributes: libc::termios = unsafe { std::mem::zeroed() };
    // SAFETY: `master` is an open terminal and `attributes` is valid storage.
    if unsafe { libc::tcgetattr(master.as_raw_fd(), &raw mut attributes) } < 0 {
        return Err(io::Error::last_os_error());
    }
    if attributes.c_lflag & libc::ISIG == 0 || attributes.c_cc[libc::VINTR] != INTERRUPT_BYTE {
        return Ok(false);
    }
    // SAFETY: `replica` is NUL-terminated; `O_NOCTTY` keeps it from becoming the runtime's own
    // controlling terminal.
    let descriptor = unsafe {
        libc::open(
            replica.as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `open` returned an owned descriptor exactly once.
    let replica = unsafe { OwnedFd::from_raw_fd(descriptor) };
    // SAFETY: `replica` is an open terminal.
    if unsafe { libc::tcflush(replica.as_raw_fd(), libc::TCIFLUSH) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(true)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn pipe_cloexec() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut descriptors = [-1, -1];
    // SAFETY: the descriptor array is valid for two returned descriptors.
    if unsafe { libc::pipe2(descriptors.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `pipe2` returned owned descriptors exactly once.
    Ok(unsafe {
        (
            OwnedFd::from_raw_fd(descriptors[0]),
            OwnedFd::from_raw_fd(descriptors[1]),
        )
    })
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn pipe_cloexec() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut descriptors = [-1, -1];
    // SAFETY: the descriptor array is valid for two returned descriptors.
    if unsafe { libc::pipe(descriptors.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `pipe` returned owned descriptors exactly once.
    let (read, write) = unsafe {
        (
            OwnedFd::from_raw_fd(descriptors[0]),
            OwnedFd::from_raw_fd(descriptors[1]),
        )
    };
    set_cloexec(&read)?;
    set_cloexec(&write)?;
    Ok((read, write))
}

fn set_cloexec(fd: &OwnedFd) -> io::Result<()> {
    // SAFETY: `fd` is valid for its whole borrow.
    let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` is valid and `FD_CLOEXEC` affects only this descriptor.
    if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn open_null_stdin() -> io::Result<OwnedFd> {
    const NULL: &[u8] = b"/dev/null\0";
    // SAFETY: `NULL` is NUL-terminated and immutable.
    let descriptor = unsafe { libc::open(NULL.as_ptr().cast(), libc::O_RDONLY | libc::O_CLOEXEC) };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `open` returned an owned descriptor exactly once.
    Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
}

fn set_nonblocking(fd: &OwnedFd) -> io::Result<()> {
    // SAFETY: `fd` is valid for its whole borrow.
    let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` is valid and changing flags on the parent's pipe endpoint does not change the
    // separately opened endpoint the target inherited.
    if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn wait_for_guardian(pid: libc::pid_t) -> io::Result<ExitStatus> {
    let mut status = 0;
    loop {
        // SAFETY: `status` is valid storage and `pid` is the unreaped child created above.
        let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
        if waited == pid {
            // SAFETY: `status` came directly from `waitpid`.
            return Ok(ExitStatus::from_raw(status));
        }
        if waited < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return Err(io::Error::last_os_error());
    }
}

fn signal_group(pid: Option<u32>, signal: libc::c_int) -> io::Result<()> {
    let Some(pid) = pid else {
        return Ok(());
    };
    let Ok(pid) = i32::try_from(pid) else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "process id exceeds the Unix signal range",
        ));
    };
    // SAFETY: a negative pid targets the guardian's process group.
    if unsafe { libc::kill(-pid, signal) } == 0 {
        return Ok(());
    }
    match io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

unsafe fn guardian_main(fds: GuardianFds, spec: &ExecSpec) -> ! {
    // Do this before either nested fork. A second guardian can otherwise retain this guardian's
    // liveness writer, and a parent death would leave the first watchdog waiting on that sibling.
    unsafe {
        close_except(
            &[
                fds.liveness_read,
                fds.ready_write,
                fds.status_write,
                fds.exec_error_write,
                fds.start_read,
                fds.finalize_read,
                fds.stdin_target,
                fds.stdout_target,
                fds.stderr_target,
                fds.target_ready_read,
                fds.target_ready_write,
                fds.watchdog_target_read,
                fds.watchdog_target_write,
            ],
            fds.descriptor_limit,
        )
    };
    if unsafe { libc::setpgid(0, 0) } != 0 {
        unsafe { libc::_exit(127) };
    }
    let guardian_pgid = unsafe { libc::getpid() };
    // Orphans of the target tree, including a descendant that called `setsid`, reparent to this
    // guardian instead of init, so a forced stop can still find and reap them. Best effort: a
    // kernel that refuses leaves the containment it had before.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    };

    let watchdog = unsafe { libc::fork() };
    if watchdog < 0 {
        kill_guardian_group_and_exit(guardian_pgid);
    }
    if watchdog == 0 {
        watchdog_main(fds, guardian_pgid);
    }
    unsafe { libc::close(fds.liveness_read) };
    unsafe { libc::close(fds.watchdog_target_read) };

    let target = unsafe { libc::fork() };
    if target < 0 {
        unsafe { libc::kill(watchdog, libc::SIGKILL) };
        kill_guardian_group_and_exit(guardian_pgid);
    }
    if target == 0 {
        target_main(fds, spec);
    }
    unsafe { libc::close(fds.target_ready_write) };
    let Some(target_pgid) = (unsafe { read_status_raw(fds.target_ready_read) }) else {
        kill_target_and_guardian_and_exit(target, guardian_pgid, fds.terminal);
    };
    unsafe { libc::close(fds.target_ready_read) };
    if target_pgid != target || !unsafe { write_status_raw(fds.watchdog_target_write, target_pgid) }
    {
        kill_target_and_guardian_and_exit(target, guardian_pgid, fds.terminal);
    }
    unsafe { libc::close(fds.watchdog_target_write) };
    unsafe {
        close_except(
            &[fds.ready_write, fds.status_write, fds.finalize_read],
            fds.descriptor_limit,
        )
    };
    if !write_ready_raw(fds.ready_write, target_pgid) {
        kill_target_and_guardian_and_exit(target, guardian_pgid, fds.terminal);
    }
    unsafe { libc::close(fds.ready_write) };

    // `waitid(WNOWAIT)` leaves the target as this guardian's zombie child until final cleanup.
    // The target remains the process-group leader during that interval, so a recycled numeric PID
    // can never redirect a later `kill(-target_pgid, ...)` at an unrelated process.
    let status = unsafe { wait_target_reaping_adopted(target) };
    if !write_status_raw(fds.status_write, status) {
        kill_target_and_guardian_and_exit(target_pgid, guardian_pgid, fds.terminal);
    }
    unsafe { libc::close(fds.status_write) };
    // The parent either acknowledges bounded capture or disappears. In both cases, terminate
    // every ordinary descendant before the guardian exits. The watchdog stays alive during this
    // wait, so a runtime SIGKILL cannot open a leader-exit cleanup gap.
    let finalize = read_one_raw(fds.finalize_read);
    if !matches!(finalize, Some(FINALIZE | FINALIZE_SWEEP)) {
        kill_target_and_guardian_and_exit(target_pgid, guardian_pgid, fds.terminal);
    }
    unsafe { libc::close(fds.finalize_read) };
    #[cfg(target_os = "macos")]
    let mut ended_leftovers = !fds.terminal && unsafe { group_has_running_member(target_pgid) };
    #[cfg(not(target_os = "macos"))]
    let mut ended_leftovers = false;
    unsafe { libc::kill(-target_pgid, libc::SIGKILL) };
    if fds.terminal && !unsafe { kill_session_members(target_pgid) } {
        // Take the watchdog down while the target is still unreaped. A bare exit would leave it
        // waiting on the liveness pipe, and it would later signal a PID that may be reused.
        kill_guardian_group_and_exit(guardian_pgid);
    }
    let _ = unsafe { wait_raw(target) };
    if !fds.terminal
        || cfg!(not(any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos"
        )))
    {
        ended_leftovers |= wait_group_empty(target_pgid);
    }
    // Only a bounded child the supervisor stopped takes its session escapees with it, and only
    // when the parent says so. A natural exit keeps a deliberately detached helper (`git gc
    // --auto` daemonizes) alive, and a terminal never sweeps: a session the user started with
    // `setsid`, `tmux`, or `ssh-agent` is outside terminal containment. Both match the
    // TypeScript runtime, which walked the tree only when it terminated a call.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if finalize == Some(FINALIZE_SWEEP) && !fds.terminal {
        unsafe { reap_adopted_orphans(watchdog) };
    }

    unsafe { libc::kill(watchdog, libc::SIGKILL) };
    let _ = unsafe { wait_raw(watchdog) };
    let exit = if ended_leftovers && !fds.terminal {
        LEFTOVERS_ENDED_EXIT
    } else {
        0
    };
    unsafe { libc::_exit(exit) }
}

/// Most rounds [`reap_adopted_orphans`] runs; each kills every adopted child it can see, and a
/// killed child's own children are adopted in time for the next round.
#[cfg(any(target_os = "linux", target_os = "android"))]
const ORPHAN_SWEEP_ROUNDS: usize = 256;

/// Waits for `target` to exit, leaving it unreaped, while reaping every other child as it exits.
///
/// As a Linux subreaper the guardian adopts every orphaned descendant, and an adopted child that
/// exits stays a zombie until this guardian reaps it: a long terminal, MCP server, or agent would
/// otherwise collect `<defunct>` entries against `pids.max` for its whole life.
unsafe fn wait_target_reaping_adopted(target: libc::pid_t) -> libc::c_int {
    // SAFETY: `siginfo_t` is an all-zeroable C output structure that `waitid` fills on success.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let waited =
            unsafe { libc::waitid(libc::P_ALL, 0, &raw mut info, libc::WEXITED | libc::WNOWAIT) };
        if waited != 0 {
            if unsafe { errno_raw() } == libc::EINTR {
                continue;
            }
            // ECHILD cannot happen while the target is unreaped; fall back to the direct wait.
            return unsafe { wait_unreaped_raw(target) };
        }
        let pid = unsafe { info.si_pid() };
        if pid == target {
            return siginfo_status(&info);
        }
        // Any other child is adopted or the watchdog. Reaping the watchdog is harmless: it only
        // exits after killing this guardian's whole group.
        let mut status = 0;
        let _ = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
    }
}

fn siginfo_status(info: &libc::siginfo_t) -> libc::c_int {
    // SAFETY: `info` was filled by a successful `waitid` for an exited child.
    let status = unsafe { info.si_status() };
    match info.si_code {
        libc::CLD_EXITED => status << 8,
        libc::CLD_KILLED => status,
        libc::CLD_DUMPED => status | 0x80,
        _ => 127 << 8,
    }
}

/// The monotonic clock now, or `None` when it cannot be read. Returns the whole `timespec`
/// rather than naming `time_t`, which musl deprecates.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn monotonic_now() -> Option<libc::timespec> {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut now) } < 0 {
        return None;
    }
    Some(now)
}

/// Whether `pid` is still this guardian's own child, exited or not. A listing read through a
/// mismatched pid namespace can name a process that is not; it must never be signalled.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn is_own_child(pid: libc::pid_t) -> bool {
    // SAFETY: `siginfo_t` is an all-zeroable C output structure.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let waited = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &raw mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if waited == 0 {
            return true;
        }
        if unsafe { errno_raw() } != libc::EINTR {
            return false;
        }
    }
}

/// Kills and reaps every process this subreaper guardian adopted, other than `watchdog`.
///
/// Each listed pid is checked to be this guardian's own unreaped child, so it cannot be recycled
/// between the check and the signal. Bounded by [`TERMINAL_SESSION_CLEANUP_SECONDS`] on the
/// monotonic clock: an escapee stuck in uninterruptible sleep cannot hold the guardian open.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn reap_adopted_orphans(watchdog: libc::pid_t) {
    let Some(start) = (unsafe { monotonic_now() }) else {
        return;
    };
    let mut deadline = start;
    deadline.tv_sec = deadline
        .tv_sec
        .saturating_add(TERMINAL_SESSION_CLEANUP_SECONDS.into());
    for _ in 0..ORPHAN_SWEEP_ROUNDS {
        let mut buffer = [0_u8; 4096];
        let mut adopted = [0 as libc::pid_t; 512];
        let count = if let Some(length) = unsafe { read_own_children(&mut buffer) } {
            parse_child_pids(&buffer[..length], watchdog, &mut adopted)
        } else {
            // CONFIG_CHECKPOINT_RESTORE can be disabled even on a current Linux kernel.
            let Some(count) = (unsafe { find_own_children(watchdog, &mut adopted, &deadline) })
            else {
                return;
            };
            count
        };
        if count == 0 {
            return;
        }
        for pid in &adopted[..count] {
            if unsafe { is_own_child(*pid) } {
                unsafe { libc::kill(*pid, libc::SIGKILL) };
            }
        }
        for pid in &adopted[..count] {
            loop {
                let mut status = 0;
                let waited = unsafe { libc::waitpid(*pid, &mut status, libc::WNOHANG) };
                if waited != 0 && !(waited < 0 && unsafe { errno_raw() } == libc::EINTR) {
                    break;
                }
                if unsafe { monotonic_now() }.is_none_or(|now| now.tv_sec >= deadline.tv_sec) {
                    return;
                }
                unsafe { pause_between_group_probes() };
            }
        }
    }
}

/// Finds unreaped children when the kernel does not expose per-task `children` files.
///
/// Directory names are candidates only: `waitid(P_PID, WNOWAIT)` must establish this
/// guardian's ownership before a PID enters the output. The caller repeats that check
/// immediately before signaling; no unrelated process or watchdog gains signal authority.
/// Uses the same allocation-free procfs traversal as terminal session cleanup.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn find_own_children(
    watchdog: libc::pid_t,
    out: &mut [libc::pid_t],
    deadline: &libc::timespec,
) -> Option<usize> {
    // The progress-aware budget seam makes expiry after a confirmed batch deterministic in
    // tests. Static dispatch keeps the post-fork production path allocation-free.
    unsafe {
        find_own_children_with_budget(watchdog, out, |_| {
            monotonic_now().is_none_or(|now| now.tv_sec >= deadline.tv_sec)
        })
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn find_own_children_with_budget(
    watchdog: libc::pid_t,
    out: &mut [libc::pid_t],
    mut expired: impl FnMut(usize) -> bool,
) -> Option<usize> {
    let mut count = 0;
    let scan = unsafe {
        scan_proc(|event| {
            let ProcScan::Process { pid, .. } = event else {
                if expired(count) {
                    // Stop scanning, but retain authority already confirmed in this batch. The
                    // caller signals these children before its separately budgeted reap loop.
                    return ControlFlow::Break((count > 0).then_some(count));
                }
                return ControlFlow::Continue(());
            };
            if pid > 1
                && pid != watchdog
                && is_own_child(pid)
                && let Some(slot) = out.get_mut(count)
            {
                *slot = pid;
                count += 1;
            }
            if count == out.len() {
                return ControlFlow::Break(Some(count));
            }
            ControlFlow::Continue(())
        })
    }?;
    match scan {
        ControlFlow::Break(found) => found,
        ControlFlow::Continue(()) => Some(count),
    }
}

/// What [`scan_proc`] shows its visitor.
#[cfg(any(target_os = "linux", target_os = "android"))]
enum ProcScan<'a> {
    /// Another batch of entries is about to be read.
    Batch,
    /// One process entry: `name` is its NUL-terminated directory name under `directory`.
    Process {
        directory: RawFd,
        name: &'a [u8],
        pid: libc::pid_t,
    },
}

/// Walks the processes in `/proc` until `visit` breaks. `None` when the directory cannot be
/// opened or read to its end.
///
/// Runs in the guardian after `fork`: it must stay async-signal-safe, so neither it nor `visit`
/// may allocate. `directory` is valid only during a visit; the walk closes it.
///
/// ```ignore
/// let scan = unsafe { scan_proc(|event| visit(event)) }?;
/// ```
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn scan_proc<T>(
    visit: impl FnMut(ProcScan<'_>) -> ControlFlow<T>,
) -> Option<ControlFlow<T>> {
    let directory = unsafe {
        libc::open(
            c"/proc".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if directory < 0 {
        return None;
    }
    let scan = unsafe { scan_proc_entries(directory, visit) };
    unsafe { libc::close(directory) };
    scan
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn scan_proc_entries<T>(
    directory: RawFd,
    mut visit: impl FnMut(ProcScan<'_>) -> ControlFlow<T>,
) -> Option<ControlFlow<T>> {
    let mut buffer = [0_u8; 8192];
    loop {
        if let stop @ ControlFlow::Break(_) = visit(ProcScan::Batch) {
            return Some(stop);
        }
        let size = unsafe {
            libc::syscall(
                libc::SYS_getdents64,
                directory,
                buffer.as_mut_ptr(),
                buffer.len(),
            )
        };
        if size == 0 {
            return Some(ControlFlow::Continue(()));
        }
        if size < 0 {
            if unsafe { errno_raw() } == libc::EINTR {
                continue;
            }
            return None;
        }
        let mut offset = 0;
        while offset < size as usize {
            if offset + 19 > size as usize {
                return None;
            }
            let length = usize::from(u16::from_ne_bytes([
                buffer[offset + 16],
                buffer[offset + 17],
            ]));
            if length < 20 || offset + length > size as usize {
                return None;
            }
            let name = &buffer[offset + 19..offset + length];
            if let Some(pid) = parse_proc_pid(name)
                && let stop @ ControlFlow::Break(_) = visit(ProcScan::Process {
                    directory,
                    name,
                    pid,
                })
            {
                return Some(stop);
            }
            offset += length;
        }
    }
}

/// Reads this guardian's `children` listing into `buffer`. Prefers `/proc/thread-self` and
/// falls back to `/proc/self/task/<pid>/children` for kernels before 3.17; the guardian is
/// single-threaded after `fork`, so its thread id is its pid.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn read_own_children(buffer: &mut [u8]) -> Option<usize> {
    let mut file = unsafe {
        libc::open(
            c"/proc/thread-self/children".as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC,
        )
    };
    if file < 0 {
        let mut path = [0_u8; 64];
        task_children_path(unsafe { libc::getpid() }, &mut path)?;
        file = unsafe { libc::open(path.as_ptr().cast(), libc::O_RDONLY | libc::O_CLOEXEC) };
    }
    if file < 0 {
        return None;
    }
    let mut filled = 0;
    while filled < buffer.len() {
        let read = unsafe {
            libc::read(
                file,
                buffer[filled..].as_mut_ptr().cast(),
                buffer.len() - filled,
            )
        };
        if read == 0 {
            break;
        }
        if read < 0 {
            if unsafe { errno_raw() } == libc::EINTR {
                continue;
            }
            unsafe { libc::close(file) };
            return None;
        }
        filled += read as usize;
    }
    unsafe { libc::close(file) };
    Some(filled)
}

/// Writes `/proc/self/task/<pid>/children` and a NUL into `out` without allocating, returning
/// the path length. Allocation is not async-signal-safe in the post-`fork` guardian.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn task_children_path(pid: libc::pid_t, out: &mut [u8]) -> Option<usize> {
    const PREFIX: &[u8] = b"/proc/self/task/";
    const SUFFIX: &[u8] = b"/children\0";
    if pid <= 0 {
        return None;
    }
    let mut digits = [0_u8; 10];
    let mut count = 0;
    let mut rest = pid;
    while rest > 0 {
        digits[count] = b'0' + (rest % 10) as u8;
        rest /= 10;
        count += 1;
    }
    let length = PREFIX.len() + count + SUFFIX.len();
    if length > out.len() {
        return None;
    }
    out[..PREFIX.len()].copy_from_slice(PREFIX);
    for index in 0..count {
        out[PREFIX.len() + index] = digits[count - 1 - index];
    }
    out[PREFIX.len() + count..length].copy_from_slice(SUFFIX);
    Some(length - 1)
}

/// Writes the space-terminated pids of a `children` listing into `out`, skipping `excluded`.
/// A trailing token without its space may be cut by a full buffer, so it is left for the next
/// round rather than parsed as a shorter, wrong pid.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn parse_child_pids(listing: &[u8], excluded: libc::pid_t, out: &mut [libc::pid_t]) -> usize {
    let mut count = 0;
    let mut current: Option<libc::pid_t> = None;
    for byte in listing {
        if byte.is_ascii_digit() {
            let digit = libc::pid_t::from(*byte - b'0');
            current = current
                .unwrap_or(0)
                .checked_mul(10)
                .and_then(|pid| pid.checked_add(digit));
            if current.is_none() {
                return count;
            }
            continue;
        }
        if let Some(pid) = current.take()
            && pid > 1
            && pid != excluded
            && count < out.len()
        {
            out[count] = pid;
            count += 1;
        }
    }
    count
}

unsafe fn watchdog_main(fds: GuardianFds, guardian_pgid: libc::pid_t) -> ! {
    unsafe {
        close_except(
            &[fds.liveness_read, fds.watchdog_target_read],
            fds.descriptor_limit,
        )
    };
    let Some(target_pgid) = (unsafe { read_status_raw(fds.watchdog_target_read) }) else {
        kill_guardian_group_and_exit(guardian_pgid);
    };
    unsafe { libc::close(fds.watchdog_target_read) };
    loop {
        let mut byte = 0;
        let read = unsafe { libc::read(fds.liveness_read, (&raw mut byte).cast(), 1) };
        if read == 0 {
            kill_target_and_guardian_and_exit(target_pgid, guardian_pgid, fds.terminal);
        }
        if read < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        if read < 0 {
            kill_target_and_guardian_and_exit(target_pgid, guardian_pgid, fds.terminal);
        }
    }
}

unsafe fn target_main(fds: GuardianFds, spec: &ExecSpec) -> ! {
    unsafe {
        close_except(
            &[
                fds.start_read,
                fds.exec_error_write,
                fds.stdin_target,
                fds.stdout_target,
                fds.stderr_target,
                fds.target_ready_write,
            ],
            fds.descriptor_limit,
        )
    };
    if fds.terminal {
        // `TIOCSCTTY` is declared as `ioctl`'s own request type on Linux (a
        // `c_ulong` on glibc, a `c_int` on musl) but as a `c_uint` on Apple
        // targets, where `ioctl` takes a `c_ulong`.
        #[cfg(target_vendor = "apple")]
        let set_controlling_terminal = libc::c_ulong::from(libc::TIOCSCTTY);
        #[cfg(not(target_vendor = "apple"))]
        let set_controlling_terminal = libc::TIOCSCTTY;
        if unsafe { libc::setsid() } < 0
            || unsafe { libc::ioctl(fds.stdin_target, set_controlling_terminal, 0) } < 0
        {
            exec_failed_and_exit(fds.exec_error_write, unsafe { errno_raw() });
        }
    } else if unsafe { libc::setsid() } < 0 {
        // A session of its own rather than only a process group: `mangostudio serve` in a terminal
        // hands that terminal down to the runtime, and a child still in its session can open
        // `/dev/tty`, ask a question nobody sees there, and stop until its time limit. The target
        // leads a process group either way, so every signal to `-target_pgid` reaches it as before.
        exec_failed_and_exit(fds.exec_error_write, unsafe { errno_raw() });
    }
    if !unsafe { write_status_raw(fds.target_ready_write, libc::getpid()) } {
        unsafe { libc::_exit(127) };
    }
    unsafe { libc::close(fds.target_ready_write) };
    if read_one_raw(fds.start_read) != Some(RELEASE) {
        unsafe { libc::_exit(127) };
    }
    unsafe { libc::close(fds.start_read) };
    if unsafe { dup_stdio(fds.stdin_target, fds.stdout_target, fds.stderr_target) }.is_err() {
        exec_failed_and_exit(fds.exec_error_write, unsafe { errno_raw() });
    }
    if let Some(cwd) = &spec.cwd
        && unsafe { libc::chdir(cwd.as_ptr()) } != 0
    {
        exec_failed_and_exit(fds.exec_error_write, unsafe { errno_raw() });
    }
    if let Err(error) = unsafe { reset_inherited_signal_state() } {
        exec_failed_and_exit(fds.exec_error_write, error);
    }
    // The PATH walk follows glibc's `execvp`: keep searching past a candidate that is missing or
    // that this process may not execute, remember EACCES, and stop at any other errno because it
    // means a file was found and the failure is its own to report. Pure integer logic over
    // `errno`, so nothing here allocates.
    let mut error = libc::ENOENT;
    let mut denied = false;
    for program in &spec.programs {
        unsafe { libc::execve(program.as_ptr(), spec.argv.as_ptr(), spec.envp.as_ptr()) };
        error = unsafe { errno_raw() };
        if error == libc::EACCES {
            denied = true;
        }
        if !search_continues(error) {
            exec_failed_and_exit(fds.exec_error_write, error);
        }
    }
    exec_failed_and_exit(fds.exec_error_write, exhausted_search_error(error, denied))
}

/// Whether the PATH walk goes on to the next candidate after `execve` failed with `error`.
///
/// This is glibc's `execvp` set. ENOENT, ENOTDIR, ESTALE, ENODEV and ETIMEDOUT mean the candidate
/// is absent or unreachable; EACCES means it (or a directory above it) is not ours to run, which
/// a later PATH entry may be. Everything else (ENOEXEC, ETXTBSY, E2BIG, ENOMEM, ELOOP, EMFILE,
/// ...) means a candidate was found and the failure belongs to it, so the walk stops there and
/// reports it, which also keeps a resource failure from being retried against every entry.
const fn search_continues(error: libc::c_int) -> bool {
    matches!(
        error,
        libc::EACCES | libc::ENOENT | libc::ENOTDIR | libc::ESTALE | libc::ENODEV | libc::ETIMEDOUT
    )
}

/// The errno to report once every candidate failed with one for which [`search_continues`] held:
/// EACCES if any candidate was refused, otherwise the last candidate's own, as `execvp` does.
const fn exhausted_search_error(last: libc::c_int, denied: bool) -> libc::c_int {
    if denied { libc::EACCES } else { last }
}

/// Signals the runtime itself sends to a child (`SIGINT`, `SIGTERM`), or that a shell, agent CLI,
/// or pipeline expects to arrive with the default action (`SIGHUP`, `SIGQUIT`, `SIGPIPE`).
const CHILD_DEFAULT_SIGNALS: [libc::c_int; 5] = [
    libc::SIGHUP,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGTERM,
    libc::SIGPIPE,
];

/// Gives the target the signal state of a freshly started program, not the runtime's.
///
/// `execve` keeps an ignored disposition and the blocked-signal mask. A runtime started under
/// `nohup`, as a background job of a non-interactive shell, or by a supervisor that ignores
/// `SIGINT` would otherwise hand that to every child, and the Hub's interrupt (`SIGINT` to the
/// target's group) would silently do nothing. The same holds for `SIGQUIT`, `SIGHUP`, and a
/// blocked mask. Rust's runtime also ignores `SIGPIPE`, which `std::process::Command` undoes but
/// this raw fork path did not. A signal the runtime handles itself (its shutdown handler takes
/// `SIGINT` and `SIGTERM`) is already reset by `execve`, but that handler is not installed on
/// every path before a child starts, so no path relies on it.
///
/// Only the target is touched. The runtime keeps its own dispositions, so its shutdown handling
/// is unchanged. Async-signal-safe: `sigaction` (with `SIG_DFL`, an empty mask, and no flags, so
/// no BSD-versus-System V `signal` semantics apply) and `sigprocmask` only, on the
/// single-threaded post-fork path. Returns the `errno` of the failing call.
///
/// Usage: `if let Err(errno) = reset_inherited_signal_state() { exec_failed_and_exit(fd, errno) }`.
unsafe fn reset_inherited_signal_state() -> Result<(), libc::c_int> {
    let mut default_action: libc::sigaction = unsafe { std::mem::zeroed() };
    default_action.sa_sigaction = libc::SIG_DFL;
    default_action.sa_flags = 0;
    if unsafe { libc::sigemptyset(&raw mut default_action.sa_mask) } != 0 {
        return Err(unsafe { errno_raw() });
    }
    for signal in CHILD_DEFAULT_SIGNALS {
        if unsafe { libc::sigaction(signal, &raw const default_action, std::ptr::null_mut()) } != 0
        {
            return Err(unsafe { errno_raw() });
        }
    }
    let mut empty = std::mem::MaybeUninit::<libc::sigset_t>::uninit();
    if unsafe { libc::sigemptyset(empty.as_mut_ptr()) } != 0
        || unsafe { libc::sigprocmask(libc::SIG_SETMASK, empty.as_ptr(), std::ptr::null_mut()) }
            != 0
    {
        return Err(unsafe { errno_raw() });
    }
    Ok(())
}

unsafe fn exec_failed_and_exit(exec_error: RawFd, error: libc::c_int) -> ! {
    let _ = unsafe { write_status_raw(exec_error, error) };
    unsafe { libc::_exit(127) }
}

unsafe fn dup_stdio(stdin: RawFd, stdout: RawFd, stderr: RawFd) -> Result<(), ()> {
    for (source, target) in [(stdin, 0), (stdout, 1), (stderr, 2)] {
        if source != target && unsafe { libc::dup2(source, target) } < 0 {
            return Err(());
        }
    }
    for descriptor in [stdin, stdout, stderr] {
        if descriptor > 2 {
            unsafe { libc::close(descriptor) };
        }
    }
    Ok(())
}

/// Closes everything except `keep`, using only syscalls after fork.
unsafe fn close_except(keep: &[RawFd], descriptor_limit: RawFd) {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        if unsafe { close_except_on_linux(keep, descriptor_limit, close_range_raw) } {
            return;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if unsafe { close_except_with_descriptor_census(keep) } {
            return;
        }
    }
    unsafe { close_except_one_by_one(keep, descriptor_limit) };
}

/// One `PROC_PIDLISTFDS` row. libc declares `proc_pidinfo` but not this layout.
#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Clone, Copy)]
struct ProcFdInfo {
    proc_fd: i32,
    proc_fdtype: u32,
}

#[cfg(target_os = "macos")]
const PROC_PIDLISTFDS: libc::c_int = 1;

/// Closes the descriptors this process actually has open instead of walking the whole range.
///
/// macOS has no `close_range`, and `_SC_OPEN_MAX` there can be 1,048,576: walking it costs about
/// 150 ms, and a guardian does it four times per launch. Returns `false` when the census cannot
/// vouch for every descriptor, so the caller still falls back to the full walk: when the listing
/// fails, and when the descriptor table is larger than the stack buffer the listing is read into.
#[cfg(target_os = "macos")]
unsafe fn close_except_with_descriptor_census(keep: &[RawFd]) -> bool {
    const ROWS: usize = 1024;
    const ROW_BYTES: usize = std::mem::size_of::<ProcFdInfo>();
    // Stack storage only: this runs between `fork` and `exec`, where the allocator is off limits.
    let mut rows = [ProcFdInfo {
        proc_fd: -1,
        proc_fdtype: 0,
    }; ROWS];
    // SAFETY: `getpid` has no arguments and cannot fail.
    let pid = unsafe { libc::getpid() };
    // A null buffer asks the kernel only how large the descriptor table is: its slot count plus
    // slack, in bytes. Kernels before macOS 11 list by slot rather than by open descriptor, so a
    // buffer of `ROWS` rows covers slots `0..ROWS` and a descriptor numbered above them is
    // silently absent from a listing that still looks complete. A table that fits the buffer is
    // listed whole on every kernel; a larger one is left to the full walk.
    // SAFETY: with a null buffer and a zero size the kernel writes nothing.
    let table_bytes =
        unsafe { libc::proc_pidinfo(pid, PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
    if table_bytes <= 0 || table_bytes as usize > ROWS * ROW_BYTES {
        return false;
    }
    loop {
        // SAFETY: `rows` is valid writable storage of exactly the byte length passed.
        let bytes = unsafe {
            libc::proc_pidinfo(
                pid,
                PROC_PIDLISTFDS,
                0,
                rows.as_mut_ptr().cast(),
                (ROWS * ROW_BYTES) as libc::c_int,
            )
        };
        if bytes <= 0 || !(bytes as usize).is_multiple_of(ROW_BYTES) {
            return false;
        }
        let count = bytes as usize / ROW_BYTES;
        let mut closed = 0;
        for row in &rows[..count] {
            if row.proc_fd >= 0 && !keep.contains(&row.proc_fd) {
                // SAFETY: the kernel just listed this descriptor as open in this process.
                unsafe { libc::close(row.proc_fd) };
                closed += 1;
            }
        }
        // A full buffer may be a truncated listing. Closing made room, so list again; a full
        // pass that closed nothing can never finish.
        if count < ROWS {
            return true;
        }
        if closed == 0 {
            return false;
        }
    }
}

/// Closes by ranges, or else by the descriptors `/proc` says are open.
///
/// `close_range` is missing before Linux 5.9 and refused by some sandboxes, and the limit can be
/// over a billion: walking it then takes longer than the request has. A test passes a
/// `close_range` that fails.
///
/// Usage: `unsafe { close_except_on_linux(keep, limit, close_range_raw) }`
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn close_except_on_linux(
    keep: &[RawFd],
    descriptor_limit: RawFd,
    close_range: unsafe fn(RawFd, RawFd) -> bool,
) -> bool {
    (unsafe { close_except_with_close_range(keep, descriptor_limit, close_range) })
        || unsafe { close_except_with_descriptor_listing(keep) }
}

/// Closes every descriptor `/proc/self/fd` lists. Runs between `fork` and `exec`: raw system
/// calls and stack storage only. Returns `false` when the listing cannot be read to its end.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn close_except_with_descriptor_listing(keep: &[RawFd]) -> bool {
    let directory = unsafe {
        libc::open(
            c"/proc/self/fd".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if directory < 0 {
        return false;
    }
    // Its names are numbers, like the process entries of `/proc`, so the same reader serves. The
    // listing is ordered by descriptor number, so closing one does not move the ones to come.
    let listed = unsafe {
        scan_proc_entries(directory, |event| {
            if let ProcScan::Process {
                pid: descriptor, ..
            } = event
                && descriptor != directory
                && !keep.contains(&descriptor)
            {
                libc::close(descriptor);
            }
            ControlFlow::<()>::Continue(())
        })
    };
    unsafe { libc::close(directory) };
    listed.is_some()
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn close_except_with_close_range(
    keep: &[RawFd],
    descriptor_limit: RawFd,
    close_range: unsafe fn(RawFd, RawFd) -> bool,
) -> bool {
    let mut cursor = 0;
    let mut sorted = [-1; 14];
    let mut count = 0;
    for descriptor in keep {
        if *descriptor < 0 || *descriptor >= descriptor_limit {
            continue;
        }
        if count == sorted.len() {
            return false;
        }
        let mut position = count;
        while position > 0 && sorted[position - 1] > *descriptor {
            position -= 1;
        }
        if (position > 0 && sorted[position - 1] == *descriptor)
            || (position < count && sorted[position] == *descriptor)
        {
            continue;
        }
        let mut move_from = count;
        while move_from > position {
            sorted[move_from] = sorted[move_from - 1];
            move_from -= 1;
        }
        sorted[position] = *descriptor;
        count += 1;
    }
    for descriptor in &sorted[..count] {
        if cursor < *descriptor && !unsafe { close_range(cursor, *descriptor - 1) } {
            return false;
        }
        cursor = *descriptor + 1;
    }
    cursor >= descriptor_limit || unsafe { close_range(cursor, descriptor_limit - 1) }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn close_range_raw(start: RawFd, end: RawFd) -> bool {
    if start > end {
        return true;
    }
    // SAFETY: Linux's `close_range` system call accepts inclusive unsigned descriptor bounds.
    let result = unsafe {
        libc::syscall(
            libc::SYS_close_range,
            start as libc::c_uint,
            end as libc::c_uint,
            0 as libc::c_uint,
        )
    };
    result == 0
}

unsafe fn close_except_one_by_one(keep: &[RawFd], descriptor_limit: RawFd) {
    for descriptor in 0..descriptor_limit {
        if !keep.contains(&descriptor) {
            unsafe { libc::close(descriptor) };
        }
    }
}

unsafe fn write_ready_raw(descriptor: RawFd, target_pgid: libc::pid_t) -> bool {
    let mut message = [0; READY_BYTES];
    message[0] = READY;
    message[1..].copy_from_slice(&target_pgid.to_ne_bytes());
    loop {
        let written = unsafe { libc::write(descriptor, message.as_ptr().cast(), message.len()) };
        if written == READY_BYTES as libc::ssize_t {
            return true;
        }
        if written < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return false;
    }
}

unsafe fn read_status_raw(descriptor: RawFd) -> Option<libc::c_int> {
    let mut status = 0;
    let mut offset = 0;
    while offset < STATUS_BYTES {
        let read = unsafe {
            libc::read(
                descriptor,
                (&raw mut status).cast::<u8>().add(offset).cast(),
                STATUS_BYTES - offset,
            )
        };
        if read > 0 {
            offset += read as usize;
            continue;
        }
        if read < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return None;
    }
    Some(status)
}

unsafe fn wait_unreaped_raw(pid: libc::pid_t) -> libc::c_int {
    // SAFETY: `siginfo_t` is an all-zeroable C output structure that `waitid` fills on success.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let waited = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &raw mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if waited == 0 {
            return siginfo_status(&info);
        }
        if unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return 127 << 8;
    }
}

unsafe fn wait_raw(pid: libc::pid_t) -> libc::c_int {
    let mut status = 0;
    loop {
        let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
        if waited == pid {
            return status;
        }
        if waited < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return 127 << 8;
    }
}

/// Waits until the target process group has no remaining members after the forced kill.
///
/// The target leader is kept unreaped until the final handshake so its numeric process-group ID
/// cannot be recycled while the guardian still owns cleanup. Reaping it here is therefore safe:
/// the immediately following group probe either observes remaining ordinary descendants or the
/// kernel reports `ESRCH` once the group is empty. Descendants which deliberately create a new
/// session are left to [`reap_adopted_orphans`] on Linux and are outside containment elsewhere.
///
/// Answers whether a member it reaped had been killed, so one that ended by itself just before the
/// kill does not count. Only a Linux subreaper sees these; elsewhere the answer is `false`.
unsafe fn wait_group_empty(process_group: libc::pid_t) -> bool {
    #[allow(unused_mut, reason = "only a Linux guardian reaps the members")]
    let mut killed_member = false;
    loop {
        // As a Linux subreaper this guardian adopts group members whose parent died first, and a
        // killed member stays a zombie, still counted by the probe below, until it is reaped.
        // `-process_group` limits the reap to that group, never the watchdog.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        {
            let mut status = 0;
            while unsafe { libc::waitpid(-process_group, &mut status, libc::WNOHANG) } > 0 {
                killed_member |=
                    libc::WIFSIGNALED(status) && libc::WTERMSIG(status) == libc::SIGKILL;
            }
        }
        // SAFETY: process_group is the target group ID reported by the target itself and remains
        // owned by this guardian until the group has been killed and observed empty.
        if unsafe { libc::kill(-process_group, 0) } == 0 {
            unsafe { pause_between_group_probes() };
            continue;
        }
        let error = unsafe { errno_raw() };
        if error == libc::EINTR {
            continue;
        }
        if error == libc::ESRCH {
            return killed_member;
        }
        // EPERM still means that a member exists. All processes in this group originated from
        // the request, but treating any other transient kernel result as live avoids publishing
        // terminal cleanup before the group has actually disappeared.
        unsafe { pause_between_group_probes() };
    }
}

/// Kills every live member of the terminal's session, including job-control groups that do not
/// share the shell's process group. The leader stays unreaped while this runs, pinning its SID.
/// A process that deliberately creates another session is outside terminal containment.
///
/// `false` when a member was left behind: one that refused the signal (it runs as another user,
/// as under `sudo`), or one still running at the deadline. Every other member is killed first.
unsafe fn kill_session_members(session: libc::pid_t) -> bool {
    unsafe { kill_session_members_with(session, |member| kill_session_member(member, session)) }
}

/// [`kill_session_members`] with the kill of one member as a parameter, so a test can refuse one
/// without running as another user. `kill` answers like [`kill_session_member`].
unsafe fn kill_session_members_with(
    session: libc::pid_t,
    mut kill: impl FnMut(SessionMember<'_>) -> Option<bool>,
) -> bool {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut now) } < 0 {
        return false;
    }
    let deadline = now
        .tv_sec
        .saturating_add(TERMINAL_SESSION_CLEANUP_SECONDS.into());
    loop {
        if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut now) } < 0
            || now.tv_sec >= deadline
        {
            return false;
        }
        let mut live = false;
        let mut refused = false;
        let scanned = unsafe {
            visit_session_members(session, |member| match kill(member) {
                Some(running) => live |= running,
                None => refused = true,
            })
        };
        if scanned.is_none() {
            return false;
        }
        // A refusing member can still end by itself while the others are being killed, so only
        // the last scan's refusals count.
        if !live {
            return !refused;
        }
        unsafe { pause_between_group_probes() };
    }
}

/// One listed process of a terminal's session. Its `/proc` entry is `name` (NUL-terminated) under
/// `directory`, which is open only during the visit.
#[cfg(any(target_os = "linux", target_os = "android"))]
struct SessionMember<'a> {
    directory: RawFd,
    name: &'a [u8],
    pid: libc::pid_t,
}

/// Shows `visit` every listed process of `session` except its leader. `None` when the process
/// table cannot be read. Runs in the guardian after `fork`, so `visit` may not allocate.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn visit_session_members(
    session: libc::pid_t,
    mut visit: impl FnMut(SessionMember<'_>),
) -> Option<()> {
    let _ = unsafe {
        scan_proc(|event| {
            if let ProcScan::Process {
                directory,
                name,
                pid,
            } = event
                && pid != session
                && libc::getsid(pid) == session
            {
                visit(SessionMember {
                    directory,
                    name,
                    pid,
                });
            }
            ControlFlow::<()>::Continue(())
        })
    }?;
    Some(())
}

/// Kills one session member, answering whether it was still running. `None` when its state could
/// not be read or it could not be signalled.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn kill_session_member(member: SessionMember<'_>, session: libc::pid_t) -> Option<bool> {
    let SessionMember {
        directory,
        name,
        pid,
    } = member;
    let pinned = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if pinned >= 0 {
        let pinned = pinned as RawFd;
        let running = unsafe { kill_pinned_session_member(pinned, directory, name, pid, session) };
        unsafe { libc::close(pinned) };
        return running;
    }
    match unsafe { errno_raw() } {
        libc::ESRCH => Some(false),
        // Older kernels and seccomp profiles can lack pidfds. Recheck the process birth time and
        // session immediately before signaling it.
        libc::ENOSYS | libc::EPERM => {
            let state = unsafe { proc_pid_state(directory, name) }?;
            let settled = !state.running
                || unsafe {
                    kill_unpinned_linux_pid(directory, name, pid, session, state.start_time)
                };
            settled.then_some(state.running)
        }
        _ => None,
    }
}

/// [`kill_session_member`] through a pidfd, which the caller closes.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn kill_pinned_session_member(
    pinned: RawFd,
    directory: RawFd,
    name: &[u8],
    pid: libc::pid_t,
    session: libc::pid_t,
) -> Option<bool> {
    // The pid may have been recycled between the first session check and the pin.
    if unsafe { libc::getsid(pid) } != session {
        return Some(false);
    }
    let state = unsafe { proc_pid_state(directory, name) }?;
    if !state.running {
        return Some(false);
    }
    unsafe {
        finish_pidfd_signal(
            kill_pinned_linux_pid(pinned),
            directory,
            name,
            pid,
            session,
            state.start_time,
        )
    }
    .then_some(true)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn parse_proc_pid(name: &[u8]) -> Option<libc::pid_t> {
    if !name.first()?.is_ascii_digit() {
        return None;
    }
    let mut pid = 0_i32;
    for byte in name {
        if *byte == 0 {
            return Some(pid);
        }
        if !byte.is_ascii_digit() {
            return None;
        }
        pid = pid.checked_mul(10)?.checked_add(i32::from(*byte - b'0'))?;
    }
    None
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[derive(Clone, Copy)]
struct ProcPidState {
    running: bool,
    start_time: u64,
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn proc_pid_state(directory: RawFd, name: &[u8]) -> Option<ProcPidState> {
    let mut path = [0_u8; 32];
    let end = name.iter().position(|byte| *byte == 0)?;
    if end + b"/stat\0".len() > path.len() {
        return None;
    }
    path[..end].copy_from_slice(&name[..end]);
    path[end..end + b"/stat\0".len()].copy_from_slice(b"/stat\0");
    let file = unsafe {
        libc::openat(
            directory,
            path.as_ptr().cast(),
            libc::O_RDONLY | libc::O_CLOEXEC,
        )
    };
    if file < 0 {
        return (unsafe { errno_raw() } == libc::ENOENT).then_some(ProcPidState {
            running: false,
            start_time: 0,
        });
    }
    let state = unsafe { read_proc_pid_state(file) };
    unsafe { libc::close(file) };
    state
}

/// Reads an open `/proc/<pid>/stat`. A process reaped after the open answers `ESRCH` here,
/// which means gone, exactly like `ENOENT` from the open itself.
#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn read_proc_pid_state(file: RawFd) -> Option<ProcPidState> {
    let mut stat = [0_u8; 512];
    let read = unsafe { libc::read(file, stat.as_mut_ptr().cast(), stat.len()) };
    if read < 0 && unsafe { errno_raw() } == libc::ESRCH {
        return Some(ProcPidState {
            running: false,
            start_time: 0,
        });
    }
    if read <= 0 {
        return None;
    }
    parse_proc_pid_state(&stat[..read as usize])
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn parse_proc_pid_state(stat: &[u8]) -> Option<ProcPidState> {
    let end = stat.iter().rposition(|byte| *byte == b')')?;
    let mut fields = stat
        .get(end + 1..)?
        .split(|byte| byte.is_ascii_whitespace())
        .filter(|field| !field.is_empty());
    let state = *fields.next()?.first()?;
    let start_time = fields.nth(18)?;
    let mut parsed = 0_u64;
    for byte in start_time {
        if !byte.is_ascii_digit() {
            return None;
        }
        parsed = parsed
            .checked_mul(10)?
            .checked_add(u64::from(*byte - b'0'))?;
    }
    Some(ProcPidState {
        running: !matches!(state, b'Z' | b'X'),
        start_time: parsed,
    })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn kill_unpinned_linux_pid(
    directory: RawFd,
    name: &[u8],
    pid: libc::pid_t,
    session: libc::pid_t,
    start_time: u64,
) -> bool {
    let Some(state) = (unsafe { proc_pid_state(directory, name) }) else {
        return false;
    };
    if !state.running || state.start_time != start_time {
        return true;
    }
    let observed_session = unsafe { libc::getsid(pid) };
    if observed_session != session {
        return observed_session > 0 || unsafe { errno_raw() } == libc::ESRCH;
    }
    // Unlike a pidfd, this leaves a narrow PID-reuse race between the final SID check and kill.
    // The session leader stays unreaped and pins its SID, limiting accidental cross-session hits.
    let result = unsafe { libc::kill(pid, libc::SIGKILL) };
    result == 0 || unsafe { errno_raw() } == libc::ESRCH
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn kill_pinned_linux_pid(pinned: RawFd) -> Result<(), libc::c_int> {
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pinned,
            libc::SIGKILL,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result == 0 {
        return Ok(());
    }
    let error = unsafe { errno_raw() };
    if error == libc::ESRCH {
        return Ok(());
    }
    Err(error)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn finish_pidfd_signal(
    attempt: Result<(), libc::c_int>,
    directory: RawFd,
    name: &[u8],
    pid: libc::pid_t,
    session: libc::pid_t,
    start_time: u64,
) -> bool {
    match attempt {
        Ok(()) => true,
        Err(libc::ENOSYS | libc::EPERM) => unsafe {
            kill_unpinned_linux_pid(directory, name, pid, session, start_time)
        },
        Err(_) => false,
    }
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
type SessionMember<'a> = libc::pid_t;

/// The macOS counterpart of the Linux `/proc` visit, with the same answer.
#[cfg(target_os = "macos")]
unsafe fn visit_session_members(
    session: libc::pid_t,
    mut visit: impl FnMut(SessionMember<'_>),
) -> Option<()> {
    // libproc is a thin kernel wrapper here, but Apple does not formally promise these calls are
    // async-signal-safe. Keep all storage on this guardian's stack and avoid allocator use.
    let mut pids = [0_i32; 65_536];
    let count = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            i32::try_from(std::mem::size_of_val(&pids)).ok()?,
        )
    };
    if count <= 0 || count as usize >= pids.len() {
        return None;
    }
    for pid in pids[..count as usize].iter().copied() {
        if pid > 0 && pid != session && unsafe { libc::getsid(pid) } == session {
            visit(pid);
        }
    }
    Some(())
}

/// Whether `group` has a running member besides its exited leader. macOS has no subreaper, so
/// `launchd` reaps the members and only a look before the kill can tell.
#[cfg(target_os = "macos")]
unsafe fn group_has_running_member(group: libc::pid_t) -> bool {
    // As in `visit_session_members`: stack storage only, in a guardian after `fork`.
    let mut pids = [0_i32; 65_536];
    let count = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids) as libc::c_int,
        )
    };
    let count = usize::try_from(count).unwrap_or(0).min(pids.len());
    pids[..count].iter().copied().any(|pid| {
        if pid <= 0 || pid == group || unsafe { libc::getpgid(pid) } != group {
            return false;
        }
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let read = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        read == size && unsafe { info.assume_init() }.pbi_status != libc::SZOMB
    })
}

/// Kills one session member, answering whether it was still running. `None` when its state could
/// not be read or it could not be signalled.
#[cfg(target_os = "macos")]
unsafe fn kill_session_member(pid: SessionMember<'_>, session: libc::pid_t) -> Option<bool> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    if unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    } != size
    {
        return (unsafe { libc::getsid(pid) } != session).then_some(false);
    }
    let info = unsafe { info.assume_init() };
    if info.pbi_status == libc::SZOMB {
        return Some(false);
    }
    // macOS has no public pidfd equivalent. Recheck SID immediately before signaling this
    // process, though PID reuse between the check and kill remains possible.
    if unsafe { libc::getsid(pid) } == session
        && unsafe { libc::kill(pid, libc::SIGKILL) } < 0
        && unsafe { errno_raw() } != libc::ESRCH
    {
        return None;
    }
    Some(true)
}

// Other Unix targets retain the existing process-group containment behavior.
#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
unsafe fn visit_session_members(
    _session: libc::pid_t,
    _visit: impl FnMut(SessionMember<'_>),
) -> Option<()> {
    Some(())
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
unsafe fn kill_session_member(_pid: SessionMember<'_>, _session: libc::pid_t) -> Option<bool> {
    Some(false)
}

/// Waits between group probes in [`wait_group_empty`].
///
/// `nanosleep` is async-signal-safe, which is what this post-`fork` guardian is restricted to, and
/// the interval matches the Windows Job path's empty-group poll. A bare `spin_loop` hint is only a
/// pause instruction, not a wait: a descendant that takes tens of milliseconds to die — or that
/// sits in uninterruptible sleep, or answers `EPERM` — would pin a core for that entire interval,
/// while the supervisor blocks in `wait_guardian` holding one of its bounded live-child permits.
unsafe fn pause_between_group_probes() {
    let interval = libc::timespec {
        tv_sec: 0,
        tv_nsec: 10_000_000,
    };
    // SAFETY: `interval` is a fully initialised `timespec` that outlives the call, and a null
    // remainder pointer is the documented way to discard an unslept interval after a signal.
    unsafe { libc::nanosleep(&raw const interval, std::ptr::null_mut()) };
}

unsafe fn kill_guardian_group_and_exit(guardian_pgid: libc::pid_t) -> ! {
    unsafe { libc::kill(-guardian_pgid, libc::SIGKILL) };
    unsafe { libc::_exit(127) }
}

unsafe fn kill_target_and_guardian_and_exit(
    target_pgid: libc::pid_t,
    guardian_pgid: libc::pid_t,
    terminal: bool,
) -> ! {
    unsafe { libc::kill(-target_pgid, libc::SIGKILL) };
    if terminal {
        let _ = unsafe { kill_session_members(target_pgid) };
    }
    unsafe { libc::kill(-guardian_pgid, libc::SIGKILL) };
    unsafe { libc::_exit(127) }
}

fn write_one_parent(descriptor: RawFd, byte: u8) -> io::Result<()> {
    loop {
        // SAFETY: the byte reference is valid and the descriptor is an owned pipe endpoint.
        let written = unsafe { libc::write(descriptor, (&raw const byte).cast(), 1) };
        if written == 1 {
            return Ok(());
        }
        if written < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return Err(io::Error::last_os_error());
    }
}

unsafe fn write_status_raw(descriptor: RawFd, status: libc::c_int) -> bool {
    loop {
        let written = unsafe {
            libc::write(
                descriptor,
                (&raw const status).cast(),
                std::mem::size_of::<libc::c_int>(),
            )
        };
        if written == STATUS_BYTES as libc::ssize_t {
            return true;
        }
        if written < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return false;
    }
}

unsafe fn read_one_raw(descriptor: RawFd) -> Option<u8> {
    let mut byte = 0;
    loop {
        let read = unsafe { libc::read(descriptor, (&raw mut byte).cast(), 1) };
        if read == 1 {
            return Some(byte);
        }
        if read < 0 && unsafe { errno_raw() } == libc::EINTR {
            continue;
        }
        return None;
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn errno_raw() -> libc::c_int {
    // SAFETY: libc exposes this thread-local errno location on Linux and Android.
    unsafe { *libc::__errno_location() }
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd"
))]
unsafe fn errno_raw() -> libc::c_int {
    // SAFETY: libc exposes this thread-local errno location on BSD-derived Unix targets.
    unsafe { *libc::__error() }
}

#[cfg(test)]
mod pty_master_tests;

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

    use super::collect_inheritable;
    use super::{exhausted_search_error, search_continues};

    /// The errnos of glibc's `execvp` walk: absent or refused candidates go on, found-file
    /// failures stop.
    #[test]
    fn the_path_walk_continues_exactly_for_the_execvp_errnos() {
        for (name, errno, continues) in [
            ("EACCES", libc::EACCES, true),
            ("ENOENT", libc::ENOENT, true),
            ("ENOTDIR", libc::ENOTDIR, true),
            ("ESTALE", libc::ESTALE, true),
            ("ENODEV", libc::ENODEV, true),
            ("ETIMEDOUT", libc::ETIMEDOUT, true),
            ("ENOEXEC", libc::ENOEXEC, false),
            ("ETXTBSY", libc::ETXTBSY, false),
            ("E2BIG", libc::E2BIG, false),
            ("ELOOP", libc::ELOOP, false),
            ("ENAMETOOLONG", libc::ENAMETOOLONG, false),
            ("ENOMEM", libc::ENOMEM, false),
            ("EMFILE", libc::EMFILE, false),
        ] {
            assert_eq!(
                search_continues(errno),
                continues,
                "({name}): expected search_continues {continues} | received {}",
                !continues
            );
        }
    }

    #[test]
    fn an_exhausted_walk_reports_a_remembered_eacces_over_the_last_errno() {
        assert_eq!(exhausted_search_error(libc::ENOENT, true), libc::EACCES);
        assert_eq!(exhausted_search_error(libc::ENOENT, false), libc::ENOENT);
        assert_eq!(exhausted_search_error(libc::ENOTDIR, false), libc::ENOTDIR);
    }

    #[test]
    fn close_except_closes_every_unlisted_descriptor_and_keeps_the_listed_one() {
        use std::os::fd::AsRawFd;

        let (kept_read, kept_write) = super::pipe_cloexec().expect("kept pipe opens");
        let (stray_read, stray_write) = super::pipe_cloexec().expect("stray pipe opens");
        let limit = super::descriptor_limit().expect("descriptor limit is finite");
        let kept = kept_write.as_raw_fd();
        let strays = [stray_read.as_raw_fd(), stray_write.as_raw_fd(), 0];

        // SAFETY: the child calls only async-signal-safe functions before `_exit`.
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "expected fork to succeed | received {pid}");
        if pid == 0 {
            unsafe { super::close_except(&[kept], limit) };
            for (index, stray) in strays.iter().enumerate() {
                if unsafe { libc::fcntl(*stray, libc::F_GETFD) } >= 0 {
                    unsafe { libc::_exit(10 + index as libc::c_int) };
                }
            }
            if unsafe { libc::write(kept, b"k".as_ptr().cast(), 1) } != 1 {
                unsafe { libc::_exit(20) };
            }
            unsafe { libc::_exit(0) };
        }
        drop(kept_write);

        let status = super::wait_for_guardian(pid).expect("child is reaped");
        let mut byte = [0_u8; 1];
        // SAFETY: `byte` is valid storage for the one byte requested.
        let read = unsafe { libc::read(kept_read.as_raw_fd(), byte.as_mut_ptr().cast(), 1) };
        assert_eq!(
            (status.code(), read, byte[0]),
            (Some(0), 1, b'k'),
            "expected child exit 0 with the kept pipe still writable | received exit {:?} \
             (10-12: stray read end, stray write end or stdin stayed open; 20: kept pipe closed)",
            status.code()
        );
    }

    /// Regression: without `close_range` every descriptor up to the limit was closed one by one,
    /// which takes seconds per launch when the limit is large. The descriptor above the limit
    /// passed here is one only the `/proc/self/fd` listing can find.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn without_close_range_the_open_descriptors_are_closed_from_the_listing() {
        use std::os::fd::{AsRawFd, RawFd};

        unsafe fn refused(_: RawFd, _: RawFd) -> bool {
            false
        }
        const ABOVE_THE_LIMIT: RawFd = 200;

        let (kept_read, kept_write) = super::pipe_cloexec().expect("kept pipe opens");
        let (stray_read, _stray_write) = super::pipe_cloexec().expect("stray pipe opens");
        let kept = kept_write.as_raw_fd();
        let stray = stray_read.as_raw_fd();

        // SAFETY: the child calls only async-signal-safe functions before `_exit`.
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "expected fork to succeed | received {pid}");
        if pid == 0 {
            let high = unsafe { libc::fcntl(stray, libc::F_DUPFD, ABOVE_THE_LIMIT) };
            if high < ABOVE_THE_LIMIT {
                unsafe { libc::_exit(9) };
            }
            if !unsafe { super::close_except_on_linux(&[kept], ABOVE_THE_LIMIT, refused) } {
                unsafe { libc::_exit(8) };
            }
            for (status, closed) in [(10, stray), (11, high), (12, 0)] {
                if unsafe { libc::fcntl(closed, libc::F_GETFD) } >= 0 {
                    unsafe { libc::_exit(status) };
                }
            }
            if unsafe { libc::write(kept, b"k".as_ptr().cast(), 1) } != 1 {
                unsafe { libc::_exit(20) };
            }
            unsafe { libc::_exit(0) };
        }
        drop(kept_write);

        let status = super::wait_for_guardian(pid).expect("child is reaped");
        let mut byte = [0_u8; 1];
        // SAFETY: `byte` is valid storage for the one byte requested.
        let read = unsafe { libc::read(kept_read.as_raw_fd(), byte.as_mut_ptr().cast(), 1) };
        assert_eq!(
            (status.code(), read, byte[0]),
            (Some(0), 1, b'k'),
            "expected child exit 0 with the kept pipe still writable | received exit {:?} \
             (8: listing not read; 9: no high descriptor; 10-12: stray, high or stdin stayed \
             open; 20: kept pipe closed)",
            status.code()
        );
    }

    /// A descriptor numbered above what the macOS census can list from its stack buffer must
    /// still be closed: there the census cannot vouch for the table, and the full walk takes over.
    #[test]
    fn close_except_closes_a_descriptor_numbered_above_the_census_buffer() {
        use std::os::fd::{AsRawFd, RawFd};

        const HIGH: RawFd = 1100;
        const SOFT_LIMIT: libc::rlim_t = 2048;
        // The exit status of a child whose host cannot give it a descriptor numbered that high.
        const UNAVAILABLE: libc::c_int = 77;

        let (kept_read, kept_write) = super::pipe_cloexec().expect("kept pipe opens");
        let (stray_read, _stray_write) = super::pipe_cloexec().expect("stray pipe opens");
        let kept = kept_write.as_raw_fd();
        let stray = stray_read.as_raw_fd();

        // The high descriptor is made in the child, so this process keeps its small table and
        // every other test in it keeps the fast path.
        // SAFETY: the child calls only async-signal-safe functions before `_exit`.
        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "expected fork to succeed | received {pid}");
        if pid == 0 {
            let mut limits = libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limits) } != 0 {
                unsafe { libc::_exit(UNAVAILABLE) };
            }
            if limits.rlim_cur < SOFT_LIMIT {
                limits.rlim_cur = SOFT_LIMIT.min(limits.rlim_max);
                if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limits) } != 0 {
                    unsafe { libc::_exit(UNAVAILABLE) };
                }
            }
            let high = unsafe { libc::fcntl(stray, libc::F_DUPFD, HIGH) };
            if high < HIGH {
                unsafe { libc::_exit(UNAVAILABLE) };
            }
            unsafe { super::close_except(&[kept], high + 1) };
            if unsafe { libc::fcntl(high, libc::F_GETFD) } >= 0 {
                unsafe { libc::_exit(10) };
            }
            if unsafe { libc::write(kept, b"k".as_ptr().cast(), 1) } != 1 {
                unsafe { libc::_exit(20) };
            }
            unsafe { libc::_exit(0) };
        }
        drop(kept_write);

        let status = super::wait_for_guardian(pid).expect("child is reaped");
        if status.code() == Some(UNAVAILABLE) {
            eprintln!("skipped: this host's RLIMIT_NOFILE cannot provide descriptor {HIGH}");
            return;
        }
        let mut byte = [0_u8; 1];
        // SAFETY: `byte` is valid storage for the one byte requested.
        let read = unsafe { libc::read(kept_read.as_raw_fd(), byte.as_mut_ptr().cast(), 1) };
        assert_eq!(
            (status.code(), read, byte[0]),
            (Some(0), 1, b'k'),
            "expected child exit 0 with descriptor {HIGH} closed and the kept pipe still writable \
             | received exit {:?} (10: the high descriptor stayed open; 20: kept pipe closed)",
            status.code()
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn proc_pid_parser_accepts_only_bounded_decimal_entries() {
        use super::parse_proc_pid;

        assert_eq!(parse_proc_pid(b"1234\0"), Some(1234));
        assert_eq!(parse_proc_pid(b".\0"), None);
        assert_eq!(parse_proc_pid(b"12x\0"), None);
        assert_eq!(parse_proc_pid(b"999999999999\0"), None);
        assert_eq!(parse_proc_pid(b"12"), None);
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn the_task_children_fallback_path_names_this_pid() {
        let mut out = [0_u8; 64];
        let length = super::task_children_path(4096, &mut out).expect("path fits");
        assert_eq!(
            &out[..=length],
            b"/proc/self/task/4096/children\0",
            "expected the pre-3.17 children path | received {:?}",
            String::from_utf8_lossy(&out[..=length])
        );
        assert_eq!(super::task_children_path(0, &mut out), None);
        assert_eq!(super::task_children_path(4096, &mut [0_u8; 8]), None);
    }

    /// The fallback is exercised on every Linux runner, including kernels with `children`.
    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_fallback_lists_owned_children_but_not_nonchildren_or_the_watchdog() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("child starts");
        let pid = child.id() as libc::pid_t;
        let mut deadline = unsafe { super::monotonic_now() }.expect("monotonic clock");
        deadline.tv_sec += 5;
        let mut children = [0; 512];
        let found = unsafe { super::find_own_children(0, &mut children, &deadline) };
        let owned = found.map(|count| children[..count].to_vec());
        let mut excluded = [0; 512];
        let hidden = unsafe { super::find_own_children(pid, &mut excluded, &deadline) };
        // Other libtest threads may reap their own children after the scan. Keep the
        // positive fixture alive until both scans finish, and use stable non-child
        // identities for negative assertions rather than rechecking those transient PIDs.
        let parent = unsafe { libc::getppid() };
        let _ = child.kill();
        child.wait().expect("child reaped");
        let owned = owned.expect("procfs traversal succeeds");
        assert!(
            owned.contains(&pid),
            "expected owned child {pid} | received {owned:?}"
        );
        assert!(
            !owned.contains(&parent),
            "expected non-child parent {parent} to stay excluded | received {owned:?}"
        );
        let hidden = hidden.expect("filtered traversal succeeds");
        assert!(
            !excluded[..hidden].contains(&pid),
            "expected watchdog {pid} to stay excluded"
        );
        assert!(
            !owned.contains(&unsafe { libc::getpid() }),
            "the guardian cannot list itself"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_proc_scan_visits_this_process_and_stops_when_the_visitor_breaks() {
        use std::ops::ControlFlow;

        let own = unsafe { libc::getpid() };
        let mut after_break = 0;
        let mut found = false;
        let scan = unsafe {
            super::scan_proc(|event| {
                if found {
                    after_break += 1;
                }
                if let super::ProcScan::Process { pid, .. } = event
                    && pid == own
                {
                    found = true;
                    return ControlFlow::Break(pid);
                }
                ControlFlow::Continue(())
            })
        };
        assert_eq!(
            scan,
            Some(ControlFlow::Break(own)),
            "(proc scan): expected a break at this process | received {scan:?}"
        );
        assert_eq!(
            after_break, 0,
            "(proc scan): expected no visit after the break | received {after_break}"
        );
        let whole = unsafe { super::scan_proc(|_| ControlFlow::<()>::Continue(())) };
        assert_eq!(
            whole,
            Some(ControlFlow::Continue(())),
            "(proc scan): expected a scan nobody stops to reach the end | received {whole:?}"
        );
    }

    /// Models a deadline that expires after the scanner has confirmed one batch of children.
    #[cfg(target_os = "linux")]
    struct ExpireAfterProgress;

    #[cfg(target_os = "linux")]
    impl ExpireAfterProgress {
        fn expired(&self, confirmed: usize) -> bool {
            confirmed > 0
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_fallback_keeps_confirmed_children_when_its_budget_expires() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("child starts");
        let mut out = [0; 512];
        let budget = ExpireAfterProgress;
        let found = unsafe {
            super::find_own_children_with_budget(0, &mut out, |count| budget.expired(count))
        };
        let _ = child.kill();
        child.wait().expect("child reaped");
        assert!(
            found.is_some_and(|count| count > 0),
            "expected confirmed children to survive budget expiry | received {found:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn procfs_fallback_refuses_an_expired_cleanup_budget() {
        let mut out = [0; 8];
        let expired = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        assert_eq!(
            unsafe { super::find_own_children(0, &mut out, &expired) },
            None
        );
    }

    /// `<defunct>` children of `parent`, read from `/proc`.
    #[cfg(target_os = "linux")]
    fn zombie_children(parent: libc::pid_t) -> Vec<libc::pid_t> {
        std::fs::read_dir("/proc")
            .expect("proc is readable")
            .filter_map(|entry| {
                entry
                    .ok()?
                    .file_name()
                    .to_str()?
                    .parse::<libc::pid_t>()
                    .ok()
            })
            .filter(|pid| {
                let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                    return false;
                };
                let Some((_, rest)) = stat.rsplit_once(')') else {
                    return false;
                };
                let mut fields = rest.split_whitespace();
                let state = fields.next();
                let ppid = fields
                    .next()
                    .and_then(|value| value.parse::<libc::pid_t>().ok());
                state == Some("Z") && ppid == Some(parent)
            })
            .collect()
    }

    /// As a subreaper the guardian adopts orphans; one that exits while the target still runs
    /// must be reaped then, not left `<defunct>` for the target's whole life.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn adopted_children_that_exit_are_reaped_while_the_target_runs() {
        use crate::subprocess::ProcessRequest;

        let request = ProcessRequest::new(
            "/bin/sh",
            [
                "-c",
                "for i in 1 2 3 4 5; do /bin/sh -c 'sleep 0.05 &'; done; sleep 30",
            ],
        );
        let mut child = crate::blocking::run_blocking(move || super::spawn(&request))
            .await
            .expect("guardian starts");
        child.wait_ready().await.expect("target is ready");
        child.release_start().expect("target is released");
        child.wait_exec().await.expect("target executes");
        let guardian = child.pid;

        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        let zombies = zombie_children(guardian);

        child.force().expect("target group is killed");
        let _ = child.wait_target().await;
        child.finalize().expect("guardian is finalized");
        child.wait_guardian().await.expect("guardian exits");
        crate::blocking::run_blocking(move || drop(child)).await;
        assert_eq!(
            zombies,
            Vec::<libc::pid_t>::new(),
            "expected no zombies under guardian {guardian} while its target runs | received \
             {zombies:?}"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn child_listing_parser_skips_the_watchdog_and_a_cut_trailing_pid() {
        let mut out = [0; 8];
        let count = super::parse_child_pids(b"41 7 1 42 4", 7, &mut out);
        assert_eq!(
            &out[..count],
            &[41, 42],
            "expected adopted pids [41, 42] | received {:?}",
            &out[..count]
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn proc_stat_parser_uses_birth_time_after_last_command_parenthesis() {
        let stat =
            b"123 (shell ) child) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 20\n";
        let parsed = super::parse_proc_pid_state(stat).expect("valid proc stat");
        assert!(parsed.running);
        assert_eq!(parsed.start_time, 987654);
    }

    /// One member exiting between the open and the read must not end the whole session scan.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn a_process_reaped_after_its_stat_was_opened_reads_as_gone() {
        use std::os::fd::AsRawFd;

        let mut child = std::process::Command::new("/bin/sleep")
            .arg("60")
            .spawn()
            .expect("spawn a process to reap");
        let stat = std::fs::File::open(format!("/proc/{}/stat", child.id()));
        child.kill().expect("kill the child");
        child.wait().expect("reap the child");
        let stat = stat.expect("open the live child's stat");
        // SAFETY: the descriptor stays open for the call.
        let state = unsafe { super::read_proc_pid_state(stat.as_raw_fd()) };
        assert_eq!(
            state.map(|state| state.running),
            Some(false),
            "(proc stat): expected a reaped process to read as gone | received: no answer or running"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn unpinned_linux_session_member_is_killed_with_matching_birth_time() {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::{CommandExt, ExitStatusExt};

        let mut command = std::process::Command::new("/bin/sleep");
        command.arg("60");
        // SAFETY: only the direct libc setsid syscall runs between fork and exec.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = command.spawn().expect("spawn isolated session member");
        let pid = child.id() as libc::pid_t;
        let directory = std::fs::File::open("/proc").expect("open proc directory");
        let name = format!("{pid}\0");
        // SAFETY: the test child is alive and the /proc descriptor remains open.
        let state = unsafe { super::proc_pid_state(directory.as_raw_fd(), name.as_bytes()) }
            .expect("read child identity");
        let stale_identity = unsafe {
            super::kill_unpinned_linux_pid(
                directory.as_raw_fd(),
                name.as_bytes(),
                pid,
                pid,
                state.start_time + 1,
            )
        };
        let stale_child_alive = child.try_wait().expect("check child").is_none();
        let killed = unsafe {
            super::kill_unpinned_linux_pid(
                directory.as_raw_fd(),
                name.as_bytes(),
                pid,
                pid,
                state.start_time,
            )
        };
        if !killed {
            let _ = child.kill();
        }
        let status = child.wait().expect("reap child");
        assert!(stale_identity, "stale identity needs no signal");
        assert!(stale_child_alive, "stale identity must not signal child");
        assert!(killed, "fallback signals the matching session member");
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }

    /// A `sudo` child refuses the signal. The processes the user owns must still be killed.
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
    #[test]
    fn a_member_that_refuses_the_kill_does_not_protect_the_rest_of_its_session() {
        use std::io::BufRead;
        use std::os::unix::process::CommandExt;

        let mut command = std::process::Command::new("/bin/sh");
        command
            .args(["-c", "sleep 60 & sleep 60 & sleep 60 & echo $!; wait"])
            .stdout(std::process::Stdio::piped());
        // SAFETY: only the direct libc setsid syscall runs between fork and exec.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut leader = command.spawn().expect("spawn an isolated session");
        let mut ready = String::new();
        std::io::BufReader::new(leader.stdout.take().expect("stdout is piped"))
            .read_line(&mut ready)
            .expect("the session leader reports its last child");
        let session = leader.id() as libc::pid_t;

        // Whichever member the scan lists first refuses, so the others always come after it.
        let mut refusing = 0;
        let mut killed = std::collections::BTreeSet::new();
        // SAFETY: the unreaped leader pins the session ID for the whole sweep.
        let all_gone = unsafe {
            super::kill_session_members_with(session, |member| {
                #[cfg(not(target_os = "macos"))]
                let pid = member.pid;
                #[cfg(target_os = "macos")]
                let pid = member;
                if refusing == 0 || refusing == pid {
                    refusing = pid;
                    return None;
                }
                killed.insert(pid);
                super::kill_session_member(member, session)
            })
        };
        // SAFETY: both processes are this test's own; the group is the leader's.
        unsafe { libc::kill(-session, libc::SIGKILL) };
        leader.wait().expect("reap the leader");

        assert!(refusing > 0, "expected the sweep to list a session member");
        assert_eq!(
            killed.len(),
            2,
            "(session sweep): expected the 2 members besides {refusing} to be killed | \
             received: {killed:?}"
        );
        assert!(
            !all_gone,
            "(session sweep): expected a report that {refusing} was left behind | received: \
             all gone"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn unavailable_pidfd_signal_falls_back_to_checked_pid_signal() {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::{CommandExt, ExitStatusExt};

        for error in [libc::EPERM, libc::ENOSYS] {
            let mut command = std::process::Command::new("/bin/sleep");
            command.arg("60");
            // SAFETY: only the direct libc setsid syscall runs between fork and exec.
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let mut child = command.spawn().expect("spawn isolated session member");
            let pid = child.id() as libc::pid_t;
            let directory = std::fs::File::open("/proc").expect("open proc directory");
            let name = format!("{pid}\0");
            let state = unsafe { super::proc_pid_state(directory.as_raw_fd(), name.as_bytes()) }
                .expect("read child identity");

            // Inject the syscall result without installing a process-wide seccomp profile.
            let fatal = unsafe {
                super::finish_pidfd_signal(
                    Err(libc::EIO),
                    directory.as_raw_fd(),
                    name.as_bytes(),
                    pid,
                    pid,
                    state.start_time,
                )
            };
            let alive_after_fatal = child.try_wait().expect("check child").is_none();
            let killed = unsafe {
                super::finish_pidfd_signal(
                    Err(error),
                    directory.as_raw_fd(),
                    name.as_bytes(),
                    pid,
                    pid,
                    state.start_time,
                )
            };
            if !killed {
                let _ = child.kill();
            }
            let status = child.wait().expect("reap child");
            assert!(!fatal, "unrelated pidfd errors must remain cleanup errors");
            assert!(alive_after_fatal, "unrelated errors must not signal by PID");
            assert!(killed, "pidfd_send_signal errno={error} must fall back");
            assert_eq!(status.signal(), Some(libc::SIGKILL));
        }
    }

    #[tokio::test]
    async fn registered_descriptors_carry_bytes_through_the_pty_wrappers() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (read_end, write_end) = super::pipe_cloexec().expect("pipe opens");
        super::set_nonblocking(&read_end).expect("read end is nonblocking");
        super::set_nonblocking(&write_end).expect("write end is nonblocking");
        let mut reader =
            super::PtyReader(super::register_pty_fd(read_end).expect("read end registers"));
        let mut writer =
            super::PtyWriter(super::register_pty_fd(write_end).expect("write end registers"));

        writer.write_all(b"ping").await.expect("bytes are written");
        let mut received = [0_u8; 4];
        reader
            .read_exact(&mut received)
            .await
            .expect("bytes are read");
        assert_eq!(
            &received, b"ping",
            "expected bytes: ping | received: {received:?}"
        );
    }

    /// Regression test: this snapshot used to `.expect("OS environment has no NUL")` on every
    /// entry, so a single name `environment_entry` refuses — a leading `=`, which
    /// `std::env::vars_os` keeps as part of the name, or an empty one — panicked the supervisor
    /// task and turned every command on the host into `SupervisorUnavailable`, blaming a NUL
    /// byte that was never there.
    #[test]
    fn unrepresentable_inherited_names_are_dropped_rather_than_panicking() {
        let entries = [
            ("=C:", "C:\\work"),
            ("", "empty name"),
            ("PATH", "/usr/bin"),
        ]
        .map(|(key, value)| (OsString::from(key), OsString::from(value)));

        let inherited = collect_inheritable(entries.into_iter());

        let rendered: Vec<_> = inherited
            .iter()
            .map(|entry| entry.to_str().expect("test entries are UTF-8").to_owned())
            .collect();
        assert_eq!(
            rendered,
            vec!["PATH=/usr/bin".to_owned()],
            "expected only entries execve can carry | received the refused names too"
        );
    }

    /// What `pid` is to this process, probed without reaping it: `waitid` with `WNOWAIT` leaves an
    /// exited child in place, so the probe itself never hides a missing reaper.
    ///
    /// Usage: `assert_eq!(child_state(pid), "reaped");`
    fn child_state(pid: libc::pid_t) -> &'static str {
        // SAFETY: `siginfo_t` is an all-zeroable C output structure that `waitid` fills.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let flags = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
        // SAFETY: `info` is valid storage and `P_PID` names a single process.
        let probed = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &raw mut info, flags) };
        if probed != 0 {
            return match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::ECHILD) => "reaped",
                _ => "unknown (waitid failed)",
            };
        }
        // SAFETY: a successful `waitid` filled `info`.
        match unsafe { info.si_pid() } {
            0 => "still running",
            _ => "exited but unreaped (zombie)",
        }
    }

    /// Waits for the guardian's detached reaper without reaping the child from the test.
    ///
    /// Usage: `assert_guardian_reaped(pid).await;`
    async fn assert_guardian_reaped(pid: libc::pid_t) {
        let mut state = child_state(pid);
        for _ in 0..500 {
            if state == "reaped" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            state = child_state(pid);
        }
        assert_eq!(
            state, "reaped",
            "expected guardian pid {pid} reaped | received: {state}"
        );
    }

    /// Regression test: `from_raw` started the guardian's wait task only after every fallible
    /// setup step, so an error after the fork (a failed `epoll_ctl` while registering the PTY
    /// descriptors, say) dropped the guardian's pipes, the guardian exited, and nothing ever
    /// waited on its pid: it stayed a zombie until the runtime exited.
    #[tokio::test]
    async fn a_setup_error_after_the_fork_still_reaps_the_guardian() {
        use std::cell::Cell;
        use std::os::fd::OwnedFd;

        use crate::subprocess::ProcessRequest;

        // The last of the five parent endpoints a request without stdin makes nonblocking.
        const FAILING_CALL: usize = 5;
        let request = ProcessRequest::new("/bin/sh", ["-c", "sleep 30"]);
        let raw = crate::blocking::run_blocking(move || super::spawn_raw(&request, None))
            .await
            .expect("guardian forks");
        let pid = raw.pid;
        let calls = Cell::new(0);
        let fail_on_last_endpoint = |_: &OwnedFd| {
            calls.set(calls.get() + 1);
            if calls.get() == FAILING_CALL {
                return Err(std::io::Error::other("injected nonblocking failure"));
            }
            Ok(())
        };

        let error = super::GuardianChild::from_raw_with(raw, fail_on_last_endpoint)
            .err()
            .expect("expected the injected setup failure | received a guardian child");

        assert_eq!(
            error.to_string(),
            "injected nonblocking failure",
            "expected the original setup error to be returned | received: {error}"
        );
        assert_guardian_reaped(pid).await;
    }

    /// Linux epoll refuses `/dev/null`, so replacing either PTY endpoint exercises a real
    /// registration error after the guardian's pipes have already joined the reactor.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_pty_registration_error_after_the_fork_still_reaps_the_guardian() {
        use crate::subprocess::ProcessRequest;

        for endpoint in ["stdout", "stdin"] {
            let request = ProcessRequest::new("/bin/sh", ["-c", "sleep 30"]);
            let mut raw =
                crate::blocking::run_blocking(move || super::spawn_raw(&request, Some((80, 24))))
                    .await
                    .expect("PTY guardian forks");
            let pid = raw.pid;
            let refused = super::open_null_stdin().expect("/dev/null opens");
            if endpoint == "stdout" {
                raw.stdout = refused;
            } else {
                raw.stdin = Some(refused);
            }

            let error = super::GuardianChild::from_raw(raw)
                .err()
                .expect("expected PTY registration failure | received a guardian child");

            assert_eq!(
                error.raw_os_error(),
                Some(libc::EPERM),
                "expected epoll to reject {endpoint} with EPERM | received: {error}"
            );
            assert_guardian_reaped(pid).await;
        }
    }
}
