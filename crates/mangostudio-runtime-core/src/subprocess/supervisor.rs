//! Shared, cancellation-safe ownership of bounded child processes.
//!
//! A caller starts a process with exact argv, cwd, environment, input, and
//! capture bounds. The supervisor keeps the permit and child in one worker
//! until it publishes a terminal record, so dropping a request future cannot
//! release admission or orphan a child.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::ExitStatus;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use mango_protocol::RemoteError;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Semaphore, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use super::{
    MAX_CONCURRENT_CHILD_PROCESSES, MAX_CONCURRENT_SHELL_COMMANDS, PlatformChild, platform,
};
use crate::blocking::run_blocking;

/// The object-safe future returned by process ports.
pub type ProcessFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The largest number of [`ProcessPool::Short`] requests that may own supervisor admission state
/// at once.
///
/// Four of these can own a child (see [`MAX_CONCURRENT_CHILD_PROCESSES`]); the
/// remaining slots are bounded queueing. Refusing a larger burst keeps a caller
/// from creating unbounded tasks that each retain request input and consent state.
pub const MAX_SUPERVISED_PROCESS_REQUESTS: usize = 16;

/// The same bound for [`ProcessPool::Shell`]: as many commands may queue as may run.
const MAX_SUPERVISED_SHELL_REQUESTS: usize = 2 * MAX_CONCURRENT_SHELL_COMMANDS;

/// How long a [`ProcessPool::Shell`] request queues before it is refused.
const SHELL_QUEUE_WAIT: Duration = Duration::from_secs(60);

/// The maximum outstanding stop requests for one owned process.
///
/// Calls beyond this bound wait for the worker to receive a request or publish its terminal
/// record. This prevents cloned controls from retaining an unbounded queue of reply channels.
const MAX_PROCESS_CONTROL_COMMANDS: usize = 16;

/// How long a worker waits for its platform cleanup owner to report an empty process tree
/// before publishing the terminal record anyway.
///
/// Final cleanup is a separate process (the Unix guardian) or a kernel object poll (the Windows
/// Job), and neither is guaranteed to conclude: `wait_group_empty` treats `EPERM` and an
/// unreaped zombie group member as "still live" and polls forever, and `wait_for_job_empty` does
/// the same for a Job whose last process cannot be terminated. Without a bound here, one wedged
/// descendant would hold this request's [`ProcessControl::wait`] open forever *and* keep one of
/// its [`ProcessPool`]'s slots plus a blocking thread for the process lifetime.
/// A caller that asked for cleanup must not wait longer than this on top of its own budget —
/// the same rule the pre-supervisor `REAP_TIMEOUT` enforced, with more room for the empty-group
/// poll this cleanup additionally performs.
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a cancelled or timed-out tree has between SIGTERM and SIGKILL.
///
/// Git removes its `index.lock` on SIGTERM and cannot on SIGKILL, after which every later write to
/// that repository is refused. The grace adds to the deadline, and fits the five seconds a closing
/// session gives its handlers, so it also holds when the runtime shuts down. Windows Job children
/// have no such signal and are terminated at once.
const STOP_GRACE: Duration = Duration::from_secs(2);

/// Exact launch configuration for one process.
#[derive(Clone, Debug)]
pub struct ProcessRequest {
    /// Executable path or platform command name.
    pub program: PathBuf,
    /// Exact argv entries after the executable, never reparsed as a shell command.
    pub args: Vec<OsString>,
    /// `None` inherits the runtime environment; `Some` clears it and supplies exactly these pairs.
    pub env: Option<BTreeMap<OsString, OsString>>,
    /// Working directory when the handler contract requires one.
    pub cwd: Option<PathBuf>,
    /// Data connected to standard input.
    pub stdin: ProcessStdin,
    /// Deadline and capture limits applied to this owned process.
    pub budget: ProcessBudget,
    /// Receives every chunk read from stdout and stderr while the process runs.
    pub output_tap: Option<ProcessOutputTap>,
    /// Starts the process without a console window on Windows (`CREATE_NO_WINDOW`); ignored
    /// elsewhere and by the ConPTY terminal path. [`ProcessRequest::new`] sets it, so every git,
    /// gh, shell, MCP, install, and probe child stays hidden; `tests/spawn_boundary.rs` keeps
    /// spawn sites from bypassing the request.
    pub hide_window: bool,
    /// Which slots the process runs in; [`ProcessRequest::new`] picks [`ProcessPool::Short`].
    pub pool: ProcessPool,
}

/// The slots a process competes for, and whether its deadline covers the wait for one.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum ProcessPool {
    /// Git, `gh`, probes and other bounded work. The deadline includes queueing.
    #[default]
    Short,
    /// Commands a user wrote and installs, which may run for minutes. The deadline starts when a
    /// slot is free; the queue has its own bound, and running out of it is
    /// [`ProcessStartError::LimitExceeded`].
    Shell,
}

impl ProcessRequest {
    /// Builds a request with inherited environment, null stdin, a five-second 64-KiB budget, and
    /// no console window on Windows.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_core::subprocess::ProcessRequest;
    ///
    /// let request = ProcessRequest::new("git", ["--version"]);
    /// assert_eq!(request.args.len(), 1);
    /// ```
    #[must_use]
    pub fn new(
        program: impl Into<PathBuf>,
        args: impl IntoIterator<Item = impl Into<OsString>>,
    ) -> Self {
        Self {
            program: program.into(),
            args: args.into_iter().map(Into::into).collect(),
            env: None,
            cwd: None,
            stdin: ProcessStdin::Null,
            budget: ProcessBudget::new(Duration::from_secs(5), 64 * 1024, 64 * 1024),
            output_tap: None,
            hide_window: true,
            pool: ProcessPool::Short,
        }
    }

    /// Streams every chunk read from the child's stdout and stderr to `tap`.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_core::subprocess::{ProcessOutputTap, ProcessRequest};
    ///
    /// let (tap, _chunks) = ProcessOutputTap::channel(8);
    /// let request = ProcessRequest::new("git", ["--version"]).with_output_tap(tap);
    /// assert!(request.output_tap.is_some());
    /// ```
    #[must_use]
    pub fn with_output_tap(mut self, tap: ProcessOutputTap) -> Self {
        self.output_tap = Some(tap);
        self
    }

    /// Replaces the stdin policy.
    #[must_use]
    pub fn with_stdin(mut self, stdin: ProcessStdin) -> Self {
        self.stdin = stdin;
        self
    }

    /// Replaces the deadline and capture limits.
    #[must_use]
    pub fn with_budget(mut self, budget: ProcessBudget) -> Self {
        self.budget = budget;
        self
    }
}

/// Which child pipe a tapped chunk was read from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessStream {
    /// Standard output.
    Stdout,
    /// Standard error.
    Stderr,
}

/// One chunk read from a child pipe, forwarded whether or not the capture cap kept it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessOutputChunk {
    /// The pipe the bytes came from.
    pub stream: ProcessStream,
    /// The bytes exactly as one read returned them.
    pub bytes: Vec<u8>,
}

/// A bounded stream of output chunks for callers that report output while a process runs.
///
/// Sends apply backpressure to the pipe reader, so a slow consumer slows the child instead of
/// growing memory. A forced stop still ends a reader blocked on a full tap. Once the receiver is
/// dropped, readers keep draining their pipes to EOF without forwarding.
#[derive(Clone, Debug)]
pub struct ProcessOutputTap(mpsc::Sender<ProcessOutputChunk>);

impl ProcessOutputTap {
    /// Creates a tap holding at most `capacity` unread chunks, and its receiver.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime_core::subprocess::ProcessOutputTap;
    ///
    /// let (_tap, chunks) = ProcessOutputTap::channel(4);
    /// assert!(chunks.is_empty());
    /// ```
    #[must_use]
    pub fn channel(capacity: usize) -> (Self, mpsc::Receiver<ProcessOutputChunk>) {
        let (sender, receiver) = mpsc::channel(capacity);
        (Self(sender), receiver)
    }
    /// The underlying sender, so a test's [`ProcessSpawner`] fake can forward chunks itself.
    #[cfg(any(test, feature = "test-support"))]
    pub fn into_sender(self) -> mpsc::Sender<ProcessOutputChunk> {
        self.0
    }
}

/// Standard-input policy for a child process.
#[derive(Clone, Debug)]
pub enum ProcessStdin {
    /// Connects stdin to the platform null device.
    Null,
    /// Writes these bytes then closes stdin.
    Bytes(Vec<u8>),
}

/// Deadline and per-stream capture limits for one process.
#[derive(Clone, Copy, Debug)]
pub struct ProcessBudget {
    /// Total time through terminal cleanup, from the request for [`ProcessPool::Short`] and from
    /// the free slot for [`ProcessPool::Shell`].
    pub deadline: Duration,
    /// Retained stdout bytes; excess is drained and marked truncated.
    pub max_stdout_bytes: usize,
    /// Retained stderr bytes; excess is drained and marked truncated.
    pub max_stderr_bytes: usize,
    /// Maximum post-exit wait for inherited stdout/stderr writers. Shorter than `deadline`, it also
    /// keeps a child that exited in time from counting as timed out because of them.
    pub post_exit_drain: Duration,
}

impl ProcessBudget {
    /// Creates a budget whose pipe-drain grace is bounded by the remaining deadline.
    #[must_use]
    pub const fn new(deadline: Duration, max_stdout_bytes: usize, max_stderr_bytes: usize) -> Self {
        Self {
            deadline,
            max_stdout_bytes,
            max_stderr_bytes,
            post_exit_drain: deadline,
        }
    }

    /// Narrows the post-exit pipe-drain grace for callers such as Git and GitHub.
    #[must_use]
    pub const fn with_post_exit_drain(mut self, grace: Duration) -> Self {
        self.post_exit_drain = grace;
        self
    }
}

/// Preserved wire error returned by the final consent and cwd check.
pub type LaunchCheckError = RemoteError;

/// A synchronous freshness check run inside the spawn closure immediately before the OS effect.
pub trait LaunchCheck: Send + Sync {
    /// Refuses a process that has definitely not started, preserving its wire error unchanged.
    fn check(&self) -> Result<(), LaunchCheckError>;
}

/// Named always-allow launch check for host probes with no user consent boundary.
#[derive(Debug, Default)]
pub struct AlwaysAllow;

impl LaunchCheck for AlwaysAllow {
    fn check(&self) -> Result<(), LaunchCheckError> {
        Ok(())
    }
}

/// Why no process was started.
#[derive(Debug)]
pub enum ProcessStartError {
    /// Caller cancellation won before `Command::spawn` executed.
    CancelledBeforeStart,
    /// The budget expired before `Command::spawn` executed.
    TimedOutBeforeStart,
    /// The late launch check refused the still-unstarted request.
    LaunchDenied(LaunchCheckError),
    /// The operating system rejected the launch before any child existed.
    SpawnFailed(io::Error),
    /// The supervisor worker stopped before reporting a start result.
    SupervisorUnavailable,
    /// The request's pool is full: its queue has no room, or a shell command queued too long.
    LimitExceeded,
}

/// Starts owned processes. Handler tests can implement this port with named fakes.
pub trait ProcessSpawner: Send + Sync {
    /// Applies cancellation and deadline while waiting admission and running the final check. Once
    /// this returns a control, the caller explicitly requests post-launch cancellation or close.
    fn start(
        &self,
        request: ProcessRequest,
        check: Arc<dyn LaunchCheck>,
        cancel: CancellationToken,
    ) -> ProcessFuture<'_, Result<ProcessControl, ProcessStartError>>;
}

