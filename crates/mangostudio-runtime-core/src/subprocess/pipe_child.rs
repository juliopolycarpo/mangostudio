//! A long-lived child with piped stdio under the same owner as every other child.
//!
//! [`super::ProcessSpawner`] owns bounded commands: it captures stdout into a capped buffer and
//! applies a deadline, so it cannot back a process whose stdio is a live protocol stream. A
//! [`PipeChild`] is the stdio sibling of [`super::PtyChild`]: the target still starts behind the
//! Unix guardian's start gate (or suspended inside a kill-on-close Windows Job), and its owner
//! still has to force, wait, finalize, and wait for the tree. Only the stdio policy differs.

use std::future::Future;
use std::io;
use std::process::ExitStatus;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::sync::CancellationToken;

use super::{PlatformChild, ProcessRequest, ProcessStdin, platform};
use crate::blocking::run_blocking;
use crate::release::{PROOF_CUTOFF, Release};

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

    /// Waits for the start gate, releases it, and waits for exec to succeed or fail.
    ///
    /// # Example
    /// ```ignore
    /// if let Err(error) = child.open_gate(&cancel).await {
    ///     child.abort_start();
    ///     child.reap(None, CLEANUP_TIMEOUT, release).await;
    /// }
    /// ```
    pub async fn open_gate(&mut self, cancel: &CancellationToken) -> Result<(), GateError> {
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(GateError::Cancelled),
            ready = self.wait_ready() => ready.map_err(GateError::Os)?,
        }
        if cancel.is_cancelled() {
            return Err(GateError::Cancelled);
        }
        self.release_start().map_err(GateError::Os)?;
        // Past the release byte the target may already be executing: cancellation can no longer
        // retract the launch, so the caller owns a started child and stops it explicitly.
        self.wait_exec().await.map_err(GateError::Os)
    }

    /// Forces whatever is left of the tree, acknowledges final cleanup, and waits for the owner's
    /// empty-tree proof. Every exit path of an owner runs this exactly once.
    ///
    /// `exited` is the target status when the caller already has it. Each wait is bounded by
    /// `timeout`, and once process shutdown has begun also by [`PROOF_CUTOFF`], so the owner
    /// reports released inside the shutdown budget; a proof still missing then is left to the
    /// guardian or Job lease, which ends the tree with the process.
    ///
    /// # Example
    /// ```ignore
    /// let reaped = child.reap(Some(status), Duration::from_secs(2), Release::process()).await;
    /// assert!(matches!(reaped.tree, Some(Ok(()))));
    /// ```
    pub async fn reap(
        mut self,
        exited: Option<io::Result<ExitStatus>>,
        timeout: Duration,
        release: &Release,
    ) -> Reaped {
        // A forced kill that finds the group already gone is the ordinary case after a natural
        // exit.
        let _ = self.force();
        let status = match exited {
            Some(status) => Some(status),
            None => within_cleanup_bound(self.wait_target(), timeout, release).await,
        };
        let finalized = self.finalize();
        let tree = within_cleanup_bound(self.wait_tree(), timeout, release).await;
        run_blocking(move || drop(self)).await;
        Reaped {
            status,
            finalized,
            tree,
        }
    }
}

/// Why [`PipeChild::open_gate`] did not start the target.
#[doc(hidden)]
#[derive(Debug)]
pub enum GateError {
    /// Cancellation won before the target could execute.
    Cancelled,
    /// The owner or the target's exec failed.
    Os(io::Error),
}

/// What [`PipeChild::reap`] learned. A `None` is a wait that reached its bound.
#[doc(hidden)]
#[derive(Debug)]
pub struct Reaped {
    /// The target's exit status.
    pub status: Option<io::Result<ExitStatus>>,
    /// The final cleanup acknowledgement.
    pub finalized: io::Result<()>,
    /// The owner's proof that the whole tree is gone.
    pub tree: Option<io::Result<()>>,
}

/// `wait`, for at most `timeout` or until the shutdown [`PROOF_CUTOFF`].
async fn within_cleanup_bound<T>(
    wait: impl Future<Output = T>,
    timeout: Duration,
    release: &Release,
) -> Option<T> {
    tokio::select! {
        result = wait => Some(result),
        () = tokio::time::sleep(timeout) => None,
        () = release.cutoff(PROOF_CUTOFF) => None,
    }
}

#[cfg(test)]
mod tests {
    use tokio::time::Instant;

    use super::*;

    /// How long, on the paused clock, a proof that never arrives is waited for.
    async fn waited_for_a_missing_proof(timeout: Duration, release: &Release) -> Duration {
        let began = Instant::now();
        let proof = within_cleanup_bound(std::future::pending::<()>(), timeout, release).await;
        assert_eq!(
            proof, None,
            "expected no proof from a tree that never reports empty"
        );
        began.elapsed()
    }

    #[tokio::test(start_paused = true)]
    async fn a_tree_that_never_reports_empty_is_given_up_at_the_timeout() {
        let waited = waited_for_a_missing_proof(Duration::from_secs(5), &Release::new()).await;
        assert!(
            (Duration::from_secs(5)..Duration::from_millis(5_010)).contains(&waited),
            "expected the caller's 5 s timeout | received {waited:?}"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_shutdown_shortens_the_wait_to_its_proof_cutoff() {
        let release = Release::new();
        release.begin();
        let waited = waited_for_a_missing_proof(Duration::from_secs(5), &release).await;
        assert!(
            (PROOF_CUTOFF..PROOF_CUTOFF + Duration::from_millis(10)).contains(&waited),
            "expected the shutdown cutoff {PROOF_CUTOFF:?} | received {waited:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_gate_never_starts_the_target_and_reaps_an_empty_tree() {
        let marker = std::env::temp_dir().join(format!("pipe-child-gate-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let request = ProcessRequest::new("touch", [marker.clone()]);
        let mut child = PipeChild::spawn(&request).expect("the guardian starts");
        let cancel = CancellationToken::new();
        cancel.cancel();

        let gate = child.open_gate(&cancel).await;
        assert!(
            matches!(gate, Err(GateError::Cancelled)),
            "expected Cancelled | received {gate:?}"
        );
        child.abort_start();
        let reaped = child
            .reap(None, Duration::from_secs(5), &Release::new())
            .await;

        assert!(
            matches!(reaped.tree, Some(Ok(()))),
            "expected the tree proven empty | received {reaped:?}"
        );
        assert!(!marker.exists(), "expected the target never executed");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_open_gate_starts_the_target_and_reap_reports_its_status() {
        let request = ProcessRequest::new("cat", Vec::<String>::new());
        let mut child = PipeChild::spawn(&request).expect("the guardian starts");
        child
            .open_gate(&CancellationToken::new())
            .await
            .expect("the gate opens");
        let reaped = child
            .reap(None, Duration::from_secs(5), &Release::new())
            .await;
        assert!(
            matches!(&reaped.status, Some(Ok(status)) if !status.success()),
            "expected the forced target's status | received {reaped:?}"
        );
        assert!(
            matches!(reaped.tree, Some(Ok(()))),
            "expected the tree proven empty | received {reaped:?}"
        );
    }
}
