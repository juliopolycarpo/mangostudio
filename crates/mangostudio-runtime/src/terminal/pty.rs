//! Owned interactive pseudo-terminals. The platform child keeps the same Unix guardian or
//! Windows Job lifetime as a supervised noninteractive process.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{Notify, Semaphore, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::blocking::run_blocking;
use crate::subprocess::{
    InputDiscarder, LaunchCheck, LaunchCheckError, ProcessRequest, ProcessSignal, ProcessStdin,
    PtyChild, join_drain,
};

/// A future returned by the object-safe PTY port.
pub type PtyFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Receives each chunk of raw PTY output, borrowed from the reader's buffer.
pub type PtyOutput = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// The number of interactive child trees this runtime will own at once.
pub const MAX_PTY_CHILDREN: usize = 16;
const MAX_PTY_COMMANDS: usize = 16;
const MAX_PTY_WRITES: usize = 16;

/// Exact terminal launch, with an explicit initial screen size.
#[derive(Clone, Debug)]
pub struct PtyRequest {
    /// Executable path or platform command name.
    pub program: PathBuf,
    /// Arguments after the executable, never passed through a shell parser.
    pub args: Vec<OsString>,
    /// `None` inherits the host environment; `Some` replaces it exactly.
    pub env: Option<BTreeMap<OsString, OsString>>,
    /// Working directory for the child.
    pub cwd: Option<PathBuf>,
    /// Initial columns.
    pub cols: u16,
    /// Initial rows.
    pub rows: u16,
    #[cfg(test)]
    ready_gate: Option<Arc<ReadyGate>>,
    #[cfg(test)]
    fail_cleanup: bool,
}

impl PtyRequest {
    /// Creates a request for one executable with inherited environment.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime::terminal::pty::PtyRequest;
    /// let request = PtyRequest::new("sh", ["-i"], 80, 24);
    /// assert_eq!(request.cols, 80);
    /// ```
    #[must_use]
    pub fn new(
        program: impl Into<PathBuf>,
        args: impl IntoIterator<Item = impl Into<OsString>>,
        cols: u16,
        rows: u16,
    ) -> Self {
        Self {
            program: program.into(),
            args: args.into_iter().map(Into::into).collect(),
            env: None,
            cwd: None,
            cols,
            rows,
            #[cfg(test)]
            ready_gate: None,
            #[cfg(test)]
            fail_cleanup: false,
        }
    }
}

#[cfg(test)]
#[derive(Debug)]
struct ReadyGate {
    reached: tokio::sync::Notify,
    resume: tokio::sync::Notify,
    settled: tokio::sync::Notify,
    released: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
struct PendingOutput;

#[cfg(test)]
impl tokio::io::AsyncRead for PendingOutput {
    fn poll_read(
        self: Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        _buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<io::Result<()>> {
        std::task::Poll::Pending
    }
}

/// Direct-child status, or unknown status when process-tree cleanup fails.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PtyExit {
    /// Exit code when the process exited normally.
    pub code: Option<i32>,
    /// POSIX signal when one ended the process.
    pub signal: Option<ProcessSignal>,
}

/// Why a PTY could not start.
#[derive(Debug)]
pub enum PtyError {
    /// Initial size was zero.
    InvalidSize {
        /// Supplied columns.
        cols: u16,
        /// Supplied rows.
        rows: u16,
    },
    /// The final freshness check denied the still-unstarted child.
    LaunchDenied(LaunchCheckError),
    /// The caller abandoned the open before ownership transferred to a handle.
    CancelledBeforeStart,
    /// The bounded PTY process pool is full.
    LimitExceeded,
    /// The OS rejected or could not complete the launch.
    Start(io::Error),
    /// The launch worker ended before it reported a result.
    SupervisorUnavailable,
}

/// A child terminal. Closing waits for process-tree cleanup; dropping the handle leaves the
/// worker as owner until the child exits or the runtime itself dies.
pub trait PtyHandle: Send + Sync {
    /// Direct child's operating-system process ID.
    fn pid(&self) -> u32;
    /// Writes raw input bytes to the terminal master.
    fn write(&self, data: Vec<u8>) -> PtyFuture<'_, io::Result<()>>;
    /// Gives up a write the program is not reading, with everything unread before it, so that the
    /// Ctrl+C written next can arrive. Does nothing without a blocked write or in a program that
    /// reads Ctrl+C as a plain byte.
    fn abandon_blocked_write(&self);
    /// Resizes the terminal and sends the platform's resize notification.
    fn resize(&self, cols: u16, rows: u16) -> PtyFuture<'_, io::Result<()>>;
    /// Kills the child tree and waits for its cleanup. A failed kill can be retried.
    fn close(&self) -> PtyFuture<'_, io::Result<()>>;
    /// Whether the supervisor has settled, including a final cleanup failure.
    ///
    /// After `handle.close().await` returns an error, a settled supervisor cannot retry it.
    fn close_is_settled(&self) -> bool;
}

/// Starts a real PTY; tests can implement this port with a named fake.
pub trait PtySpawner: Send + Sync {
    /// Calls `on_data` for raw output and `on_exit` once after the tree cleanup attempt.
    /// Cancellation before launch resolves after startup cleanup. A released child is
    /// handed back to the caller so it can close the handle.
    fn spawn(
        &self,
        request: PtyRequest,
        check: Arc<dyn LaunchCheck>,
        on_data: PtyOutput,
        on_exit: Arc<dyn Fn(PtyExit) + Send + Sync>,
        cancel: CancellationToken,
    ) -> PtyFuture<'_, Result<Arc<dyn PtyHandle>, PtyError>>;
}

/// Production PTY spawner over the Unix guardian or Windows Job.
#[derive(Clone, Copy, Debug, Default)]
pub struct DefaultPtySpawner;

impl PtySpawner for DefaultPtySpawner {
    fn spawn(
        &self,
        request: PtyRequest,
        check: Arc<dyn LaunchCheck>,
        on_data: PtyOutput,
        on_exit: Arc<dyn Fn(PtyExit) + Send + Sync>,
        cancel: CancellationToken,
    ) -> PtyFuture<'_, Result<Arc<dyn PtyHandle>, PtyError>> {
        if request.cols == 0 || request.rows == 0 {
            return Box::pin(async move {
                Err(PtyError::InvalidSize {
                    cols: request.cols,
                    rows: request.rows,
                })
            });
        }
        let permit = match Arc::clone(pty_pool()).try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => return Box::pin(async { Err(PtyError::LimitExceeded) }),
        };
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            let abandoned = CancellationToken::new();
            let abandon = abandoned.clone().drop_guard();
            let cancel = StartupCancellation {
                requested: cancel,
                abandoned,
            };
            // Counted before the spawn so a host shutting down never sees this terminal as
            // released before its supervisor has even started.
            let owner = crate::release::Release::process().own();
            tokio::spawn(supervise_pty(
                request,
                check,
                on_data,
                on_exit,
                cancel,
                tx,
                (permit, owner),
            ));
            let result = rx.await.unwrap_or(Err(PtyError::SupervisorUnavailable));
            let _ = abandon.disarm();
            result
        })
    }
}