/// Production [`ProcessSpawner`] implementation.
///
/// On Unix it launches a small guardian process that owns the target and a private process
/// group. A parent-death lease makes the guardian kill that group if this runtime dies abruptly;
/// terminal publication also clears ordinary descendants that outlive their direct parent. This
/// contains ordinary descendants, not a program that deliberately escapes by creating another
/// session or process group.
#[derive(Clone, Copy, Debug, Default)]
pub struct DefaultProcessSpawner;

impl ProcessSpawner for DefaultProcessSpawner {
    fn start(
        &self,
        request: ProcessRequest,
        check: Arc<dyn LaunchCheck>,
        cancel: CancellationToken,
    ) -> ProcessFuture<'_, Result<ProcessControl, ProcessStartError>> {
        let slots = process_slots(request.pool);
        let admission = match Arc::clone(&slots.admission).try_acquire_owned() {
            Ok(admission) => admission,
            Err(_) => return Box::pin(async { Err(ProcessStartError::LimitExceeded) }),
        };
        Box::pin(async move {
            let (result_tx, result_rx) = oneshot::channel();
            tokio::spawn(supervise_start(
                request,
                check,
                cancel,
                Instant::now(),
                result_tx,
                admission,
            ));
            result_rx
                .await
                .unwrap_or(Err(ProcessStartError::SupervisorUnavailable))
        })
    }
}

/// Observed exit state for the direct child.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessExit {
    /// Whether the process status was successful.
    pub success: bool,
    /// Exit code, or `None` when Unix reports a signal.
    pub code: Option<i32>,
    /// Natural Unix signal, when one ended the direct child.
    pub signal: Option<ProcessSignal>,
}

/// A Unix signal represented portably for handler result mapping.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessSignal {
    /// Numeric signal value.
    pub number: i32,
    /// Stable POSIX signal name, or `UNKNOWN` for an unmapped value.
    pub name: &'static str,
}

/// Supervisor reason for the terminal record.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessTerminalCause {
    /// The child exited without a supervisor stop request.
    Exited,
    /// The configured deadline expired.
    TimedOut,
    /// A caller explicitly cancelled after launch.
    Cancelled,
    /// A caller requested graceful interruption.
    Interrupted,
    /// A caller requested forced process-tree termination.
    Forced,
}

/// Bounded stream capture. `incomplete` means collection stopped before EOF, unlike truncation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessCapture {
    /// Retained bytes.
    pub bytes: Vec<u8>,
    /// More bytes were read beyond the configured cap.
    pub truncated: bool,
    /// The reader was stopped or failed before EOF.
    pub incomplete: bool,
}

/// Authoritative terminal record published after one worker cleans up the child it owns.
#[derive(Clone, Debug)]
pub struct ProcessTerminal {
    /// Why the supervisor settled this result.
    pub cause: ProcessTerminalCause,
    /// Direct-child exit status when waiting succeeded.
    pub exit: Option<ProcessExit>,
    /// Time to final cleanup, measured from where [`ProcessBudget::deadline`] starts.
    pub elapsed: Duration,
    /// Captured stdout.
    pub stdout: ProcessCapture,
    /// Captured stderr.
    pub stderr: ProcessCapture,
    /// The child exited by itself and left processes running that were then ended with it.
    /// Processes that detached into their own session on Unix are neither ended nor counted.
    pub ended_leftovers: bool,
}

/// Result of a requested stop action.
#[derive(Clone, Debug)]
pub enum ProcessStop {
    /// The worker observed the terminal record after cleanup.
    Observed(ProcessTerminal),
    /// The platform has no graceful-interrupt implementation.
    Unsupported,
    /// Signalling the still-running process failed before a terminal record existed.
    DispatchFailed(Arc<io::Error>),
}

/// A handle to one process worker. Cloning or dropping it cannot take ownership from the worker.
#[derive(Clone)]
pub struct ProcessControl {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for ProcessControl {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProcessControl")
            .finish_non_exhaustive()
    }
}

impl ProcessControl {
    /// Builds an already-settled control for a deterministic [`ProcessSpawner`] test fake.
    ///
    /// The returned handle owns no OS process. Its stop methods therefore return the supplied
    /// terminal record immediately, which lets handler tests describe a non-zero exit, an
    /// incomplete capture, or a timeout without spawning a platform child.
    ///
    /// # Example
    ///
    /// ```
    /// use std::time::Duration;
    ///
    /// use mangostudio_runtime_core::subprocess::{
    ///     ProcessCapture, ProcessControl, ProcessTerminal, ProcessTerminalCause,
    /// };
    ///
    /// # #[tokio::main(flavor = "current_thread")]
    /// # async fn main() {
    /// let terminal = ProcessTerminal {
    ///     cause: ProcessTerminalCause::TimedOut,
    ///     exit: None,
    ///     elapsed: Duration::from_secs(1),
    ///     stdout: ProcessCapture { bytes: vec![], truncated: false, incomplete: true },
    ///     stderr: ProcessCapture { bytes: vec![], truncated: false, incomplete: true },
    ///     ended_leftovers: false,
    /// };
    /// let control = ProcessControl::completed(terminal);
    /// assert_eq!(control.wait().await.cause, ProcessTerminalCause::TimedOut);
    /// # }
    /// ```
    #[must_use]
    pub fn completed(terminal: ProcessTerminal) -> Self {
        let (commands, _receiver) = mpsc::channel(MAX_PROCESS_CONTROL_COMMANDS);
        let (terminal_tx, _) = watch::channel(Some(terminal));
        Self {
            shared: Arc::new(Shared {
                commands,
                terminal: terminal_tx,
            }),
        }
    }

    /// Builds a still-running control and the settler that later publishes its terminal record.
    ///
    /// Test-only: lets a named [`ProcessSpawner`] fake hold a step "running" across a barrier.
    #[cfg(any(test, feature = "test-support"))]
    pub fn pending() -> (Self, PendingSettler) {
        let (commands, _receiver) = mpsc::channel(MAX_PROCESS_CONTROL_COMMANDS);
        let (terminal, _) = watch::channel(None);
        let shared = Arc::new(Shared { commands, terminal });
        (
            Self {
                shared: Arc::clone(&shared),
            },
            PendingSettler(shared),
        )
    }

    /// Waits for terminal cleanup. Dropping this future does not affect the owned child.
    pub fn wait(&self) -> ProcessFuture<'_, ProcessTerminal> {
        let mut terminal = self.shared.terminal.subscribe();
        Box::pin(async move { wait_for_terminal(&mut terminal).await })
    }

    /// Requests SIGTERM-style graceful interruption and resolves only with an observed terminal result.
    pub fn interrupt(&self) -> ProcessFuture<'_, ProcessStop> {
        self.request_stop(StopRequest::Interrupt)
    }

    /// Records post-launch request cancellation and stops the owned tree: SIGTERM, then SIGKILL
    /// two seconds later (Windows ends the tree at once).
    pub fn cancel(&self) -> ProcessFuture<'_, ProcessStop> {
        self.request_stop(StopRequest::Cancel)
    }

    /// Closes by killing the owned tree at once. Concurrent callers wait on this one worker.
    pub fn close(&self) -> ProcessFuture<'_, ProcessStop> {
        self.request_stop(StopRequest::Force)
    }

    fn request_stop(&self, request: StopRequest) -> ProcessFuture<'_, ProcessStop> {
        let shared = Arc::clone(&self.shared);
        Box::pin(async move {
            let mut terminal = shared.terminal.subscribe();
            if let Some(terminal) = terminal.borrow().clone() {
                return ProcessStop::Observed(terminal);
            }
            let (reply, mut result) = oneshot::channel();
            let command = ControlCommand { request, reply };
            tokio::select! {
                biased;
                changed = terminal.changed() => {
                    let _ = changed;
                    return ProcessStop::Observed(wait_for_terminal(&mut terminal).await);
                }
                sent = shared.commands.send(command) => {
                    if sent.is_err() {
                        return ProcessStop::Observed(wait_for_terminal(&mut terminal).await);
                    }
                }
            }
            tokio::select! {
                biased;
                changed = terminal.changed() => {
                    let _ = changed;
                    ProcessStop::Observed(wait_for_terminal(&mut terminal).await)
                }
                response = &mut result => match response {
                    Ok(Ok(())) => ProcessStop::Observed(wait_for_terminal(&mut terminal).await),
                    Ok(Err(error)) if error.kind() == io::ErrorKind::Unsupported => ProcessStop::Unsupported,
                    Ok(Err(error)) => ProcessStop::DispatchFailed(Arc::new(error)),
                    Err(_) => ProcessStop::Observed(wait_for_terminal(&mut terminal).await),
                },
            }
        })
    }
}

/// Publishes the terminal record of a [`ProcessControl::pending`] test control.
#[cfg(any(test, feature = "test-support"))]
pub struct PendingSettler(Arc<Shared>);

#[cfg(any(test, feature = "test-support"))]
impl PendingSettler {
    /// Settles every current and future waiter with `terminal`.
    pub fn settle(&self, terminal: ProcessTerminal) {
        self.0.terminal.send_replace(Some(terminal));
    }
}

struct Shared {
    commands: mpsc::Sender<ControlCommand>,
    terminal: watch::Sender<Option<ProcessTerminal>>,
}

struct ControlCommand {
    request: StopRequest,
    reply: oneshot::Sender<io::Result<()>>,
}

#[derive(Clone, Copy, Debug)]
enum StopRequest {
    Interrupt,
    Force,
    Cancel,
    Timeout,
}

impl StopRequest {
    /// Whether this request ends with the whole tree killed (and so ends capture)
    /// rather than asking the target to exit.
    ///
    /// # Example
    ///
    /// ```ignore
    /// assert!(StopRequest::Timeout.is_forceful());
    /// assert!(!StopRequest::Interrupt.is_forceful());
    /// ```
    fn is_forceful(self) -> bool {
        !matches!(self, Self::Interrupt)
    }
}

/// The process-wide permits of one [`ProcessPool`].
struct ProcessSlots {
    /// Held from the request to its terminal record; refuses a burst the queue cannot hold.
    admission: Arc<Semaphore>,
    /// Held while a child may exist.
    running: Arc<Semaphore>,
}

impl ProcessSlots {
    fn new(admitted: usize, running: usize) -> Self {
        Self {
            admission: Arc::new(Semaphore::new(admitted)),
            running: Arc::new(Semaphore::new(running)),
        }
    }
}

fn process_slots(pool: ProcessPool) -> &'static ProcessSlots {
    static SHORT: OnceLock<ProcessSlots> = OnceLock::new();
    static SHELL: OnceLock<ProcessSlots> = OnceLock::new();
    match pool {
        ProcessPool::Short => SHORT.get_or_init(|| {
            ProcessSlots::new(
                MAX_SUPERVISED_PROCESS_REQUESTS,
                MAX_CONCURRENT_CHILD_PROCESSES,
            )
        }),
        ProcessPool::Shell => SHELL.get_or_init(|| {
            ProcessSlots::new(MAX_SUPERVISED_SHELL_REQUESTS, MAX_CONCURRENT_SHELL_COMMANDS)
        }),
    }
}

