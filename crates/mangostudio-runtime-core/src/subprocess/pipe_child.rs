//! A long-lived child with piped stdio under the same owner as every other child.
//!
//! [`super::ProcessSpawner`] owns bounded commands: it captures stdout into a capped buffer and
//! applies a deadline, so it cannot back a process whose stdio is a live protocol stream. A
//! [`PipeChild`] is the stdio sibling of [`super::PtyChild`]: the target still starts behind the
//! Unix guardian's start gate (or suspended inside a kill-on-close Windows Job), and its owner
//! still has to force, wait, finalize, and wait for the tree. Only the stdio policy differs.

use std::io;
use std::process::ExitStatus;

use tokio::io::{AsyncRead, AsyncWrite};

use super::{PlatformChild, ProcessRequest, ProcessStdin, platform};

type Reader = Box<dyn AsyncRead + Send + Unpin>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// A guardian- or Job-owned child whose stdin, stdout, and stderr are pipes.
#[doc(hidden)]
pub struct PipeChild(PlatformChild);

#[doc(hidden)]
impl PipeChild {
    /// Starts `request` held behind its start gate, with a stdin pipe kept open for the caller.
    ///
    /// Both platform spawners allocate a stdin pipe for any [`ProcessStdin::Bytes`] request and
    /// leave writing it to the owner; an empty payload is how this module asks for that pipe
    /// without adding a variant to the public stdin enum. Nothing ever writes the empty payload,
    /// so the pipe stays open until the caller drops the writer returned by [`Self::take_stdin`].
    ///
    /// # Example
    /// ```ignore
    /// let mut child = PipeChild::spawn(&ProcessRequest::new("cat", Vec::<String>::new()))?;
    /// child.wait_ready().await?;
    /// child.release_start()?;
    /// ```
    pub fn spawn(request: &ProcessRequest) -> io::Result<Self> {
        Self::spawn_with_stdin(request, true)
    }

    /// [`Self::spawn`], but with stdin connected to the null device when `stdin_pipe` is false,
    /// so the target sees no pipe at all and [`Self::take_stdin`] returns `None`.
    ///
    /// # Example
    /// ```ignore
    /// let child = PipeChild::spawn_with_stdin(&ProcessRequest::new("true", Vec::<String>::new()), false)?;
    /// ```
    pub fn spawn_with_stdin(request: &ProcessRequest, stdin_pipe: bool) -> io::Result<Self> {
        let mut request = request.clone();
        request.stdin = if stdin_pipe {
            ProcessStdin::Bytes(Vec::new())
        } else {
            ProcessStdin::Null
        };
        platform::spawn(&request).map(Self)
    }

    /// Whether `request`'s program exists as a non-directory where the launch would look for it:
    /// the explicit path, or a `PATH` candidate. A launch that fails with a permission-class error
    /// is a found-but-unrunnable program only when this holds; an unsearchable `PATH` entry alone
    /// is no evidence. Blocks on the filesystem. Platforms without a runtime-side search report
    /// `true`, because the OS resolves the name and its permission errors name a found file.
    ///
    /// # Example
    /// ```ignore
    /// let found = PipeChild::program_exists(&ProcessRequest::new("sh", Vec::<String>::new()));
    /// ```
    pub fn program_exists(request: &ProcessRequest) -> bool {
        #[cfg(unix)]
        {
            super::unix_guardian::program_exists(request)
        }
        #[cfg(not(unix))]
        {
            let _ = request;
            true
        }
    }

    pub async fn wait_ready(&mut self) -> io::Result<()> {
        self.0.wait_ready().await
    }

    pub fn release_start(&mut self) -> io::Result<()> {
        self.0.release_start()
    }

    pub async fn wait_exec(&mut self) -> io::Result<()> {
        self.0.wait_exec().await
    }

    pub fn abort_start(&mut self) {
        self.0.abort_start();
    }

    pub fn take_stdin(&mut self) -> Option<Writer> {
        self.0.take_stdin()
    }

    pub fn take_stdout(&mut self) -> Option<Reader> {
        self.0.take_stdout()
    }

    pub fn take_stderr(&mut self) -> Option<Reader> {
        self.0.take_stderr()
    }

    /// Asks the target group to exit (SIGTERM); Windows Jobs report `Unsupported`.
    pub fn interrupt(&mut self) -> io::Result<()> {
        self.0.interrupt()
    }

    /// The target's pid once [`Self::wait_ready`] has returned; on Unix it is also the target's
    /// process-group id. Before readiness a Unix child reports its guardian's pid instead.
    pub fn id(&self) -> Option<u32> {
        self.0.id()
    }

    /// Asks the target group to stop gracefully (SIGINT), the signal a CLI traps to end its
    /// current turn. Windows has no console port here, so it reports `Unsupported`.
    pub fn interrupt_gracefully(&mut self) -> io::Result<()> {
        self.0.interrupt_gracefully()
    }

    pub fn force(&mut self) -> io::Result<()> {
        self.0.force()
    }

    pub async fn wait_target(&mut self) -> io::Result<ExitStatus> {
        self.0.wait_target().await
    }

    pub fn finalize(&mut self) -> io::Result<()> {
        self.0.finalize()
    }

    /// Waits until the platform owner reports the whole tree gone.
    pub async fn wait_tree(&mut self) -> io::Result<()> {
        self.0.wait_guardian().await
    }
}