#[derive(Clone)]
struct StartupCancellation {
    requested: CancellationToken,
    abandoned: CancellationToken,
}

impl StartupCancellation {
    fn is_cancelled(&self) -> bool {
        self.requested.is_cancelled() || self.abandoned.is_cancelled()
    }

    async fn cancelled(&self) {
        tokio::select! {
            () = self.requested.cancelled() => {}
            () = self.abandoned.cancelled() => {}
        }
    }
}

fn pty_pool() -> &'static Arc<Semaphore> {
    static POOL: OnceLock<Arc<Semaphore>> = OnceLock::new();
    POOL.get_or_init(|| Arc::new(Semaphore::new(MAX_PTY_CHILDREN)))
}

struct RealPtyHandle {
    pid: u32,
    commands: mpsc::Sender<Command>,
    input: mpsc::Sender<WriteCommand>,
    abandon_write: Arc<Notify>,
    terminal: watch::Receiver<Option<Result<(), Arc<io::Error>>>>,
}

enum Command {
    Resize {
        cols: u16,
        rows: u16,
        reply: oneshot::Sender<io::Result<()>>,
    },
    Close {
        reply: oneshot::Sender<io::Result<()>>,
    },
}

struct WriteCommand {
    data: Vec<u8>,
    reply: oneshot::Sender<io::Result<()>>,
}

impl PtyHandle for RealPtyHandle {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn write(&self, data: Vec<u8>) -> PtyFuture<'_, io::Result<()>> {
        let input = self.input.clone();
        Box::pin(async move {
            let (reply, result) = oneshot::channel();
            input
                .send(WriteCommand { data, reply })
                .await
                .map_err(|_| closed_error())?;
            result.await.map_err(|_| closed_error())?
        })
    }

    fn abandon_blocked_write(&self) {
        // Wakes only a write that waits now: a stored permit would hit the Ctrl+C after it.
        self.abandon_write.notify_waiters();
    }

    fn resize(&self, cols: u16, rows: u16) -> PtyFuture<'_, io::Result<()>> {
        let commands = self.commands.clone();
        Box::pin(async move {
            if cols == 0 || rows == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("terminal size {cols}x{rows} requires nonzero columns and rows"),
                ));
            }
            let (reply, result) = oneshot::channel();
            commands
                .send(Command::Resize { cols, rows, reply })
                .await
                .map_err(|_| closed_error())?;
            result.await.map_err(|_| closed_error())?
        })
    }

    fn close_is_settled(&self) -> bool {
        self.terminal.borrow().is_some() || self.terminal.has_changed().is_err()
    }

    fn close(&self) -> PtyFuture<'_, io::Result<()>> {
        let commands = self.commands.clone();
        let mut terminal = self.terminal.clone();
        Box::pin(async move {
            if terminal.borrow().is_none() {
                let (reply, result) = oneshot::channel();
                if commands.send(Command::Close { reply }).await.is_ok()
                    && let Ok(Err(error)) = result.await
                {
                    return Err(error);
                }
            }
            loop {
                if let Some(result) = terminal.borrow().as_ref() {
                    return result
                        .as_ref()
                        .copied()
                        .map_err(|error| io::Error::new(error.kind(), error.to_string()));
                }
                terminal.changed().await.map_err(|_| closed_error())?;
            }
        })
    }
}