async fn supervise_start(
    mut request: ProcessRequest,
    check: Arc<dyn LaunchCheck>,
    cancel: CancellationToken,
    mut started: Instant,
    result_tx: oneshot::Sender<Result<ProcessControl, ProcessStartError>>,
    admission: tokio::sync::OwnedSemaphorePermit,
) {
    let Some(mut deadline) = started.checked_add(request.budget.deadline) else {
        let error = io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "process deadline {:?} exceeds the representable Instant range",
                request.budget.deadline
            ),
        );
        let _ = result_tx.send(Err(ProcessStartError::SpawnFailed(error)));
        return;
    };
    let (queue_deadline, queue_expired) = match request.pool {
        ProcessPool::Short => (deadline, ProcessStartError::TimedOutBeforeStart),
        ProcessPool::Shell => (started + SHELL_QUEUE_WAIT, ProcessStartError::LimitExceeded),
    };
    let permit = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            let _ = result_tx.send(Err(ProcessStartError::CancelledBeforeStart));
            return;
        }
        () = tokio::time::sleep_until(tokio::time::Instant::from_std(queue_deadline)) => {
            let _ = result_tx.send(Err(queue_expired));
            return;
        }
        permit = Arc::clone(&process_slots(request.pool).running).acquire_owned() => permit.expect("the process pool is never closed"),
    };
    if request.pool == ProcessPool::Shell {
        let queued = started.elapsed();
        started += queued;
        deadline = deadline.checked_add(queued).unwrap_or(deadline);
    }

    let budget = request.budget;
    let output_tap = request.output_tap.take();
    // Every spawner reads only which stdin variant was asked for; the payload itself is written
    // by `supervise_child` once the child runs, so it moves there instead of into the launch.
    let stdin = match &mut request.stdin {
        ProcessStdin::Null => None,
        ProcessStdin::Bytes(bytes) => Some(std::mem::take(bytes)),
    };
    // The launch blocks a thread, and neither its check of the working directory nor the creation
    // of the process has a limit of its own: a lost network drive or a virus scanner can hold
    // them. The caller stops waiting at the deadline. The launch keeps its slots until it returns,
    // and a child it still produces is ended before its target was released.
    let (launched_tx, mut launched_rx) = oneshot::channel();
    let launch = launch_child(request, check, cancel.clone(), deadline);
    tokio::spawn(async move {
        let launched = launch.await;
        if let Err((Ok(mut late_child), _permit, _admission)) =
            launched_tx.send((launched, permit, admission))
        {
            cleanup_failed_start(&mut late_child).await;
        }
    });
    let launched = tokio::select! {
        biased;
        launched = &mut launched_rx => match launched {
            Ok((child, permit, admission)) => child.map(|child| (child, permit, admission)),
            Err(_) => Err(ProcessStartError::SupervisorUnavailable),
        },
        () = cancel.cancelled() => Err(ProcessStartError::CancelledBeforeStart),
        () = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => Err(ProcessStartError::TimedOutBeforeStart),
    };
    let (mut child, permit, admission) = match launched {
        Ok(launched) => launched,
        Err(error) => {
            let _ = result_tx.send(Err(error));
            // The launch may have delivered its child in the moment the wait ended.
            launched_rx.close();
            if let Ok((Ok(mut late_child), _permit, _admission)) = launched_rx.try_recv() {
                cleanup_failed_start(&mut late_child).await;
            }
            return;
        }
    };
    let pre_launch_error = tokio::select! {
        biased;
        () = cancel.cancelled() => Some(ProcessStartError::CancelledBeforeStart),
        () = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => Some(ProcessStartError::TimedOutBeforeStart),
        ready = child.wait_ready() => ready.err().map(ProcessStartError::SpawnFailed),
    };
    if let Some(error) = pre_launch_error {
        cleanup_failed_start(&mut child).await;
        let _ = result_tx.send(Err(error));
        return;
    }
    if let Err(error) = check_before_effect(&cancel, deadline) {
        cleanup_failed_start(&mut child).await;
        let _ = result_tx.send(Err(error));
        return;
    }
    if let Err(error) = child.release_start() {
        cleanup_failed_start(&mut child).await;
        let _ = result_tx.send(Err(ProcessStartError::SpawnFailed(error)));
        return;
    }
    // Once the release byte is written, the target may execute at any instant. Cancellation is
    // deliberately no longer observed here: it cannot truthfully retract an accepted effect.
    // A deadline instead becomes an owned terminal timeout below, even if it races with the
    // `execve` acknowledgement.
    let released_at_deadline = tokio::select! {
        biased;
        () = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => true,
        result = child.wait_exec() => {
            if let Err(error) = result {
                cleanup_failed_start(&mut child).await;
                let _ = result_tx.send(Err(ProcessStartError::SpawnFailed(error)));
                return;
            }
            false
        }
    };
    let (command_tx, command_rx) = mpsc::channel(MAX_PROCESS_CONTROL_COMMANDS);
    let (terminal_tx, _) = watch::channel(None);
    let shared = Arc::new(Shared {
        commands: command_tx,
        terminal: terminal_tx,
    });
    let control = ProcessControl {
        shared: Arc::clone(&shared),
    };
    let _ = result_tx.send(Ok(control));
    let initial_stop = if released_at_deadline || Instant::now() >= deadline {
        Some(StopRequest::Timeout)
    } else {
        None
    };
    own_terminal(
        Arc::clone(&shared),
        supervise_child(
            child,
            budget,
            stdin,
            output_tap,
            deadline,
            started,
            command_rx,
            shared,
            initial_stop,
            permit,
            admission,
        ),
    )
    .await;
}

/// Runs one process worker as the owner of `shared`'s terminal record.
///
/// Every [`ProcessControl`] clone holds the same `Arc<Shared>`, so the watch sender outlives a
/// worker that unwinds, and a waiter would otherwise stay pending forever. The guard publishes the
/// vanished-worker record [`wait_for_terminal`] already uses when the worker ends without one.
///
/// # Example
///
/// ```ignore
/// own_terminal(Arc::clone(&shared), supervise_child(/* ... */)).await;
/// ```
async fn own_terminal(shared: Arc<Shared>, worker: impl Future<Output = ()>) {
    let _settle = SettleOnUnwind(shared);
    worker.await;
}

/// Publishes a forced, incomplete terminal record if its worker never published one.
struct SettleOnUnwind(Arc<Shared>);

impl Drop for SettleOnUnwind {
    fn drop(&mut self) {
        self.0.terminal.send_if_modified(|terminal| {
            if terminal.is_some() {
                return false;
            }
            *terminal = Some(vanished_worker_terminal());
            true
        });
    }
}

/// The record reported for a worker that ended without publishing its own.
fn vanished_worker_terminal() -> ProcessTerminal {
    ProcessTerminal {
        cause: ProcessTerminalCause::Forced,
        exit: None,
        elapsed: Duration::ZERO,
        stdout: ProcessCapture::incomplete(),
        stderr: ProcessCapture::incomplete(),
        ended_leftovers: false,
    }
}

/// Reclaims a child that never became a public [`ProcessControl`].
///
/// The Unix guardian deliberately remains alive after it has reported the target status, until
/// its parent acknowledges group cleanup. Every failed-start path therefore performs that final
/// handshake as well as waiting, so an `execve` error cannot strand a guardian behind a closed
/// start-result channel.
async fn cleanup_failed_start(child: &mut PlatformChild) {
    // A Unix target is held behind a private start gate until the public control is returned.
    // Closing that gate first lets a target which has already created its own process group exit
    // even when readiness has not reached the supervisor yet. The Windows equivalent keeps its
    // suspended primary thread stopped and relies on Job termination below.
    child.abort_start();
    let _ = child.force();
    // Both waits are bounded for the reason [`CLEANUP_TIMEOUT`] documents: this path runs while
    // the admission and child permits are still held, so a cleanup owner that never concludes
    // would retire a slot from the process-wide pool rather than merely delaying one caller.
    let _ = tokio::time::timeout(CLEANUP_TIMEOUT, child.wait_target()).await;
    let _ = child.finalize();
    let _ = tokio::time::timeout(CLEANUP_TIMEOUT, child.wait_guardian()).await;
}

async fn launch_child(
    request: ProcessRequest,
    check: Arc<dyn LaunchCheck>,
    cancel: CancellationToken,
    deadline: Instant,
) -> Result<PlatformChild, ProcessStartError> {
    run_blocking(move || {
        check_before_effect(&cancel, deadline)?;
        check.check().map_err(ProcessStartError::LaunchDenied)?;
        check_before_effect(&cancel, deadline)?;

        platform::spawn(&request).map_err(ProcessStartError::SpawnFailed)
    })
    .await
}

fn check_before_effect(
    cancel: &CancellationToken,
    deadline: Instant,
) -> Result<(), ProcessStartError> {
    if cancel.is_cancelled() {
        return Err(ProcessStartError::CancelledBeforeStart);
    }
    if Instant::now() >= deadline {
        return Err(ProcessStartError::TimedOutBeforeStart);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn supervise_child(
    mut child: PlatformChild,
    budget: ProcessBudget,
    stdin: Option<Vec<u8>>,
    output_tap: Option<ProcessOutputTap>,
    deadline: Instant,
    started: Instant,
    mut commands: mpsc::Receiver<ControlCommand>,
    shared: Arc<Shared>,
    initial_stop: Option<StopRequest>,
    _permit: tokio::sync::OwnedSemaphorePermit,
    _admission: tokio::sync::OwnedSemaphorePermit,
) {
    let stdout = child.take_stdout().expect("stdout is piped");
    let stderr = child.take_stderr().expect("stderr is piped");
    let stdout_stop = CancellationToken::new();
    let stderr_stop = CancellationToken::new();
    let mut stdout_reader = tokio::spawn(read_capped_tapped(
        stdout,
        budget.max_stdout_bytes,
        stdout_stop.clone(),
        output_tap.clone().map(|tap| (tap, ProcessStream::Stdout)),
    ));
    let mut stderr_reader = tokio::spawn(read_capped_tapped(
        stderr,
        budget.max_stderr_bytes,
        stderr_stop.clone(),
        output_tap.map(|tap| (tap, ProcessStream::Stderr)),
    ));
    let stdin_writer = stdin.and_then(|bytes| {
        child.take_stdin().map(|mut stdin| {
            tokio::spawn(async move {
                let result = stdin.write_all(&bytes).await;
                let _ = stdin.shutdown().await;
                result
            })
        })
    });

    let mut stops = StopState::default();
    let mut stopped_capture = StoppedCapture::default();
    // When a tree that was asked to stop is killed; `None` before the request and after the kill.
    let mut kill_at = None;
    if let Some(request) = initial_stop {
        let capture_was_open = capture_was_open(&stdout_reader, &stderr_reader);
        let dispatched = dispatch_stop(&mut child, request, &mut kill_at).is_ok();
        // Only a dispatched stop latches: `force_requested` is what disables the deadline arm
        // below, so latching it on a *failed* dispatch would retire this worker's only remaining
        // bound and leave the target running with nothing left to stop it.
        stops.record_initial(request, dispatched);
        if dispatched && request.is_forceful() {
            stopped_capture.record(capture_was_open);
        }
    }
    let status = loop {
        tokio::select! {
            status = child.wait_target() => break status.ok(),
            () = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)), if stops.deadline_armed() => {
                let capture_was_open = capture_was_open(&stdout_reader, &stderr_reader);
                let dispatch = dispatch_stop(&mut child, StopRequest::Timeout, &mut kill_at);
                stops.record(StopRequest::Timeout);
                stopped_capture.record(capture_was_open);
                if let Err(error) = dispatch {
                    // The tree could not be signalled at all (Windows `TerminateJobObject`
                    // refusing the Job is the reachable case; a Unix group kill tolerates
                    // `ESRCH` and cannot fail for this process's own descendants). Waiting on
                    // `wait_target` past this point would block the caller forever on a target
                    // nothing here can stop, so publish the timeout instead — the same give-up
                    // the pre-supervisor `REAP_TIMEOUT` performed, reported rather than silent.
                    report_unstoppable(&error);
                    break None;
                }
            }
            () = tokio::time::sleep_until(tokio::time::Instant::from_std(kill_at.unwrap_or(deadline))), if kill_at.is_some() => {
                kill_at = None;
                if let Err(error) = child.force() {
                    report_unstoppable(&error);
                    break None;
                }
            }
            Some(command) = commands.recv() => {
                // `request_stop` never sends `Timeout`, so "forceful" here means Force or Cancel.
                if !stops.admits(command.request) {
                    let _ = command.reply.send(Ok(()));
                    continue;
                }
                let capture_was_open = capture_was_open(&stdout_reader, &stderr_reader);
                match dispatch_stop(&mut child, command.request, &mut kill_at) {
                    Ok(()) => {
                        stops.record(command.request);
                        if command.request.is_forceful() {
                            stopped_capture.record(capture_was_open);
                        }
                        let _ = command.reply.send(Ok(()));
                    }
                    Err(error) => {
                        let _ = command.reply.send(Err(error));
                    }
                }
            }
        }
    };
    if let Some(writer) = stdin_writer {
        writer.abort();
    }
    // The leader can end on SIGTERM before its children do: `git pull` dies while the `git merge`
    // under it still removes its lock. They hold the pipes, so EOF or the end of the grace says
    // when the rest may be killed.
    let (drain_deadline, post_exit_drain) =
        kill_at.map_or((deadline, budget.post_exit_drain), |at| (at, STOP_GRACE));
    let (mut stdout, mut stderr, drain_reached_deadline) = collect_output(
        &mut stdout_reader,
        &mut stderr_reader,
        drain_deadline,
        post_exit_drain,
        &stdout_stop,
        &stderr_stop,
    )
    .await;
    let mut cause = stops.cause;
    // With a drain of its own, a caller asked for the direct child's outcome: that one ended in
    // time, however late, and whatever still held its pipes shows as incomplete output.
    let drain_is_the_deadline = budget.post_exit_drain >= budget.deadline;
    if drain_reached_deadline && drain_is_the_deadline && cause == ProcessTerminalCause::Exited {
        cause = ProcessTerminalCause::TimedOut;
    }
    stopped_capture.apply(&mut stdout, &mut stderr);
    // The guardian mirrors its direct target's status, but an ordinary descendant can outlive
    // that target without holding a captured pipe. A bounded drain concludes first; force any
    // remaining target-group members at the deadline, then always acknowledge final cleanup so
    // the guardian can reap itself after it has reported the target status.
    // A child that ended in time skips the force: finalizing ends its leftovers as well, and only
    // finds them to report while they still run.
    if drain_reached_deadline && cause != ProcessTerminalCause::Exited {
        let _ = child.force();
    }
    // A child this supervisor stopped (a cancel, a force, an interrupt, or the deadline, which
    // includes a drain held open past it) also loses its `setsid` escapees; one that exited on
    // its own keeps the helpers it detached.
    let _ = child.finalize_with(cause != ProcessTerminalCause::Exited);
    // Bounded for the reason [`CLEANUP_TIMEOUT`] documents: the empty-tree proof belongs to a
    // separate process (Unix) or a kernel-object poll (Windows), neither of which is guaranteed
    // to conclude. Past the bound this worker publishes its terminal record anyway rather than
    // holding the caller — and its child permit — open for the rest of the process lifetime.
    if tokio::time::timeout(CLEANUP_TIMEOUT, child.wait_guardian())
        .await
        .is_err()
    {
        eprintln!(
            "mangostudio-runtime: a bounded child's process tree did not report empty within \
             {CLEANUP_TIMEOUT:?}; publishing its terminal record and leaving the remaining \
             cleanup to the parent-death lease"
        );
    }
    // `send_replace`, not `send`: the latter drops the value when no caller happens to be
    // inside `wait` at this instant, and a later `wait` would then never see this record.
    shared.terminal.send_replace(Some(ProcessTerminal {
        cause,
        exit: status.map(process_exit),
        elapsed: started.elapsed(),
        stdout,
        stderr,
        ended_leftovers: cause == ProcessTerminalCause::Exited && child.ended_leftovers(),
    }));
}

/// Which stop reached the child first, and which later stops are still worth dispatching.
///
/// The first forceful stop is sticky: a cancel followed by the deadline stays `Cancelled`, and a
/// deadline followed by a cancel stays `TimedOut`, because the forced tree kill already happened.
#[derive(Debug)]
struct StopState {
    cause: ProcessTerminalCause,
    graceful_requested: bool,
    force_requested: bool,
}

impl Default for StopState {
    fn default() -> Self {
        Self {
            cause: ProcessTerminalCause::Exited,
            graceful_requested: false,
            force_requested: false,
        }
    }
}

impl StopState {
    /// Whether the deadline can still force the tree; a dispatched forceful stop retires it.
    fn deadline_armed(&self) -> bool {
        !self.force_requested
    }

    /// Whether `request` would change anything that an earlier dispatched stop did not.
    fn admits(&self, request: StopRequest) -> bool {
        if request.is_forceful() {
            return !self.force_requested;
        }
        !(self.graceful_requested || self.force_requested)
    }

    /// Records a dispatched stop, including the deadline's own `Timeout`.
    fn record(&mut self, request: StopRequest) {
        self.cause = cause_for(request);
        self.graceful_requested |= !request.is_forceful();
        self.force_requested |= request.is_forceful();
    }

    /// Records a stop requested before the worker started: its cause holds even when the
    /// dispatch failed, but only a dispatched stop latches.
    fn record_initial(&mut self, request: StopRequest, dispatched: bool) {
        self.cause = cause_for(request);
        self.graceful_requested = dispatched && !request.is_forceful();
        self.force_requested = dispatched && request.is_forceful();
    }
}

fn cause_for(request: StopRequest) -> ProcessTerminalCause {
    match request {
        StopRequest::Interrupt => ProcessTerminalCause::Interrupted,
        StopRequest::Force => ProcessTerminalCause::Forced,
        StopRequest::Cancel => ProcessTerminalCause::Cancelled,
        StopRequest::Timeout => ProcessTerminalCause::TimedOut,
    }
}

fn capture_was_open(
    stdout_reader: &tokio::task::JoinHandle<ProcessCapture>,
    stderr_reader: &tokio::task::JoinHandle<ProcessCapture>,
) -> (bool, bool) {
    (!stdout_reader.is_finished(), !stderr_reader.is_finished())
}

#[derive(Default)]
struct StoppedCapture {
    stdout: bool,
    stderr: bool,
}

impl StoppedCapture {
    fn record(&mut self, open: (bool, bool)) {
        self.stdout |= open.0;
        self.stderr |= open.1;
    }

    fn apply(&self, stdout: &mut ProcessCapture, stderr: &mut ProcessCapture) {
        stdout.incomplete |= self.stdout;
        stderr.incomplete |= self.stderr;
    }
}

async fn collect_output(
    stdout_reader: &mut tokio::task::JoinHandle<ProcessCapture>,
    stderr_reader: &mut tokio::task::JoinHandle<ProcessCapture>,
    deadline: Instant,
    post_exit_drain: Duration,
    stdout_stop: &CancellationToken,
    stderr_stop: &CancellationToken,
) -> (ProcessCapture, ProcessCapture, bool) {
    let remaining = deadline.saturating_duration_since(Instant::now());
    let reaches_deadline = post_exit_drain >= remaining;
    let grace = remaining.min(post_exit_drain);
    let timeout = tokio::time::sleep(grace);
    tokio::pin!(timeout);
    let mut stdout = None;
    let mut stderr = None;

    while stdout.is_none() || stderr.is_none() {
        // `biased`, so a reader that has *already* finished is harvested before an expired
        // grace rather than racing it. Once the grace timer has actually fired, an unbiased
        // `select!` chooses uniformly among the ready branches, so a capture that reached EOF
        // in the same wake as the timer is discarded half the time — published empty and
        // marked incomplete, and (via `drain_reached_deadline`) reported as a timeout, even
        // though its bytes were already in hand.
        tokio::select! {
            biased;
            result = &mut *stdout_reader, if stdout.is_none() => stdout = Some(result),
            result = &mut *stderr_reader, if stderr.is_none() => stderr = Some(result),
            () = &mut timeout => break,
        }
    }

    let timed_out = stdout.is_none() || stderr.is_none();
    let stdout = match stdout {
        Some(result) => capture_result(result),
        None => stop_reader(stdout_reader, stdout_stop).await,
    };
    let stderr = match stderr {
        Some(result) => capture_result(result),
        None => stop_reader(stderr_reader, stderr_stop).await,
    };
    (stdout, stderr, timed_out && reaches_deadline)
}

fn capture_result(result: Result<ProcessCapture, tokio::task::JoinError>) -> ProcessCapture {
    result.unwrap_or_else(|_| ProcessCapture::incomplete())
}

async fn stop_reader(
    reader: &mut tokio::task::JoinHandle<ProcessCapture>,
    stop: &CancellationToken,
) -> ProcessCapture {
    stop.cancel();
    capture_result((&mut *reader).await)
}

impl ProcessCapture {
    fn incomplete() -> Self {
        Self {
            bytes: Vec::new(),
            truncated: false,
            incomplete: true,
        }
    }
}

/// Reads one child pipe to EOF, keeping at most `max_bytes` and draining the rest.
///
/// The kept buffer grows with the output a child actually produced instead of being allocated
/// at the cap: `shell.run` asks for 8 MiB per stream, which a cap-sized allocation would hold
/// for the whole call on every invocation — both streams, every running shell — however
/// little the child printed.
#[cfg(test)]
async fn read_capped<R>(reader: R, max_bytes: usize, stop: CancellationToken) -> ProcessCapture
where
    R: AsyncRead + Unpin,
{
    read_capped_tapped(reader, max_bytes, stop, None).await
}