fn closed_error() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "terminal is already closed")
}

/// Ends a child nobody will own: closes its start gate, stops and reaps the whole tree, then
/// drops the handles off the executor.
///
/// Usage: `discard(child).await;`
async fn discard(mut child: PtyChild) {
    child.abort_start();
    let _ = child.force();
    let _ = child.wait_target().await;
    let _ = child.finalize();
    let _ = child.wait_tree().await;
    run_blocking(move || drop(child)).await;
}

async fn supervise_pty(
    request: PtyRequest,
    check: Arc<dyn LaunchCheck>,
    on_data: PtyOutput,
    on_exit: Arc<dyn Fn(PtyExit) + Send + Sync>,
    cancel: StartupCancellation,
    ready: oneshot::Sender<Result<Arc<dyn PtyHandle>, PtyError>>,
    _held: (tokio::sync::OwnedSemaphorePermit, crate::release::Owner),
) {
    let cols = request.cols;
    let rows = request.rows;
    #[cfg(test)]
    let ready_gate = request.ready_gate.clone();
    #[cfg(test)]
    let fail_cleanup = request.fail_cleanup;
    let mut process = ProcessRequest::new(request.program, request.args)
        .with_stdin(ProcessStdin::Bytes(Vec::new()));
    process.cwd = request.cwd;
    process.env = request.env;
    let spawn_cancel = cancel.clone();
    let mut child = match run_blocking(move || {
        if spawn_cancel.is_cancelled() {
            return Err(PtyError::CancelledBeforeStart);
        }
        check.check().map_err(PtyError::LaunchDenied)?;
        if spawn_cancel.is_cancelled() {
            return Err(PtyError::CancelledBeforeStart);
        }
        PtyChild::spawn(&process, cols, rows).map_err(PtyError::Start)
    })
    .await
    {
        Ok(child) => child,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let start_result = async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(PtyError::CancelledBeforeStart),
            result = child.wait_ready() => result.map_err(PtyError::Start)?,
        }
        #[cfg(test)]
        if let Some(gate) = &ready_gate {
            gate.reached.notify_one();
            gate.resume.notified().await;
        }
        if cancel.is_cancelled() {
            return Err(PtyError::CancelledBeforeStart);
        }
        child.release_start().map_err(PtyError::Start)?;
        #[cfg(test)]
        if let Some(gate) = &ready_gate {
            gate.released
                .store(true, std::sync::atomic::Ordering::Release);
        }
        child.wait_exec().await.map_err(PtyError::Start)
    }
    .await;
    if let Err(error) = start_result {
        discard(child).await;
        #[cfg(test)]
        if let Some(gate) = &ready_gate {
            gate.settled.notify_one();
        }
        let _ = ready.send(Err(error));
        return;
    }
    // Once the target is released, the service needs its handle even if
    // opening was cancelled. A dropped receiver still owns no handle.
    if cancel.abandoned.is_cancelled() {
        discard(child).await;
        #[cfg(test)]
        if let Some(gate) = &ready_gate {
            gate.settled.notify_one();
        }
        let _ = ready.send(Err(PtyError::CancelledBeforeStart));
        return;
    }
    let Some(pid) = child.id() else {
        discard(child).await;
        let _ = ready.send(Err(PtyError::Start(io::Error::other(
            "PTY child has no process ID",
        ))));
        return;
    };
    let output = child.take_output().expect("PTY output exists");
    #[cfg(test)]
    let output: Box<dyn tokio::io::AsyncRead + Send + Unpin> = if fail_cleanup {
        Box::new(PendingOutput)
    } else {
        output
    };
    let input = child.take_input().expect("PTY input exists");
    let (commands_tx, mut commands_rx) = mpsc::channel(MAX_PTY_COMMANDS);
    let (input_tx, input_rx) = mpsc::channel(MAX_PTY_WRITES);
    let abandon_write = Arc::new(Notify::new());
    let (terminal_tx, terminal_rx) = watch::channel(None);
    let handle: Arc<dyn PtyHandle> = Arc::new(RealPtyHandle {
        pid,
        commands: commands_tx,
        input: input_tx,
        abandon_write: Arc::clone(&abandon_write),
        terminal: terminal_rx,
    });
    if ready.send(Ok(handle)).is_err() {
        discard(child).await;
        return;
    }
    let reader = tokio::spawn(read_output(output, on_data));
    let writer = tokio::spawn(write_input(
        input,
        input_rx,
        abandon_write,
        child.input_discarder(),
    ));
    let status = loop {
        tokio::select! {
            () = cancel.abandoned.cancelled() => {
                let _ = child.force();
                break child.wait_target().await;
            }
            status = child.wait_target() => break status,
            Some(command) = commands_rx.recv() => match command {
                Command::Resize { cols, rows, reply } => { let _ = reply.send(child.resize(cols, rows).await); }
                Command::Close { reply } => {
                    match child.force() {
                        Ok(()) => {
                            let _ = reply.send(Ok(()));
                            break child.wait_target().await;
                        }
                        Err(error) => {
                            let _ = reply.send(Err(error));
                        }
                    }
                }
            },
        }
    };
    writer.abort();
    let finalization = child.finalize();
    let tree = child.wait_tree().await;
    let cleanup = finalization.and(tree);
    #[cfg(test)]
    let cleanup = if fail_cleanup {
        Err(io::Error::other("injected PTY cleanup failure"))
    } else {
        cleanup
    };
    // Closing ConPTY releases its output writer. The reader cannot reach EOF before this drop.
    run_blocking(move || drop(child)).await;
    if let Err(error) = cleanup {
        reader.abort();
        let _ = reader.await;
        on_exit(PtyExit {
            code: None,
            signal: None,
        });
        let _ = terminal_tx.send(Some(Err(Arc::new(error))));
        return;
    }
    // A daemon the user started with `setsid` is outside the tree and can keep the terminal open
    // for hours, so the end of output cannot be waited for without a bound.
    join_drain(reader).await;
    on_exit(status.map(exit_from_status).unwrap_or(PtyExit {
        code: None,
        signal: None,
    }));
    let _ = terminal_tx.send(Some(Ok(())));
}