/// [`read_capped`], additionally forwarding every chunk read to `tap` before the next read.
async fn read_capped_tapped<R>(
    mut reader: R,
    max_bytes: usize,
    stop: CancellationToken,
    mut tap: Option<(ProcessOutputTap, ProcessStream)>,
) -> ProcessCapture
where
    R: AsyncRead + Unpin,
{
    let mut bytes = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];
    loop {
        // Past the cap the pipe still has to be drained, so the whole chunk is read and thrown
        // away. Reading into a zero-length window instead would report `Ok(0)` and be taken for
        // EOF, leaving the child's remaining output unread.
        let capturing = bytes.len() < max_bytes;
        let window = if capturing {
            (max_bytes - bytes.len()).min(chunk.len())
        } else {
            chunk.len()
        };
        let read = {
            let buffer = &mut chunk[..window];
            tokio::select! {
                () = stop.cancelled() => {
                    return ProcessCapture { bytes, truncated, incomplete: true };
                },
                result = reader.read(buffer) => result,
            }
        };
        match read {
            Ok(0) => {
                return ProcessCapture {
                    bytes,
                    truncated,
                    incomplete: false,
                };
            }
            Ok(read) => {
                if capturing {
                    bytes.extend_from_slice(&chunk[..read]);
                } else {
                    truncated = true;
                }
                if let Some((sender, stream)) = &tap {
                    let forwarded = ProcessOutputChunk {
                        stream: *stream,
                        bytes: chunk[..read].to_vec(),
                    };
                    tokio::select! {
                        () = stop.cancelled() => {
                            return ProcessCapture { bytes, truncated, incomplete: true };
                        },
                        sent = sender.0.send(forwarded) => {
                            if sent.is_err() {
                                tap = None;
                            }
                        }
                    }
                }
            }
            Err(_) => {
                return ProcessCapture {
                    bytes,
                    truncated,
                    incomplete: true,
                };
            }
        }
    }
}

/// Waits for the worker's published terminal record.
///
/// Every caller reaches this through a `&self` borrow of a [`ProcessControl`], which owns the
/// `Arc<Shared>` holding the sender, so the channel cannot close while anyone is waiting and the
/// error arm below is unreachable through the public API. It is still handled rather than
/// discarded: `changed` reports a closed channel immediately and forever, so ignoring its result
/// would turn any future refactor that detaches a receiver from its control into a hot spin
/// instead of a visible failure. A worker that vanished without publishing is reported the same
/// way a capture task that died is — forced, with both captures marked incomplete.
async fn wait_for_terminal(
    receiver: &mut watch::Receiver<Option<ProcessTerminal>>,
) -> ProcessTerminal {
    loop {
        if let Some(terminal) = receiver.borrow().clone() {
            return terminal;
        }
        if receiver.changed().await.is_err() {
            return vanished_worker_terminal();
        }
    }
}

/// Sends `request` to the tree. A cancel or a timeout asks first where the platform can, and sets
/// `kill_at` for the caller to finish with a kill.
fn dispatch_stop(
    child: &mut PlatformChild,
    request: StopRequest,
    kill_at: &mut Option<Instant>,
) -> io::Result<()> {
    match request {
        StopRequest::Interrupt => child.interrupt(),
        StopRequest::Force => child.force(),
        StopRequest::Cancel | StopRequest::Timeout => {
            if child.interrupt().is_err() {
                return child.force();
            }
            *kill_at = Some(Instant::now() + STOP_GRACE);
            Ok(())
        }
    }
}

fn report_unstoppable(error: &io::Error) {
    eprintln!(
        "mangostudio-runtime: could not force a bounded child's process tree to stop at its \
         deadline: {error}"
    );
}

fn process_exit(status: ExitStatus) -> ProcessExit {
    ProcessExit {
        success: status.success(),
        code: status.code(),
        signal: ProcessSignal::from_status(&status),
    }
}

impl ProcessSignal {
    /// The signal that ended the process, or `None` when it exited on its own.
    /// Always `None` on Windows.
    #[must_use]
    pub fn from_status(status: &ExitStatus) -> Option<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            status.signal().map(|number| Self {
                number,
                name: signal_name(number),
            })
        }
        #[cfg(not(unix))]
        {
            let _ = status;
            None
        }
    }
}

#[cfg(unix)]
fn signal_name(number: i32) -> &'static str {
    match number {
        1 => "SIGHUP",
        2 => "SIGINT",
        3 => "SIGQUIT",
        6 => "SIGABRT",
        9 => "SIGKILL",
        11 => "SIGSEGV",
        13 => "SIGPIPE",
        15 => "SIGTERM",
        _ => "UNKNOWN",
    }
}

/// Launch defaults every spawn site inherits from [`ProcessRequest::new`]. Platform-neutral, so
/// the Windows console rule is checked on every CI host, not only on Windows.
#[cfg(test)]
mod request_defaults {
    use super::ProcessRequest;

    #[test]
    fn a_new_request_hides_its_console_window() {
        let request = ProcessRequest::new("git", ["--version"]);
        assert!(
            request.hide_window,
            "expected ProcessRequest::new hide_window: true | received: false (a git, gh, shell, \
             MCP, install, or probe child would open a console window on Windows)"
        );
    }
}

/// Which stop request wins, and which later ones are still dispatched.
#[cfg(test)]
mod stop_requests {
    use super::{ProcessTerminalCause, StopRequest, StopState};

    #[test]
    fn a_cancel_before_the_deadline_stays_cancelled() {
        let mut stops = StopState::default();
        stops.record(StopRequest::Cancel);
        assert!(
            !stops.deadline_armed(),
            "expected a dispatched cancel to retire the deadline arm | received: still armed"
        );
        assert_eq!(
            stops.cause,
            ProcessTerminalCause::Cancelled,
            "expected cause Cancelled after cancel then deadline | received {:?}",
            stops.cause
        );
    }

    #[test]
    fn a_cancel_after_the_deadline_stays_timed_out() {
        let mut stops = StopState::default();
        stops.record(StopRequest::Timeout);
        for later in [
            StopRequest::Cancel,
            StopRequest::Force,
            StopRequest::Interrupt,
        ] {
            assert!(
                !stops.admits(later),
                "expected {later:?} after the deadline to be absorbed | received: admitted"
            );
        }
        assert_eq!(
            stops.cause,
            ProcessTerminalCause::TimedOut,
            "expected cause TimedOut after deadline then cancel | received {:?}",
            stops.cause
        );
    }

    #[test]
    fn an_interrupt_still_admits_a_later_forceful_stop() {
        let mut stops = StopState::default();
        stops.record(StopRequest::Interrupt);
        assert!(
            stops.deadline_armed() && stops.admits(StopRequest::Cancel),
            "expected an interrupt to leave the deadline and a cancel live | received {stops:?}"
        );
        assert!(
            !stops.admits(StopRequest::Interrupt),
            "expected a second interrupt to be absorbed | received: admitted"
        );
    }

    #[test]
    fn an_undispatched_initial_stop_keeps_its_cause_without_latching() {
        let mut stops = StopState::default();
        stops.record_initial(StopRequest::Cancel, false);
        assert_eq!(stops.cause, ProcessTerminalCause::Cancelled);
        assert!(
            stops.deadline_armed(),
            "expected a failed initial cancel to keep the deadline armed | received: retired"
        );
    }

    #[test]
    fn only_an_interrupt_is_not_forceful() {
        assert!(!StopRequest::Interrupt.is_forceful());
        assert!(StopRequest::Force.is_forceful());
        assert!(StopRequest::Cancel.is_forceful());
        assert!(StopRequest::Timeout.is_forceful());
    }
}

/// A worker that unwinds must still settle every [`ProcessControl::wait`] caller.
#[cfg(test)]
mod worker_unwind {
    use std::sync::Arc;
    use std::time::Duration;

    use tokio::sync::{mpsc, watch};

    use super::{
        MAX_PROCESS_CONTROL_COMMANDS, ProcessControl, ProcessTerminalCause, Shared, own_terminal,
    };

    #[tokio::test]
    async fn a_pending_test_control_stays_running_until_its_settler_publishes() {
        let (control, settler) = ProcessControl::pending();
        let waiter = tokio::spawn({
            let control = control.clone();
            async move { control.wait().await }
        });
        tokio::task::yield_now().await;
        assert!(
            !waiter.is_finished(),
            "expected a pending control to keep its waiter running | received a settled waiter"
        );

        settler.settle(super::vanished_worker_terminal());

        let terminal = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("expected the settler to release the waiter | received: still pending")
            .unwrap();
        assert_eq!(terminal.cause, ProcessTerminalCause::Forced);
    }

    #[tokio::test]
    async fn a_panicking_worker_cannot_leave_a_waiter_pending() {
        let (commands, _receiver) = mpsc::channel(MAX_PROCESS_CONTROL_COMMANDS);
        let (terminal, _) = watch::channel(None);
        let shared = Arc::new(Shared { commands, terminal });
        let control = ProcessControl {
            shared: Arc::clone(&shared),
        };
        let worker = tokio::spawn(own_terminal(shared, async {
            panic!("worker panicked before publishing its terminal record")
        }));
        assert!(
            worker.await.is_err_and(|error| error.is_panic()),
            "expected the named worker to panic | received a worker that settled normally"
        );

        let terminal = tokio::time::timeout(Duration::from_secs(2), control.wait()).await;

        let terminal = terminal.unwrap_or_else(|_| {
            panic!(
                "expected wait to settle after the worker panicked | received: still pending \
                 after 2s"
            )
        });
        assert_eq!(
            (terminal.cause, terminal.exit.is_none()),
            (ProcessTerminalCause::Forced, true),
            "expected the vanished-worker record (Forced, no exit) | received {terminal:?}"
        );
        assert!(
            terminal.stdout.incomplete && terminal.stderr.incomplete,
            "expected both captures marked incomplete | received {terminal:?}"
        );
    }
}

/// Cap edges for [`read_capped`], which the launched-child tests only reach indirectly.
/// Unlike the supervisor tests below, these need no process and run on every platform.
#[cfg(test)]
mod capped_reads {
    use std::time::Duration;

    use tokio::io::AsyncWriteExt;
    use tokio_util::sync::CancellationToken;

    use super::{
        ProcessOutputChunk, ProcessOutputTap, ProcessStream, read_capped, read_capped_tapped,
    };

    #[tokio::test]
    async fn a_tap_receives_every_byte_including_those_past_the_cap() {
        let source = vec![b'y'; 20_000];
        let (tap, mut chunks) = ProcessOutputTap::channel(64);

        let capture = read_capped_tapped(
            source.as_slice(),
            4,
            CancellationToken::new(),
            Some((tap, ProcessStream::Stderr)),
        )
        .await;

        let mut forwarded = Vec::new();
        while let Ok(ProcessOutputChunk { stream, bytes }) = chunks.try_recv() {
            assert_eq!(
                stream,
                ProcessStream::Stderr,
                "expected every chunk labelled stderr | received {stream:?}"
            );
            forwarded.extend(bytes);
        }
        assert_eq!(
            (forwarded.len(), capture.bytes.len(), capture.truncated),
            (20_000, 4, true),
            "expected all 20000 bytes forwarded while the capture kept 4 and reported truncation \
             | received {} forwarded, {} kept, truncated={}",
            forwarded.len(),
            capture.bytes.len(),
            capture.truncated
        );
    }

    #[tokio::test]
    async fn a_dropped_tap_receiver_keeps_draining_to_eof() {
        let source = vec![b'z'; 50_000];
        let (tap, chunks) = ProcessOutputTap::channel(1);
        drop(chunks);

        let capture = read_capped_tapped(
            source.as_slice(),
            100,
            CancellationToken::new(),
            Some((tap, ProcessStream::Stdout)),
        )
        .await;

        assert_eq!(
            (capture.bytes.len(), capture.truncated, capture.incomplete),
            (100, true, false),
            "expected the reader to keep draining to EOF after the receiver left | received \
             kept={} truncated={} incomplete={}",
            capture.bytes.len(),
            capture.truncated,
            capture.incomplete
        );
    }

    #[tokio::test]
    async fn a_stop_ends_a_reader_blocked_on_a_full_tap() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let (tap, mut chunks) = ProcessOutputTap::channel(1);
        let stop = CancellationToken::new();
        let task = tokio::spawn(read_capped_tapped(
            reader,
            1_024,
            stop.clone(),
            Some((tap, ProcessStream::Stdout)),
        ));
        // Capacity one: "first" fills the tap, so the reader blocks sending "second".
        writer.write_all(b"first").await.unwrap();
        writer.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        writer.write_all(b"second").await.unwrap();
        writer.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        stop.cancel();
        let capture = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .unwrap_or_else(|_| {
                panic!("expected a stop to end the reader blocked on its full tap | received: still blocked after 2s")
            })
            .unwrap();

        assert!(
            capture.incomplete && capture.bytes == b"firstsecond",
            "expected an incomplete capture that kept every read byte | received {capture:?}"
        );
        assert_eq!(
            chunks.try_recv().map(|chunk| chunk.bytes).ok(),
            Some(b"first".to_vec()),
            "expected only the chunk that fit the tap to be forwarded"
        );
    }

    #[tokio::test]
    async fn output_matching_the_cap_exactly_is_kept_whole_and_not_truncated() {
        let capture = read_capped(&b"12345678"[..], 8, CancellationToken::new()).await;

        assert_eq!(
            (
                capture.bytes.as_slice(),
                capture.truncated,
                capture.incomplete
            ),
            (&b"12345678"[..], false, false),
            "expected the whole output kept and no truncation at the cap | received a capture \
             the cap reshaped"
        );
    }

    #[tokio::test]
    async fn output_past_the_cap_keeps_the_prefix_and_drains_the_rest() {
        let source = vec![b'x'; 20_000];

        let capture = read_capped(source.as_slice(), 10_000, CancellationToken::new()).await;

        assert_eq!(
            (capture.bytes.len(), capture.truncated, capture.incomplete),
            (10_000, true, false),
            "expected the cap-sized prefix kept, truncation reported and the pipe drained to \
             EOF | received a capture that stopped early"
        );
    }

    #[tokio::test]
    async fn a_zero_cap_keeps_nothing_and_still_reaches_eof() {
        let capture = read_capped(&b"discarded"[..], 0, CancellationToken::new()).await;

        assert_eq!(
            (
                capture.bytes.as_slice(),
                capture.truncated,
                capture.incomplete
            ),
            (&b""[..], true, false),
            "expected nothing kept, truncation reported and EOF reached | received a capture \
             that mistook the zero cap for end of output"
        );
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, OnceLock};
    use std::time::Duration;

    use mango_protocol::RemoteError;
    use tokio_util::sync::CancellationToken;

    use super::{
        AlwaysAllow, DefaultProcessSpawner, LaunchCheck, ProcessBudget, ProcessCapture,
        ProcessControl, ProcessPool, ProcessRequest, ProcessSpawner, ProcessStartError,
        ProcessStdin, ProcessTerminal, ProcessTerminalCause, STOP_GRACE, process_slots,
        wait_for_terminal, watch,
    };
    use crate::subprocess::MAX_CONCURRENT_SHELL_COMMANDS;
    use crate::test_support::scratch_dir;

    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;

        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn request(program: PathBuf) -> ProcessRequest {
        ProcessRequest::new(program, std::iter::empty::<String>()).with_budget(
            ProcessBudget::new(Duration::from_secs(10), 1_024, 1_024)
                // Long enough for a busy machine to reach the end of a healthy child's pipes.
                .with_post_exit_drain(Duration::from_millis(500)),
        )
    }

    fn ignored_term_script(dir: &Path, ready: &Path) -> PathBuf {
        script(
            dir,
            "ignore-term.sh",
            &format!(
                "exec /bin/bash -c 'trap \"\" TERM; printf ready > \"$1\"; while :; do sleep 20; done' bash {}",
                ready.display()
            ),
        )
    }

    async fn process_test_guard() -> tokio::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await
    }

    #[tokio::test]
    async fn exact_argv_cwd_environment_and_bytes_stdin_reach_the_child() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-request");
        let sh = script(
            &dir,
            "show.sh",
            "printf '%s|%s|%s|' \"$1\" \"$PWD\" \"$EXACT_VALUE\"; cat",
        );
        let mut request = request(sh);
        request.args = vec!["one value".into()];
        request.cwd = Some(dir.path().to_path_buf());
        request.env = Some(BTreeMap::from([("EXACT_VALUE".into(), "kept".into())]));
        request.stdin = ProcessStdin::Bytes(b" input".to_vec());

        let terminal = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::Exited);
        // macOS exposes `/var` as a symlink to `/private/var` after the child enters its cwd.
        // Compare the kernel's resolved directory while retaining the requested path for launch.
        let expected_cwd =
            std::fs::canonicalize(dir.path()).unwrap_or_else(|_| dir.path().to_path_buf());
        assert_eq!(
            terminal.stdout.bytes,
            format!("one value|{}|kept| input", expected_cwd.display()).into_bytes()
        );
        assert!(!terminal.stdout.truncated);
        assert!(!terminal.stdout.incomplete);
    }

    /// A worker that publishes while no caller is inside `wait` must still leave the record.
    #[tokio::test]
    async fn a_terminal_published_with_no_waiter_subscribed_is_kept_for_a_later_wait() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-late-wait");
        let done = dir.join("done");
        let sh = script(
            &dir,
            "exit.sh",
            &format!("printf x > {}; exit 7", done.display()),
        );

        let control = DefaultProcessSpawner
            .start(request(sh), Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts");
        wait_for_file(&done).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let terminal = tokio::time::timeout(Duration::from_secs(5), control.wait())
            .await
            .expect("expected a later wait to settle | received: still pending after 5s");

        assert_eq!(
            (
                terminal.cause,
                terminal.exit.as_ref().and_then(|exit| exit.code)
            ),
            (ProcessTerminalCause::Exited, Some(7)),
            "expected the worker's own record (Exited, code 7) | received {terminal:?}"
        );
    }

    #[tokio::test]
    async fn a_tapped_child_streams_both_pipes_while_the_capture_stays_bounded() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-tap");
        let sh = script(
            &dir,
            "both.sh",
            "printf 'out-line\\n'; printf 'err-line\\n' >&2",
        );
        let (tap, mut chunks) = super::ProcessOutputTap::channel(16);
        let request = request(sh)
            .with_budget(ProcessBudget::new(Duration::from_secs(10), 0, 0))
            .with_output_tap(tap);

        let terminal = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        while let Ok(chunk) = chunks.try_recv() {
            match chunk.stream {
                super::ProcessStream::Stdout => stdout.extend(chunk.bytes),
                super::ProcessStream::Stderr => stderr.extend(chunk.bytes),
            }
        }
        assert_eq!(
            (stdout.as_slice(), stderr.as_slice(), terminal.cause),
            (
                &b"out-line\n"[..],
                &b"err-line\n"[..],
                ProcessTerminalCause::Exited
            ),
            "expected each pipe streamed through the tap and a normal exit | received stdout={:?} \
             stderr={:?} cause={:?}",
            String::from_utf8_lossy(&stdout),
            String::from_utf8_lossy(&stderr),
            terminal.cause
        );
        assert!(
            terminal.stdout.bytes.is_empty() && terminal.stderr.bytes.is_empty(),
            "expected a zero capture cap to retain nothing | received {terminal:?}"
        );
    }

    #[tokio::test]
    async fn launch_cancellation_before_admission_never_calls_the_named_check() {
        let cancel = CancellationToken::new();
        cancel.cancel();

        let error = DefaultProcessSpawner
            .start(
                ProcessRequest::new("/bin/true", std::iter::empty::<String>()),
                Arc::new(PanicIfCalled),
                cancel,
            )
            .await
            .expect_err("cancelled admission cannot reach a launch effect");

        assert!(matches!(error, ProcessStartError::CancelledBeforeStart));
    }

    /// An unrepresentable deadline fails before admission or the final launch check can create
    /// a child, rather than panicking inside the detached supervisor task.
    #[tokio::test]
    async fn unrepresentable_deadline_is_rejected_before_any_launch_effect() {
        let request = ProcessRequest::new("/bin/true", std::iter::empty::<String>())
            .with_budget(ProcessBudget::new(Duration::MAX, 1_024, 1_024));

        let error = DefaultProcessSpawner
            .start(request, Arc::new(PanicIfCalled), CancellationToken::new())
            .await
            .expect_err("an invalid Instant range cannot start a child");

        match error {
            ProcessStartError::SpawnFailed(error) => {
                assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
                assert!(error.to_string().contains("deadline"));
            }
            other => panic!("expected an invalid deadline error, got {other:?}"),
        }
    }

    /// Occupies every running slot of the shell pool until the permit is dropped.
    async fn hold_every_shell_slot() -> tokio::sync::SemaphorePermit<'static> {
        process_slots(ProcessPool::Shell)
            .running
            .acquire_many(MAX_CONCURRENT_SHELL_COMMANDS as u32)
            .await
            .expect("the shell pool is never closed")
    }

    /// The clock is paused, so the minute in the queue passes as soon as nothing else can run.
    #[tokio::test(start_paused = true)]
    async fn a_shell_request_leaves_a_full_queue_after_its_own_bound() {
        let _guard = process_test_guard().await;
        let _slots = hold_every_shell_slot().await;
        let mut shell = request(PathBuf::from("/bin/true"));
        shell.pool = ProcessPool::Shell;

        let error = DefaultProcessSpawner
            .start(shell, Arc::new(PanicIfCalled), CancellationToken::new())
            .await
            .expect_err("no slot is ever free");

        assert!(
            matches!(error, ProcessStartError::LimitExceeded),
            "expected LimitExceeded from a full shell queue | received {error:?}"
        );
    }

    /// The hold outlasts the whole budget, so a deadline that included it could not start.
    #[tokio::test]
    async fn a_shell_budget_starts_when_a_slot_is_free() {
        let _guard = process_test_guard().await;
        let slots = hold_every_shell_slot().await;
        let deadline = Duration::from_secs(3);
        let mut shell = ProcessRequest::new("/bin/sh", ["-c".to_string(), "exit 0".to_string()])
            .with_budget(ProcessBudget::new(deadline, 1_024, 1_024));
        shell.pool = ProcessPool::Shell;
        let start = tokio::spawn(DefaultProcessSpawner.start(
            shell,
            Arc::new(AlwaysAllow),
            CancellationToken::new(),
        ));

        tokio::time::sleep(deadline + Duration::from_millis(100)).await;
        drop(slots);
        let terminal = start
            .await
            .unwrap()
            .expect("expected the queued command to start | received a start error")
            .wait()
            .await;

        assert_eq!(
            terminal.cause,
            ProcessTerminalCause::Exited,
            "expected the command to run to its end | received {terminal:?}"
        );
    }

    /// A launch check on a lost network drive: it returns only when the test lets it. It cancels
    /// `cancel` once it hangs.
    struct StuckCheck {
        release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
        cancel: Option<CancellationToken>,
    }

    impl LaunchCheck for StuckCheck {
        fn check(&self) -> Result<(), super::LaunchCheckError> {
            if let Some(cancel) = &self.cancel {
                cancel.cancel();
            }
            let _ = self.release.lock().unwrap().recv();
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_launch_that_hangs_ends_at_the_deadline_or_a_cancel() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-stuck-launch");
        for cancelled in [false, true] {
            let ran = dir.path().join(format!("ran-{cancelled}"));
            let deadline = Duration::from_secs(if cancelled { 60 } else { 1 });
            let request = ProcessRequest::new(
                "/bin/sh",
                ["-c".to_string(), format!("> {}", ran.display())],
            )
            .with_budget(ProcessBudget::new(deadline, 1_024, 1_024));
            let (release, stuck) = std::sync::mpsc::channel();
            let cancel = CancellationToken::new();
            let check = StuckCheck {
                release: std::sync::Mutex::new(stuck),
                cancel: cancelled.then(|| cancel.clone()),
            };
            let start = DefaultProcessSpawner.start(request, Arc::new(check), cancel);
            let started = tokio::time::timeout(Duration::from_secs(10), start).await;
            drop(release);
            let error = started
                .expect("expected an answer while the launch hangs | received: none within 10 s")
                .expect_err("expected a start error | received a running command");
            assert!(
                matches!(
                    (cancelled, &error),
                    (false, ProcessStartError::TimedOutBeforeStart)
                        | (true, ProcessStartError::CancelledBeforeStart)
                ),
                "expected a timeout, or a cancel when cancelled={cancelled} | received {error:?}"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(
                !ran.exists(),
                "expected the late command never to run | received {}",
                ran.display()
            );
        }
    }

    #[tokio::test]
    async fn late_launch_denial_preserves_the_remote_error() {
        let error = DefaultProcessSpawner
            .start(
                ProcessRequest::new("/bin/true", std::iter::empty::<String>()),
                Arc::new(DenyLaunch),
                CancellationToken::new(),
            )
            .await
            .expect_err("the named fake rejects the final check");

        match error {
            ProcessStartError::LaunchDenied(error) => {
                assert_eq!(error.code, "DENIED");
                assert_eq!(error.message, "late launch check denied this executable");
            }
            other => panic!("expected the unmodified launch denial, got {other:?}"),
        }
    }

    /// A failed `execve` is a launch error, not a successfully started program that chose 127.
    #[tokio::test]
    async fn missing_executable_returns_the_original_spawn_error() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-missing-executable");
        let error = DefaultProcessSpawner
            .start(
                ProcessRequest::new(
                    dir.path().join("does-not-exist"),
                    std::iter::empty::<String>(),
                ),
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect_err("a missing executable cannot produce a process control");

        match error {
            ProcessStartError::SpawnFailed(error) => {
                assert_eq!(error.raw_os_error(), Some(libc::ENOENT));
            }
            other => panic!("expected an exec spawn error, got {other:?}"),
        }
    }

    /// A program which successfully calls `exit 127` remains an observed terminal result.
    #[tokio::test]
    async fn an_executable_that_exits_127_is_not_reclassified_as_a_spawn_error() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-exit-127");
        let terminal = DefaultProcessSpawner
            .start(
                request(script(&dir, "exit-127.sh", "exit 127")),
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("execve succeeded")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::Exited);
        assert_eq!(terminal.exit.and_then(|exit| exit.code), Some(127));
    }

    #[tokio::test]
    async fn concurrent_close_waits_for_the_same_forced_tree_cleanup() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-close");
        let child_pid = dir.join("child-pid");
        let sh = script(
            &dir,
            "slow.sh",
            &format!("sleep 20 & echo $! > {}\nsleep 20", child_pid.display()),
        );
        let control = DefaultProcessSpawner
            .start(request(sh), Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts");
        wait_for_file(&child_pid).await;

        let (first, second) = tokio::join!(control.close(), control.close());
        assert_eq!(observed(first).cause, ProcessTerminalCause::Forced);
        assert_eq!(observed(second).cause, ProcessTerminalCause::Forced);
        assert_process_is_gone(&child_pid).await;
    }

    /// Force signals only the target group, leaving the guardian alive to report SIGKILL before
    /// it performs its final descendant cleanup.
    #[tokio::test]
    async fn close_reports_the_target_sigkill() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-force-signal");
        let control = DefaultProcessSpawner
            .start(
                request(script(&dir, "slow.sh", "sleep 20")),
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("script starts");

        let terminal = observed(control.close().await);
        assert_eq!(terminal.cause, ProcessTerminalCause::Forced);
        assert_eq!(
            terminal
                .exit
                .as_ref()
                .and_then(|exit| exit.signal.as_ref().map(|signal| signal.number)),
            Some(libc::SIGKILL)
        );
    }

    /// A graceful request does not consume forced ownership: an ignored TERM can be escalated by
    /// a later close and still returns the status that the target actually observed.
    #[tokio::test]
    async fn ignored_interrupt_can_be_escalated_to_a_forced_terminal() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-interrupt-force");
        let ready = dir.join("ready");
        let control = DefaultProcessSpawner
            .start(
                request(ignored_term_script(&dir, &ready)),
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("script starts");
        wait_for_file(&ready).await;

        let interrupter = control.clone();
        let interrupted = tokio::spawn(async move { interrupter.interrupt().await });
        tokio::time::sleep(Duration::from_millis(50)).await;

        let terminal = observed(control.close().await);
        assert_eq!(terminal.cause, ProcessTerminalCause::Forced);
        assert_eq!(
            terminal
                .exit
                .as_ref()
                .and_then(|exit| exit.signal.as_ref().map(|signal| signal.number)),
            Some(libc::SIGKILL)
        );
        let interrupted = observed(interrupted.await.expect("interrupt task joins"));
        assert_eq!(interrupted.cause, terminal.cause);
        assert_eq!(interrupted.exit, terminal.exit);
    }

    /// Holds `lock` until SIGTERM and removes it, as git does with `index.lock`.
    fn lock_holder(lock: &Path, cleanup: &str) -> String {
        format!(
            "trap '{cleanup} rm -f \"{0}\"; exit 1' TERM\n: > '{0}'\nwhile :; do sleep 0.05; done",
            lock.display()
        )
    }

    #[tokio::test]
    async fn a_cancelled_or_timed_out_child_can_remove_its_lock() {
        let _guard = process_test_guard().await;
        for expected in [
            ProcessTerminalCause::Cancelled,
            ProcessTerminalCause::TimedOut,
        ] {
            let dir = scratch_dir("process-stop-lock");
            let lock = dir.join("index.lock");
            let mut request = request(script(&dir, "holder.sh", &lock_holder(&lock, "")));
            request.budget.deadline = match expected {
                ProcessTerminalCause::TimedOut => Duration::from_secs(3),
                _ => Duration::from_secs(60),
            };
            let control = DefaultProcessSpawner
                .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
                .await
                .expect("the holder starts");
            wait_for_file(&lock).await;

            let terminal = match expected {
                ProcessTerminalCause::Cancelled => observed(control.cancel().await),
                _ => control.wait().await,
            };

            assert_eq!(terminal.cause, expected);
            assert!(
                !lock.exists(),
                "expected the {expected:?} child to remove its lock on SIGTERM | received: \
                 {terminal:?} with the lock still there"
            );
        }
    }

    /// The leader has no trap and dies at once; its child needs a moment to clean up.
    #[tokio::test]
    async fn a_child_of_the_stopped_leader_can_still_remove_its_lock() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-stop-child-lock");
        let lock = dir.join("index.lock");
        let holder = script(&dir, "holder.sh", &lock_holder(&lock, "sleep 0.2;"));
        let leader = script(
            &dir,
            "leader.sh",
            &format!("'{}'\nexit 0", holder.display()),
        );
        let mut request = request(leader);
        request.budget.deadline = Duration::from_secs(60);
        let control = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("the leader starts");
        wait_for_file(&lock).await;

        let terminal = observed(control.cancel().await);

        assert_eq!(terminal.cause, ProcessTerminalCause::Cancelled);
        assert!(
            !lock.exists(),
            "expected the leader's child to remove its lock before the kill | received: \
             {terminal:?} with the lock still there"
        );
    }

    #[tokio::test]
    async fn a_cancelled_child_that_ignores_term_is_killed_after_the_grace() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-stop-ignores-term");
        let ready = dir.join("ready");
        let mut request = request(ignored_term_script(&dir, &ready));
        request.budget.deadline = Duration::from_secs(60);
        let control = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("the script starts");
        wait_for_file(&ready).await;

        let asked = std::time::Instant::now();
        let terminal = observed(control.cancel().await);

        assert_eq!(terminal.cause, ProcessTerminalCause::Cancelled);
        let signal = terminal
            .exit
            .and_then(|exit| exit.signal)
            .map(|signal| signal.number);
        assert_eq!(
            signal,
            Some(libc::SIGKILL),
            "expected SIGKILL to end a child that ignores SIGTERM | received {signal:?}"
        );
        let took = asked.elapsed();
        assert!(
            took >= STOP_GRACE,
            "expected the kill to wait {STOP_GRACE:?} | received {took:?}"
        );
    }

    /// An ignored TERM still reaches the request deadline, which escalates the target group to
    /// SIGKILL and records the deadline rather than leaving the worker indefinitely graceful.
    #[tokio::test]
    async fn ignored_interrupt_escalates_at_the_deadline() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-interrupt-timeout");
        let ready = dir.join("ready");
        let mut process_request = request(ignored_term_script(&dir, &ready));
        process_request.budget.deadline = Duration::from_secs(2);
        let control = DefaultProcessSpawner
            .start(
                process_request,
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("script starts");
        wait_for_file(&ready).await;

        let interrupter = control.clone();
        let interrupted = tokio::spawn(async move { interrupter.interrupt().await });
        let terminal = control.wait().await;

        assert_eq!(terminal.cause, ProcessTerminalCause::TimedOut);
        assert_eq!(
            terminal
                .exit
                .as_ref()
                .and_then(|exit| exit.signal.as_ref().map(|signal| signal.number)),
            Some(libc::SIGKILL)
        );
        let interrupted = observed(interrupted.await.expect("interrupt task joins"));
        assert_eq!(interrupted.cause, terminal.cause);
        assert_eq!(interrupted.exit, terminal.exit);
    }

    #[tokio::test]
    async fn a_dropped_control_keeps_its_worker_until_deadline_cleanup() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-drop-control");
        let pid_file = dir.join("pid");
        let sh = script(
            &dir,
            "slow.sh",
            &format!("echo $$ > {}\nsleep 20", pid_file.display()),
        );
        let mut request = request(sh);
        request.budget.deadline = Duration::from_secs(2);
        let control = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts");
        wait_for_file(&pid_file).await;
        drop(control);

        assert_process_is_gone(&pid_file).await;
    }

    /// `start` returned only after the guardian had forked a target in its private group. This
    /// proves a deadline that expires after that launch kills and reaps the actual target rather
    /// than merely reporting a pre-admission timeout.
    #[tokio::test]
    async fn a_launched_child_past_its_deadline_is_killed_and_reaped() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-launched-timeout");
        let pid_file = dir.join("pid");
        let sh = script(
            &dir,
            "slow.sh",
            &format!("echo $$ > {}\nsleep 20", pid_file.display()),
        );
        let mut request = request(sh);
        // Admission is part of the public deadline. Leave enough room for unrelated unit tests
        // sharing the global four-child pool, then prove this particular target was launched
        // before asserting its later deadline cleanup.
        request.budget.deadline = Duration::from_secs(5);
        let control = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("the target launches before its five-second deadline");
        wait_for_file(&pid_file).await;

        let terminal = control.wait().await;
        assert_eq!(terminal.cause, ProcessTerminalCause::TimedOut);
        assert_process_is_gone(&pid_file).await;
    }

    /// If a descendant holds only stderr, post-exit draining must retain completed stdout and
    /// the stderr prefix already captured before bounded collection stops.
    #[tokio::test]
    async fn post_exit_drain_retains_stdout_and_partial_stderr_without_repolling_stdout() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-drain-stderr");
        let sh = script(
            &dir,
            "leader-exits.sh",
            "printf stdout-prefix
printf stderr-prefix >&2
exec 1>&-
sleep 20 >&2 &
exit 0",
        );
        let terminal = DefaultProcessSpawner
            .start(request(sh), Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::Exited);
        assert_eq!(terminal.stdout.bytes, b"stdout-prefix".to_vec());
        assert!(!terminal.stdout.incomplete);
        assert_eq!(terminal.stderr.bytes, b"stderr-prefix".to_vec());
        assert!(terminal.stderr.incomplete);
        // Far below the 20 s the descendant would hold the pipe.
        assert!(
            terminal.elapsed < Duration::from_secs(10),
            "expected the drain bound to end the wait | received: {:?}",
            terminal.elapsed
        );
    }

    /// The inverse descriptor arrangement must preserve stderr while the stdout reader stops
    /// cooperatively, proving either completion order reaches a bounded terminal record.
    #[tokio::test]
    async fn post_exit_drain_retains_stderr_and_partial_stdout_without_repolling_stderr() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-drain-stdout");
        let sh = script(
            &dir,
            "leader-exits.sh",
            "printf stdout-prefix
printf stderr-prefix >&2
exec 2>&-
sleep 20 &
exit 0",
        );
        let terminal = DefaultProcessSpawner
            .start(request(sh), Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::Exited);
        assert_eq!(terminal.stdout.bytes, b"stdout-prefix".to_vec());
        assert!(terminal.stdout.incomplete);
        assert_eq!(terminal.stderr.bytes, b"stderr-prefix".to_vec());
        assert!(!terminal.stderr.incomplete);
        // Far below the 20 s the descendant would hold the pipe.
        assert!(
            terminal.elapsed < Duration::from_secs(10),
            "expected the drain bound to end the wait | received: {:?}",
            terminal.elapsed
        );
    }

    /// A caller that only sees exit code 0 would believe a background process still runs.
    #[tokio::test]
    async fn a_clean_exit_says_whether_it_ended_processes_left_running() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-leftovers");
        let mut scripts = vec![
            ("a server", "nohup sleep 30 >/dev/null 2>&1 &\nexit 0", true),
            ("one that holds the pipe", "sleep 30 &\nexit 0", true),
            ("nothing", "exit 0", false),
            ("one that had ended", "true &\nsleep 0.3\nexit 0", false),
        ];
        if cfg!(target_os = "linux") {
            // It keeps running, so nothing may claim that it was ended. The script waits because the
            // process is still in the group until `setsid` has run.
            scripts.push((
                "its own session",
                "setsid sleep 2 >/dev/null 2>&1 &\nsleep 0.3\nexit 0",
                false,
            ));
        }
        for (index, (left_running, body, expected)) in scripts.into_iter().enumerate() {
            let terminal = DefaultProcessSpawner
                .start(
                    request(script(&dir, &format!("leaves-{index}.sh"), body)),
                    Arc::new(AlwaysAllow),
                    CancellationToken::new(),
                )
                .await
                .expect("script starts")
                .wait()
                .await;
            assert_eq!(
                (terminal.cause, terminal.ended_leftovers),
                (ProcessTerminalCause::Exited, expected),
                "(cause, ended_leftovers) of a script that left {left_running}"
            );
        }
    }

    /// When a direct target exits just before its deadline while a descendant holds a pipe, the
    /// forced group cleanup still sends the guardian's final acknowledgement. Without it the
    /// guardian waits forever with the target leader retained as a zombie.
    #[tokio::test]
    async fn deadline_drain_forces_descendants_and_finalizes_the_guardian() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-deadline-drain-finalize");
        let sh = script(
            &dir,
            "leader-exits-near-deadline.sh",
            "sleep 1
sleep 20 &
exit 0",
        );
        let mut process_request = request(sh);
        // A slow machine gets two seconds to end the leader in time, and the drain still outlasts
        // what is left of the deadline then.
        process_request.budget.deadline = Duration::from_secs(3);
        process_request.budget.post_exit_drain = Duration::from_millis(2_500);

        let started = std::time::Instant::now();
        let terminal = DefaultProcessSpawner
            .start(
                process_request,
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("script starts")
            .wait()
            .await;

        // It ended in time by itself; only its leftover was cut off.
        assert_eq!(terminal.cause, ProcessTerminalCause::Exited);
        assert!(terminal.ended_leftovers);
        assert!(terminal.stdout.incomplete);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    /// A leader that exits on its own while its `setsid` child still holds stdout is published
    /// as `TimedOut` once the drain reaches the deadline, so the supervisor stopped it and the
    /// escapee goes with it, even though no signal ever reached the leader.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_timed_out_drain_reaps_a_setsid_escapee_holding_the_pipe() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-drain-escapee");
        let pid_file = dir.join("escapee.pid");
        let sh = script(
            &dir,
            "escapee-holds-stdout.sh",
            &format!(
                "setsid sleep 60 &\necho $! > '{0}.tmp'\nmv '{0}.tmp' '{0}'\nexit 0",
                pid_file.display()
            ),
        );
        let mut process_request = request(sh);
        process_request.budget.deadline = Duration::from_millis(1_500);
        // Longer than the deadline, so the held drain reaches the deadline rather than its own
        // bound.
        process_request.budget.post_exit_drain = Duration::from_secs(10);

        let terminal = DefaultProcessSpawner
            .start(
                process_request,
                Arc::new(AlwaysAllow),
                CancellationToken::new(),
            )
            .await
            .expect("script starts")
            .wait()
            .await;
        let escapee: u32 = std::fs::read_to_string(&pid_file)
            .expect("the script recorded its escapee")
            .trim()
            .parse()
            .expect("a pid");
        let alive = || {
            std::fs::read_to_string(format!("/proc/{escapee}/stat"))
                .ok()
                .and_then(|stat| {
                    stat.rsplit_once(')')
                        .and_then(|(_, rest)| rest.split_whitespace().next().map(str::to_owned))
                })
                .is_some_and(|state| state != "Z")
        };
        let gone = tokio::time::timeout(Duration::from_secs(5), async {
            while alive() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .is_ok();
        if !gone {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &escapee.to_string()])
                .status();
        }
        assert_eq!(
            terminal.cause,
            ProcessTerminalCause::TimedOut,
            "expected the held drain to time out | received {:?}",
            terminal.cause
        );
        assert!(
            gone,
            "expected the setsid escapee {escapee} holding stdout to be reaped after the \
             timed-out drain | received: still running 5s later"
        );
    }

    /// A forced timeout must retain the observation that each capture stream was still open
    /// when the supervisor killed the group, even when EOF arrives while the group is reaped.
    #[tokio::test]
    async fn forced_timeout_marks_open_captures_incomplete_after_reaping() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-timeout-capture");
        let sh = script(&dir, "slow.sh", "sleep 20");
        let mut request = request(sh);
        // Admission consumes the public deadline, so leave room for parallel unit tests before
        // this test proves a launched target's forced timeout behavior.
        request.budget.deadline = Duration::from_secs(2);
        let terminal = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::TimedOut);
        assert!(terminal.stdout.incomplete);
        assert!(terminal.stderr.incomplete);
    }

    /// Streams which reached EOF before a later timeout remain complete. A sleeping target that
    /// closed both descriptors must not look like its output was interrupted.
    #[tokio::test]
    async fn forced_timeout_keeps_closed_captures_complete() {
        let _guard = process_test_guard().await;
        let dir = scratch_dir("process-timeout-closed-capture");
        let sh = script(
            &dir,
            "slow.sh",
            "exec 1>&- 2>&-
sleep 20",
        );
        let mut request = request(sh);
        // Admission consumes the public deadline, so leave room for parallel unit tests before
        // this test proves a launched target's forced timeout behavior.
        request.budget.deadline = Duration::from_secs(2);
        let terminal = DefaultProcessSpawner
            .start(request, Arc::new(AlwaysAllow), CancellationToken::new())
            .await
            .expect("script starts")
            .wait()
            .await;

        assert_eq!(terminal.cause, ProcessTerminalCause::TimedOut);
        assert!(!terminal.stdout.incomplete);
        assert!(!terminal.stderr.incomplete);
    }

    #[tokio::test]
    async fn completed_control_makes_a_named_handler_fake_deterministic() {
        let expected = ProcessTerminal {
            cause: ProcessTerminalCause::TimedOut,
            exit: None,
            elapsed: Duration::from_millis(50),
            stdout: ProcessCapture {
                bytes: b"partial".to_vec(),
                truncated: false,
                incomplete: true,
            },
            stderr: ProcessCapture {
                bytes: Vec::new(),
                truncated: false,
                incomplete: true,
            },
            ended_leftovers: false,
        };
        let control = ProcessControl::completed(expected.clone());

        assert_eq!(control.wait().await.cause, expected.cause);
        assert_eq!(observed(control.close().await).stdout, expected.stdout);
    }

    /// A worker that drops its sender without publishing must settle the wait rather than spin.
    ///
    /// `watch::Receiver::changed` reports a closed channel immediately and forever, so discarding
    /// its result turns this into a hot loop that pins a core and never returns. The bounded
    /// timeout is the assertion: a spinning or hanging implementation fails here by name instead
    /// of wedging the suite.
    #[tokio::test]
    async fn a_terminal_channel_closed_without_a_record_settles_instead_of_spinning() {
        let (sender, mut receiver) = watch::channel(None);
        drop(sender);

        let terminal =
            tokio::time::timeout(Duration::from_secs(5), wait_for_terminal(&mut receiver))
                .await
                .expect("a closed terminal channel must settle, not spin or hang");

        assert_eq!(terminal.cause, ProcessTerminalCause::Forced);
        assert_eq!(terminal.exit, None);
        assert!(terminal.stdout.incomplete);
        assert!(terminal.stderr.incomplete);
    }

    struct PanicIfCalled;

    impl LaunchCheck for PanicIfCalled {
        fn check(&self) -> Result<(), RemoteError> {
            panic!("a cancelled request called its launch check")
        }
    }

    struct DenyLaunch;

    impl LaunchCheck for DenyLaunch {
        fn check(&self) -> Result<(), RemoteError> {
            Err(RemoteError::new(
                "DENIED",
                "late launch check denied this executable",
            ))
        }
    }

    fn observed(stop: super::ProcessStop) -> super::ProcessTerminal {
        match stop {
            super::ProcessStop::Observed(terminal) => terminal,
            other => panic!("expected an observed terminal result, got {other:?}"),
        }
    }

    async fn wait_for_file(path: &Path) {
        for _ in 0..500 {
            if path.exists() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{} was never written", path.display());
    }

    async fn assert_process_is_gone(pid_file: &Path) {
        let pid: i32 = std::fs::read_to_string(pid_file)
            .expect("the child pid was recorded")
            .trim()
            .parse()
            .expect("the pid is an integer");
        for _ in 0..200 {
            if matches!(
                nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
                Err(nix::errno::Errno::ESRCH)
            ) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("pid {pid} remained live after its worker deadline");
    }
}