async fn read_output(mut output: Box<dyn tokio::io::AsyncRead + Send + Unpin>, on_data: PtyOutput) {
    let mut buffer = [0_u8; 8192];
    loop {
        match output.read(&mut buffer).await {
            Ok(0) => return,
            Ok(size) => on_data(&buffer[..size]),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            // Includes the `EIO` a Unix PTY master reports once its session is gone.
            Err(_) => return,
        }
    }
}

/// What Ctrl+C sends.
pub(super) const INTERRUPT_BYTE: u8 = 0x03;

/// Discards the unread input when the program takes Ctrl+C as an interrupt; answers whether it did.
async fn discard_unread(discard: InputDiscarder) -> bool {
    match run_blocking(move || discard()).await {
        Ok(discarded) => discarded,
        Err(error) => {
            eprintln!("[runtime] unread terminal input was not discarded: {error}");
            false
        }
    }
}

async fn write_input(
    mut input: Box<dyn tokio::io::AsyncWrite + Send + Unpin>,
    mut receiver: mpsc::Receiver<WriteCommand>,
    abandon: Arc<Notify>,
    discard: Option<InputDiscarder>,
) {
    while let Some(command) = receiver.recv().await {
        // Input the program has not read can fill the terminal's queue without blocking a write:
        // the kernel buffers some more behind it, and a Ctrl+C there never becomes a signal. The
        // kernel throws the unread input away itself once it does see the Ctrl+C.
        if command.data == [INTERRUPT_BYTE]
            && let Some(discard) = discard.clone()
        {
            discard_unread(discard).await;
        }
        let write = input.write_all(&command.data);
        tokio::pin!(write);
        let result = loop {
            tokio::select! {
                biased;
                result = &mut write => break result,
                () = abandon.notified() => {
                    let Some(discard) = discard.clone() else { continue };
                    // The write is not polled meanwhile, so none of its bytes follow the flush.
                    if discard_unread(discard).await {
                        // The user gave these bytes up, so losing them is not a failed write.
                        break Ok(());
                    }
                }
            }
        };
        let _ = command.reply.send(result);
    }
}

fn exit_from_status(status: std::process::ExitStatus) -> PtyExit {
    PtyExit {
        code: status.code(),
        signal: ProcessSignal::from_status(&status),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::io;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::task::{Context, Poll};
    use std::time::Duration;

    use mango_protocol::RemoteError;
    use tokio::io::{AsyncRead, ReadBuf};
    use tokio::sync::oneshot;

    use super::{
        DefaultPtySpawner, PtyError, PtyExit, PtyRequest, PtySpawner, ReadyGate, read_output,
    };
    use crate::subprocess::{AlwaysAllow, LaunchCheck};

    static REAL_PTY_TEST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    struct DenyLaunch;

    struct InterruptedOnce {
        step: u8,
    }

    impl AsyncRead for InterruptedOnce {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            match self.step {
                0 => {
                    self.step = 1;
                    Poll::Ready(Err(io::Error::from(io::ErrorKind::Interrupted)))
                }
                1 => {
                    self.step = 2;
                    buffer.put_slice(b"after-interrupt");
                    Poll::Ready(Ok(()))
                }
                _ => Poll::Ready(Ok(())),
            }
        }
    }

    #[tokio::test]
    async fn interrupted_pty_read_keeps_draining_output() {
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        read_output(
            Box::new(InterruptedOnce { step: 0 }),
            Arc::new(move |bytes: &[u8]| collected.lock().unwrap().extend_from_slice(bytes)),
        )
        .await;
        assert_eq!(*output.lock().unwrap(), b"after-interrupt");
    }

    #[tokio::test]
    async fn cancelled_or_abandoned_open_does_not_release_a_ready_unix_target() {
        let _serial = REAL_PTY_TEST.lock().await;
        for abandoned in [false, true] {
            let gate = Arc::new(ReadyGate {
                reached: tokio::sync::Notify::new(),
                resume: tokio::sync::Notify::new(),
                settled: tokio::sync::Notify::new(),
                released: AtomicBool::new(false),
            });
            let mut request = PtyRequest::new("/bin/sh", ["-c", "exit 0"], 80, 24);
            request.ready_gate = Some(Arc::clone(&gate));
            let cancel = tokio_util::sync::CancellationToken::new();
            let launch_cancel = cancel.clone();
            let opener = tokio::spawn(async move {
                DefaultPtySpawner
                    .spawn(
                        request,
                        Arc::new(AlwaysAllow),
                        Arc::new(|_| {}),
                        Arc::new(|_| {}),
                        launch_cancel,
                    )
                    .await
            });
            tokio::time::timeout(Duration::from_secs(5), gate.reached.notified())
                .await
                .expect("guardian reports ready");
            if abandoned {
                opener.abort();
                let _ = opener.await;
                gate.resume.notify_one();
            } else {
                cancel.cancel();
                let finished = opener.is_finished();
                gate.resume.notify_one();
                assert!(!finished, "startup is still held by the guardian gate");
                let result = tokio::time::timeout(Duration::from_secs(5), opener)
                    .await
                    .expect("cancelled startup settles")
                    .expect("opener completes");
                assert!(matches!(result, Err(PtyError::CancelledBeforeStart)));
            }
            tokio::time::timeout(Duration::from_secs(5), gate.settled.notified())
                .await
                .expect("cancelled guardian is reaped");
            assert!(!gate.released.load(Ordering::Acquire));
        }
    }

    impl LaunchCheck for DenyLaunch {
        fn check(&self) -> Result<(), RemoteError> {
            Err(RemoteError::new(
                "DENIED",
                "terminal launch consent was revoked",
            ))
        }
    }

    #[tokio::test]
    async fn final_launch_check_runs_before_the_pty_effect() {
        let request = PtyRequest::new("/missing-shell", std::iter::empty::<String>(), 80, 24);
        let result = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(DenyLaunch),
                Arc::new(|_| {}),
                Arc::new(|_| {}),
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        assert!(matches!(result, Err(PtyError::LaunchDenied(error)) if error.code == "DENIED"));
    }

    #[tokio::test]
    async fn invalid_initial_size_is_rejected_before_launch() {
        let request = PtyRequest::new("/bin/sh", std::iter::empty::<String>(), 0, 24);
        let result = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(|_| {}),
                Arc::new(|_| {}),
                tokio_util::sync::CancellationToken::new(),
            )
            .await;
        assert!(matches!(
            result,
            Err(PtyError::InvalidSize { cols: 0, rows: 24 })
        ));
    }

    /// A daemon the user started in its own session (`setsid`, as `tmux` or `ssh-agent` do) is
    /// outside terminal containment: closing the tab kills the shell, not the daemon.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn closing_a_terminal_leaves_a_setsid_daemon_running() {
        let _serial = REAL_PTY_TEST.lock().await;
        let dir = crate::test_support::scratch_dir("pty-setsid-daemon");
        let pid_file = dir.join("daemon.pid");
        // The daemon writes its own pid: `setsid` forks when its caller already leads a process
        // group and the parent exits at once, so `$!` could name that parent, not the daemon.
        let script = format!(
            "setsid sh -c 'echo $$ > \"$0.tmp\"; mv \"$0.tmp\" \"$0\"; exec sleep 60' '{0}' \
             </dev/null >/dev/null 2>&1 & sleep 60",
            pid_file.display()
        );
        let request = PtyRequest::new("/bin/sh", ["-c", script.as_str()], 80, 24);
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(|_| {}),
                Arc::new(|_| {}),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("terminal starts");
        let daemon: u32 = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(pid) = std::fs::read_to_string(&pid_file)
                    .ok()
                    .and_then(|text| text.trim().parse().ok())
                {
                    return pid;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("expected the shell to record its daemon pid | received nothing in 5s");
        handle.close().await.expect("terminal closes");
        tokio::time::sleep(Duration::from_millis(300)).await;
        let running = std::fs::read_to_string(format!("/proc/{daemon}/stat"))
            .ok()
            .and_then(|stat| {
                stat.rsplit_once(')')
                    .and_then(|(_, rest)| rest.split_whitespace().next().map(str::to_owned))
            })
            .is_some_and(|state| state != "Z");
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &daemon.to_string()])
            .status();
        assert!(
            running,
            "expected the setsid daemon {daemon} to survive closing its terminal | received: \
             killed with the tab"
        );
    }

    #[tokio::test]
    async fn a_crashed_shell_reports_the_name_of_its_signal() {
        let _serial = REAL_PTY_TEST.lock().await;
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Mutex::new(Some(exit_tx));
        let _handle = DefaultPtySpawner
            .spawn(
                PtyRequest::new("/bin/sh", ["-c", "ulimit -c 0; kill -s SEGV $$"], 80, 24),
                Arc::new(AlwaysAllow),
                Arc::new(|_| {}),
                Arc::new(move |exit: PtyExit| {
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("PTY starts");
        let exit = tokio::time::timeout(Duration::from_secs(5), exit_rx)
            .await
            .expect("shell exits")
            .expect("exit callback runs");
        assert_eq!(exit.signal.map(|signal| signal.name), Some("SIGSEGV"));
    }

    #[tokio::test]
    async fn unix_pty_has_controlling_tty_and_reports_native_exit() {
        let _serial = REAL_PTY_TEST.lock().await;
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Arc::new(Mutex::new(Some(exit_tx)));
        let request = PtyRequest::new(
            "/bin/sh",
            [
                "-c",
                "stty size; read line; printf '<%s>\\n' \"$line\"; exit 7",
            ],
            83,
            31,
        );
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(move |exit: PtyExit| {
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("PTY starts");
        assert!(handle.pid() > 0);
        handle
            .write(b"hello\n".to_vec())
            .await
            .expect("input is written");
        let exit = tokio::time::timeout(Duration::from_secs(5), exit_rx)
            .await
            .expect("shell exits")
            .expect("exit callback runs");
        assert_eq!(exit.code, Some(7));
        assert!(exit.signal.is_none());
        let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
        assert!(
            text.contains("31 83"),
            "terminal size missing from {text:?}"
        );
        assert!(
            text.contains("<hello>"),
            "terminal input missing from {text:?}"
        );
        handle.close().await.expect("completed close is idempotent");
    }

    #[tokio::test]
    async fn unix_pty_resize_changes_the_childs_reported_size() {
        let _serial = REAL_PTY_TEST.lock().await;
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        let request = PtyRequest::new("/bin/sh", ["-c", "read line; stty size; read line"], 80, 24);
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(|_| {}),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("PTY starts");
        handle.resize(101, 43).await.expect("PTY resizes");
        handle
            .write(b"first\n".to_vec())
            .await
            .expect("shell continues");
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if String::from_utf8_lossy(&output.lock().unwrap()).contains("43 101") {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("resized size appears");
        handle.close().await.expect("owned child tree closes");
        handle.close().await.expect("second close is idempotent");
        assert!(handle.write(b"late".to_vec()).await.is_err());
    }

    /// Starts `script` in a real terminal and waits until it printed READY.
    async fn ready_terminal(
        script: &str,
    ) -> (Arc<dyn super::PtyHandle>, oneshot::Receiver<PtyExit>) {
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Mutex::new(Some(exit_tx));
        let handle = DefaultPtySpawner
            .spawn(
                PtyRequest::new("/bin/sh", ["-c", script], 80, 24),
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(move |exit: PtyExit| {
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("PTY starts");
        tokio::time::timeout(Duration::from_secs(15), async {
            while !String::from_utf8_lossy(&output.lock().unwrap()).contains("READY") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("expected the script to print READY | received nothing in 15s");
        (handle, exit_rx)
    }

    /// A ready terminal with its input filled until a write blocks.
    async fn terminal_with_blocked_write(
        script: &str,
    ) -> (
        Arc<dyn super::PtyHandle>,
        tokio::task::JoinHandle<io::Result<()>>,
        oneshot::Receiver<PtyExit>,
    ) {
        let (handle, exit_rx) = ready_terminal(script).await;
        let writer = Arc::clone(&handle);
        let blocked =
            tokio::spawn(async move { writer.write(b"pasted line\n".repeat(20_000)).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !blocked.is_finished(),
            "expected 240 kB of input to a program that does not read to block | received: written"
        );
        (handle, blocked, exit_rx)
    }

    #[tokio::test]
    async fn an_interrupt_gets_past_input_the_program_never_reads() {
        let _serial = REAL_PTY_TEST.lock().await;
        let (handle, blocked, exit) =
            terminal_with_blocked_write("echo READY; exec sleep 60").await;

        handle.abandon_blocked_write();
        let bound = Duration::from_secs(5);
        let abandoned = tokio::time::timeout(bound, blocked)
            .await
            .map(|joined| joined.expect("the blocked write does not panic"));
        let written = tokio::time::timeout(bound, handle.write(vec![0x03])).await;
        let exit = tokio::time::timeout(Duration::from_secs(5), exit).await;
        handle.close().await.expect("terminal closes");
        assert!(
            matches!((&abandoned, &written), (Ok(Ok(())), Ok(Ok(())))),
            "expected the abandoned write and the Ctrl+C to settle | received: {abandoned:?} and \
             {written:?}"
        );
        let signal = exit
            .expect("expected Ctrl+C to end the program | received: still running after 5s")
            .expect("exit callback runs")
            .signal
            .map(|signal| signal.name);
        assert_eq!(signal, Some("SIGINT"));
    }

    #[tokio::test]
    async fn an_interrupt_gets_past_a_paste_the_kernel_took_whole() {
        let _serial = REAL_PTY_TEST.lock().await;
        // Below, at and above what one line queue holds; none of them blocks the write on Linux.
        for lines in [100, 400, 700, 1_000] {
            let (handle, exit) = ready_terminal("echo READY; exec sleep 60").await;
            let paste = b"pasted line\n".repeat(lines);
            let pasted = tokio::time::timeout(Duration::from_secs(5), handle.write(paste)).await;
            if pasted.is_err() {
                // A kernel with smaller buffers: this size blocks there, which has its own test.
                handle.close().await.expect("terminal closes");
                continue;
            }
            let written =
                tokio::time::timeout(Duration::from_secs(5), handle.write(vec![0x03])).await;
            let exit = tokio::time::timeout(Duration::from_secs(5), exit).await;
            handle.close().await.expect("terminal closes");
            assert!(
                matches!(written, Ok(Ok(()))) && exit.is_ok(),
                "expected Ctrl+C after {lines} unread lines to end the program | received: \
                 {written:?}, still running: {}",
                exit.is_err()
            );
        }
    }

    #[tokio::test]
    async fn a_program_that_reads_ctrl_c_as_a_byte_keeps_its_input() {
        let _serial = REAL_PTY_TEST.lock().await;
        let (handle, blocked, _exit) =
            terminal_with_blocked_write("stty raw; echo READY; exec sleep 60").await;

        handle.abandon_blocked_write();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let still_waiting = !blocked.is_finished();
        handle.close().await.expect("terminal closes");
        assert!(
            still_waiting,
            "expected the paste to stay queued for a raw-mode program | received: discarded"
        );
    }

    #[tokio::test]
    async fn cleanup_failure_reports_one_unknown_exit_and_preserves_close_error() {
        let _serial = REAL_PTY_TEST.lock().await;
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Arc::new(Mutex::new(Some(exit_tx)));
        let exits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let recorded = Arc::clone(&exits);
        let mut request = PtyRequest::new("/bin/sh", ["-c", "exit 0"], 80, 24);
        request.fail_cleanup = true;
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(|_| {}),
                Arc::new(move |exit| {
                    recorded.fetch_add(1, Ordering::AcqRel);
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("PTY starts");
        let error = tokio::time::timeout(Duration::from_secs(5), handle.close())
            .await
            .expect("cleanup completes")
            .expect_err("cleanup failure is preserved");
        assert!(error.to_string().contains("injected PTY cleanup failure"));
        assert!(handle.close_is_settled(), "the failed cleanup is final");
        let exit = tokio::time::timeout(Duration::from_secs(5), exit_rx)
            .await
            .expect("cleanup failure publishes exit")
            .expect("exit callback runs");
        assert_eq!(
            exit,
            PtyExit {
                code: None,
                signal: None
            }
        );
        assert_eq!(exits.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn closing_interactive_shell_kills_background_job_groups() {
        // `close` resolves after the guardian's bounded session sweep, so allow that bound plus
        // scheduling slack, never a tighter one.
        const CLOSE_BOUND: Duration = crate::subprocess::TERMINAL_SESSION_CLEANUP_BOUND
            .saturating_add(Duration::from_secs(5));
        // Readiness only measures how fast a loaded machine schedules the shell, not a contract.
        const READY_BOUND: Duration = Duration::from_secs(15);
        let _serial = REAL_PTY_TEST.lock().await;
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        // `--norc --noprofile` keeps the developer's startup files (which may block on locks or
        // the network) out of a test about job-group cleanup; `-i` still enables job control.
        let request = PtyRequest::new("/bin/bash", ["--norc", "--noprofile", "-i"], 80, 24);
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(|_| {}),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("interactive shell starts");
        handle
            .write(b"set +H; printf 'HISTORY_READY:%s\\n' $$\n".to_vec())
            .await
            .expect("history expansion is disabled before using $!");
        let history_ready = tokio::time::timeout(READY_BOUND, async {
            loop {
                let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
                if background_pid(&text, "HISTORY_READY:") == Some(handle.pid() as i32) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        if history_ready.is_err() {
            let captured = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
            let close = tokio::time::timeout(CLOSE_BOUND, handle.close()).await;
            panic!(
                "expected the shell to report HISTORY_READY within {READY_BOUND:?} | received \
                 output={captured:?}, close={close:?}"
            );
        }
        handle
            .write(b"sleep 60 & echo BG1:$!; (trap '' HUP; sleep 60) & echo BG2:$!\n".to_vec())
            .await
            .expect("jobs start");
        let pids = tokio::time::timeout(READY_BOUND, async {
            loop {
                let text = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
                if let (Some(first), Some(second)) =
                    (background_pid(&text, "BG1:"), background_pid(&text, "BG2:"))
                {
                    break [first, second];
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        let pids = match pids {
            Ok(pids) => pids,
            Err(_) => {
                let captured = String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
                let close = tokio::time::timeout(CLOSE_BOUND, handle.close()).await;
                panic!(
                    "expected both background job PIDs within {READY_BOUND:?} | received \
                     output={captured:?}, close={close:?}"
                );
            }
        };
        let jobs_started = pids.iter().all(|pid| process_running(*pid));
        let separate_from_shell = pids
            .iter()
            .all(|pid| process_group(*pid) != Some(handle.pid() as i32));
        let separate_jobs = process_group(pids[0]) != process_group(pids[1]);
        let close = tokio::time::timeout(CLOSE_BOUND, handle.close()).await;
        let survivors = pids
            .into_iter()
            .filter(|pid| process_running(*pid))
            .map(|pid| (pid, process_group(pid)))
            .collect::<Vec<_>>();
        for (pid, _) in &survivors {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .status();
        }
        let close = close.unwrap_or_else(|_| {
            panic!(
                "expected close within {CLOSE_BOUND:?} | received timeout; survivors (pid, pgid)={survivors:?}"
            )
        });
        if let Err(error) = close {
            panic!(
                "expected owned tree cleanup Ok | received {error}; survivors (pid, pgid)={survivors:?}"
            );
        }
        assert!(jobs_started, "both jobs must be running before close");
        assert!(
            separate_from_shell && separate_jobs,
            "jobs must have their own process groups"
        );
        assert!(
            survivors.is_empty(),
            "expected no background job alive after close | received survivors (pid, pgid)={survivors:?}"
        );
    }

    fn background_pid(output: &str, marker: &str) -> Option<libc::pid_t> {
        output
            .split(marker)
            .skip(1)
            .filter_map(|text| {
                text.chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>()
                    .parse()
                    .ok()
            })
            .next()
    }

    fn process_running(pid: libc::pid_t) -> bool {
        let output = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "stat="])
            .output()
            .expect("ps inspects the test child");
        let state = String::from_utf8_lossy(&output.stdout);
        output.status.success() && !state.trim().is_empty() && !state.trim().starts_with('Z')
    }

    fn process_group(pid: libc::pid_t) -> Option<libc::pid_t> {
        let output = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "pgid="])
            .output()
            .expect("ps inspects the test job group");
        String::from_utf8_lossy(&output.stdout).trim().parse().ok()
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tokio::sync::oneshot;

    use super::{DefaultPtySpawner, PtyExit, PtyRequest, PtySpawner};
    use crate::subprocess::AlwaysAllow;

    #[tokio::test]
    async fn conpty_runs_inside_an_owned_job_and_reports_output_and_exit() {
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Arc::new(Mutex::new(Some(exit_tx)));
        let request = PtyRequest::new("cmd.exe", ["/C", "echo CONPTY_READY"], 80, 24);
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(move |exit: PtyExit| {
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("ConPTY starts");
        assert!(handle.pid() > 0);
        let exit = tokio::time::timeout(Duration::from_secs(10), exit_rx)
            .await
            .expect("ConPTY child exits")
            .expect("exit callback runs");
        assert_eq!(exit.code, Some(0));
        assert!(String::from_utf8_lossy(&output.lock().unwrap()).contains("CONPTY_READY"));
        handle.close().await.expect("Job cleanup is observed");
    }

    #[tokio::test]
    async fn conpty_accepts_input_and_resize_then_closes_the_job() {
        let output = Arc::new(Mutex::new(Vec::new()));
        let collected = Arc::clone(&output);
        let (exit_tx, exit_rx) = oneshot::channel();
        let exit_tx = Arc::new(Mutex::new(Some(exit_tx)));
        let request = PtyRequest::new("cmd.exe", ["/Q", "/K"], 80, 24);
        let handle = DefaultPtySpawner
            .spawn(
                request,
                Arc::new(AlwaysAllow),
                Arc::new(move |chunk| collected.lock().unwrap().extend(chunk)),
                Arc::new(move |exit: PtyExit| {
                    if let Some(sender) = exit_tx.lock().unwrap().take() {
                        let _ = sender.send(exit);
                    }
                }),
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .expect("interactive ConPTY starts");
        handle.resize(101, 43).await.expect("ConPTY resizes");
        handle
            .write(b"echo INPUT_READY\r".to_vec())
            .await
            .expect("input reaches ConPTY");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if String::from_utf8_lossy(&output.lock().unwrap()).contains("INPUT_READY") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("input echo appears");
        tokio::time::timeout(Duration::from_secs(10), handle.close())
            .await
            .expect("Job cleanup finishes")
            .expect("Job cleanup succeeds");
        tokio::time::timeout(Duration::from_secs(10), exit_rx)
            .await
            .expect("close reports exit")
            .expect("exit callback runs");
    }
}

#[cfg(test)]
mod close_state_tests {
    use std::io;
    use std::sync::Arc;

    use super::{PtyHandle, RealPtyHandle};
    use tokio::sync::{mpsc, watch};

    #[test]
    fn native_close_state_distinguishes_active_and_settled_supervisors() {
        for final_error in [false, true] {
            let (commands, _commands_rx) = mpsc::channel(1);
            let (input, _input_rx) = mpsc::channel(1);
            let (terminal_tx, terminal) = watch::channel(None);
            let handle = RealPtyHandle {
                pid: 1,
                commands,
                input,
                abandon_write: Arc::default(),
                terminal,
            };
            assert!(!handle.close_is_settled());

            let result = if final_error {
                Err(Arc::new(io::Error::other("final cleanup failure")))
            } else {
                Ok(())
            };
            terminal_tx.send(Some(result)).unwrap();
            assert!(handle.close_is_settled());
        }

        let (commands, _commands_rx) = mpsc::channel(1);
        let (input, _input_rx) = mpsc::channel(1);
        let (terminal_tx, terminal) = watch::channel(None);
        let handle = RealPtyHandle {
            pid: 1,
            commands,
            input,
            abandon_write: Arc::default(),
            terminal,
        };
        drop(terminal_tx);
        assert!(
            handle.close_is_settled(),
            "an exited supervisor cannot retry cleanup"
        );
    }
}
