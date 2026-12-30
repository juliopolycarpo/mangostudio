//! The local socket transport of `spec/transports/local-socket.md`: a Unix
//! domain socket on POSIX, a named pipe on Windows, NDJSON framed exactly as
//! stdio is.
//!
//! One accepted connection is one session; a listener serves many at once.
//! [`IpcListener::accept`] hands out a [`Port`](crate::port::Port) together
//! with whatever identity the operating system offered for the peer that
//! opened it, so an application that needs more than same-machine trust can
//! refuse a connection with `close` `4401` before serving anything.
//!
//! # Example
//!
//! ```no_run
//! # #[tokio::main(flavor = "current_thread")]
//! # async fn main() -> std::io::Result<()> {
//! use mango_protocol::frame::PeerInfo;
//! use mango_protocol::session::{Session, SessionOptions};
//! use mango_protocol::transports::ipc::{ipc_path, listen_ipc};
//!
//! let path = ipc_path("mango-hub").expect("a single path segment");
//! let mut listener = listen_ipc(&path).await?;
//! let (port, peer_identity) = listener.accept().await?;
//! println!("accepted a connection from {peer_identity}");
//!
//! let peer = PeerInfo { name: "hub".into(), version: "1.0.0".into(), role: "hub".into() };
//! let (_session, _driver) = Session::spawn(port, SessionOptions::new(peer));
//! # Ok(())
//! # }
//! ```

use std::path::{Path, PathBuf};
use std::{fmt, io};

use tokio::io::AsyncWrite;

use crate::close::close_codes;
use crate::codec::ndjson::DEFAULT_MAX_FRAME_BYTES;
use crate::transports::ndjson::{NdjsonPort, PortCloser};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix as platform;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as platform;

pub use platform::{IpcPort, IpcServerPort, connect_ipc};

const MAX_IPC_CONNECTIONS: usize = 64;
const FIRST_HELLO_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Filesystem cleanup disposition after listener shutdown.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IpcCloseOutcome {
    /// POSIX public path remains; cleanup requires external exclusive coordination.
    PathPreserved(PathBuf),
    /// Windows named pipes have no filesystem path to unlink.
    NoFilesystemPath,
}

/// A name that could not become a local socket address.
///
/// # Example
///
/// ```
/// use mango_protocol::transports::ipc::ipc_path;
///
/// let refused = ipc_path("../escape").expect_err("a name that could escape its directory");
/// assert!(refused.to_string().contains("expected one non-empty path segment"));
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IpcNameError {
    name: String,
}

impl fmt::Display for IpcNameError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "ipc name is {:?}; expected one non-empty path segment without \"/\", \"\\\" or \"..\"",
            self.name
        )
    }
}

impl std::error::Error for IpcNameError {}

/// The identity the operating system offers for the peer on the other end of
/// an accepted connection.
///
/// POSIX gives the peer's credentials through the socket itself; Windows
/// gives the client process. Neither is an application credential: a peer
/// that has to prove more than "the same machine, this user" carries it in
/// `hello.capabilities` (local-socket.md, Authentication).
///
/// # Example
///
/// ```
/// use mango_protocol::transports::ipc::PeerIdentity;
///
/// let unknown = PeerIdentity::default();
/// assert_eq!(unknown.to_string(), "a peer the operating system did not identify");
/// ```
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct PeerIdentity {
    /// The peer's process, when the platform offers one.
    pub process_id: Option<u32>,
    /// The peer's POSIX user and group; `None` on Windows.
    pub user: Option<PeerUser>,
}

/// The POSIX credentials behind a [`PeerIdentity`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerUser {
    /// Effective user id of the process that connected.
    pub uid: u32,
    /// Effective group id of the process that connected.
    pub gid: u32,
}

impl fmt::Display for PeerIdentity {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.user, self.process_id) {
            (Some(user), Some(pid)) => {
                write!(
                    formatter,
                    "uid {} gid {} in process {pid}",
                    user.uid, user.gid
                )
            }
            (Some(user), None) => write!(formatter, "uid {} gid {}", user.uid, user.gid),
            (None, Some(pid)) => write!(formatter, "process {pid}"),
            (None, None) => formatter.write_str("a peer the operating system did not identify"),
        }
    }
}

/// The reference address for a named local endpoint: a Windows named pipe, or
/// a socket file in the user's runtime directory (`$XDG_RUNTIME_DIR`, else the
/// system temporary directory).
///
/// # Example
///
/// ```
/// use mango_protocol::transports::ipc::ipc_path;
///
/// let path = ipc_path("mango-hub").expect("one path segment");
/// assert!(path.to_string_lossy().contains("mango-hub"));
/// ```
///
/// # Errors
///
/// [`IpcNameError`] for a name that could escape its directory or spell a
/// different pipe: an empty one, or one containing `/`, `\` or `..`.
pub fn ipc_path(name: &str) -> Result<PathBuf, IpcNameError> {
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err(IpcNameError {
            name: name.to_owned(),
        });
    }
    Ok(platform::address_for(name))
}

/// A listener on a local socket, and the address it actually bound.
///
/// # Example
///
/// ```no_run
/// # #[tokio::main(flavor = "current_thread")]
/// # async fn main() -> std::io::Result<()> {
/// use mango_protocol::transports::ipc::{ipc_path, listen_ipc};
///
/// let mut listener = listen_ipc(ipc_path("mango-hub").expect("one path segment")).await?;
/// let (_port, _identity) = listener.accept().await?;
/// listener.close().await;
/// # Ok(())
/// # }
/// ```
#[derive(Debug)]
pub struct IpcListener {
    acceptor: platform::Acceptor,
    path: PathBuf,
    max_frame_bytes: usize,
    /// Weak handles to the ports handed out, so shutting down can tell the
    /// sessions still using them. Holding one never keeps a connection alive.
    accepted: Vec<PortCloser<platform::ServerWriter>>,
}

impl IpcListener {
    /// The address this listener bound.
    ///
    /// # Example
    ///
    /// ```no_run
    /// # #[tokio::main(flavor = "current_thread")]
    /// # async fn main() -> std::io::Result<()> {
    /// use mango_protocol::transports::ipc::{ipc_path, listen_ipc};
    ///
    /// let path = ipc_path("mango-hub").expect("one path segment");
    /// let listener = listen_ipc(&path).await?;
    /// assert_eq!(listener.path(), path);
    /// # Ok(())
    /// # }
    /// ```
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Sets the frame limit every port this listener produces enforces.
    ///
    /// # Panics
    ///
    /// Panics when `max_frame_bytes` is below
    /// [`crate::codec::ndjson::MIN_MAX_FRAME_BYTES`] or above
    /// [`crate::validate::MAX_ANNOUNCED_FRAME_BYTES`], naming the violated bound.
    ///
    /// # Example
    ///
    /// ```no_run
    /// # #[tokio::main(flavor = "current_thread")]
    /// # async fn main() -> std::io::Result<()> {
    /// use mango_protocol::transports::ipc::{ipc_path, listen_ipc};
    ///
    /// let listener = listen_ipc(ipc_path("mango-hub").expect("one path segment"))
    ///     .await?
    ///     .with_max_frame_bytes(1 << 20);
    /// # let _ = listener;
    /// # Ok(())
    /// # }
    /// ```
    #[must_use]
    pub fn with_max_frame_bytes(mut self, max_frame_bytes: usize) -> Self {
        self.max_frame_bytes = crate::codec::limits::check_max_frame_bytes(max_frame_bytes);
        self
    }

    /// Waits for the next connection and hands back its port and the identity
    /// the operating system offers for its peer. Excess connections are closed
    /// while this call waits for an available port.
    ///
    /// # Errors
    ///
    /// Whatever accepting the connection failed with and, on Windows, creating
    /// the pipe instance that will serve the one after it. Reading the peer's
    /// identity is not one of those: a platform that will not answer leaves it
    /// empty rather than refusing a connection that is otherwise fine.
    pub async fn accept(&mut self) -> io::Result<(IpcServerPort, PeerIdentity)> {
        loop {
            let (reader, writer, identity) = self.acceptor.accept().await?;
            self.accepted.retain(PortCloser::is_open);
            if self.accepted.len() >= MAX_IPC_CONNECTIONS {
                drop((reader, writer));
                tokio::task::yield_now().await;
                continue;
            }
            let port = NdjsonPort::new(reader, writer)
                .with_max_frame_bytes(self.max_frame_bytes)
                .with_first_hello_timeout(FIRST_HELLO_TIMEOUT);
            self.accepted.push(port.closer());
            return Ok((port, identity));
        }
    }

    /// Tells every session still open on this listener why, then stops
    /// accepting.
    ///
    /// local-socket.md: "A listener shutting down sends `close` `4000` to every
    /// session first." The ports moved to whoever called
    /// [`IpcListener::accept`], so this writes the farewell through the handle
    /// kept for each of them.
    ///
    /// A POSIX socket path is deliberately preserved: stat/unlink cannot prove
    /// atomic ownership, and inode reuse or a final-window rebind must never
    /// authorize successor removal. The returned disposition makes externally
    /// coordinated cleanup explicit.
    pub async fn close(self) -> IpcCloseOutcome {
        tell_accepted(self.accepted, close_codes::RELEASED, "listener closing").await;
        self.acceptor.close(self.path)
    }
}

/// Listens on a local socket that admits its owner alone from the instant the
/// address exists.
///
/// On POSIX the socket is bound inside an owner-only directory on the same
/// device as `path`, restricted to `0600` there, and then published at `path`.
/// `bind` takes its mode from the umask, so binding straight onto the address
/// would publish a world-connectable socket for as long as a `chmod` takes. Both
/// SDKs stage the socket inside a directory other users cannot enter, so setting
/// its permissions does not require changing the process-wide umask.
///
/// Existing socket paths are always preserved. A dial result is an observation,
/// never authority for a later unlink. Refused, connected and inconclusive outcomes
/// carry distinct diagnostics with the compatible `AddrInUse` error kind.
///
/// On Windows the pipe carries an access control list for its owner.
/// local-socket.md records that the reference SDK's pipe "carries no per-user
/// ACL: the socket API the reference SDK builds on cannot attach a security
/// descriptor". That is a limit of Node's socket layer, not of Windows: this
/// crate attaches one, so the address is no more reachable than the POSIX
/// socket file's `0600` makes it. An application still authenticates a peer
/// it has to trust with more than that.
///
/// # Errors
///
/// On POSIX, `InvalidInput` for an invalid native socket pathname, before staging;
/// binding, restricting or no-replace publication errors; `AlreadyExists` for a
/// non-socket or competing publisher; `AddrInUse` for an existing socket path.
/// Filesystems that cannot hard-link sockets fail closed rather than rename over
/// a possibly live endpoint. Externally coordinate old-path cleanup before reuse.
///
/// On Windows, whatever creating the first instance of the pipe failed with,
/// including the address already being served by another process.
pub async fn listen_ipc(path: impl AsRef<Path>) -> io::Result<IpcListener> {
    let path = path.as_ref().to_path_buf();
    let acceptor = platform::Acceptor::bind(&path).await?;
    Ok(IpcListener {
        acceptor,
        path,
        max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
        accepted: Vec::new(),
    })
}

/// Tells every session a listener accepted why it is going, all at once.
///
/// One at a time would stack each port's close-flush grace, so a single peer
/// that stopped reading would hold the listener — and the address it is about
/// to release — open for the sake of every other session's farewell.
async fn tell_accepted<W>(accepted: Vec<PortCloser<W>>, code: u16, reason: &'static str)
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    // A cancelled listener close detaches these tasks, even before their first poll.
    let farewells: Vec<_> = accepted
        .into_iter()
        .map(|port| tokio::spawn(async move { port.close(code, Some(reason)).await }))
        .collect();
    for farewell in farewells {
        let _ = farewell.await;
    }
}

#[cfg(test)]
mod tests {
    use super::platform::test_address::Address;
    use super::{PeerIdentity, PeerUser, connect_ipc, ipc_path, listen_ipc};
    use crate::port::{Inbound, Port, PortRx};
    use crate::transports::deadline::ConnectDeadline;
    use std::time::Duration;

    #[tokio::test]
    async fn accept_discards_excess_connections_and_recovers_when_a_port_drops() {
        let address = Address::new();
        let path = address.path();
        let mut listener = listen_ipc(&path).await.expect("the address is free");
        let mut ports = Vec::new();
        let mut clients = Vec::new();
        for _ in 0..super::MAX_IPC_CONNECTIONS {
            clients.push(
                connect_ipc(&path, &ConnectDeadline::default())
                    .await
                    .unwrap(),
            );
            ports.push(listener.accept().await.unwrap().0);
        }

        let overflow = connect_ipc(&path, &ConnectDeadline::default())
            .await
            .unwrap();
        let (_overflow_tx, mut overflow_rx) = overflow.split();
        let (accepted, next) = tokio::time::timeout(Duration::from_secs(5), async {
            let accepting = listener.accept();
            tokio::pin!(accepting);
            tokio::select! {
                biased;
                result = &mut accepting => panic!("accept returned at capacity: {result:?}"),
                inbound = overflow_rx.recv() => {
                    assert!(matches!(inbound, Some(Inbound::Closed(_))), "{inbound:?}");
                }
            }

            drop(ports.pop().expect("one live accepted port to release"));
            let next = connect_ipc(&path, &ConnectDeadline::default())
                .await
                .unwrap();
            let (accepted, _) = accepting.await.expect("accept continues after overflow");
            (accepted, next)
        })
        .await
        .expect("the overflow closes and the same accept returns the next available port");
        drop((accepted, next, ports, clients));
        listener.close().await;
    }

    #[tokio::test]
    #[should_panic(expected = "max_frame_bytes is 512; expected at least 4096")]
    async fn with_max_frame_bytes_below_the_floor_panics_naming_both() {
        let address = Address::new();
        let listener = listen_ipc(address.path())
            .await
            .expect("the address is free");
        let _ = listener.with_max_frame_bytes(512);
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_listener_teardown_keeps_unpolled_farewells() {
        use crate::close::close_codes;
        use crate::port::PortClosure;
        use crate::transports::ndjson::NdjsonPort;

        let (reader, _peer) = tokio::io::duplex(64);
        let port = NdjsonPort::new(reader, tokio::io::sink())
            .with_first_hello_timeout(Duration::from_secs(15));
        let closer = port.closer();
        let (_tx, mut rx) = port.split();
        tokio::select! {
            biased;
            () = super::tell_accepted(vec![closer], close_codes::RELEASED, "listener closing") => {
                panic!("the scheduled farewell must still need polling");
            }
            () = std::future::ready(()) => (),
        }

        let release = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("the detached farewell must run after its caller is cancelled");
        assert_eq!(
            release,
            Some(Inbound::Closed(PortClosure::Closed {
                code: Some(close_codes::RELEASED),
                reason: Some("listener closing".into()),
            }))
        );
    }

    #[test]
    fn a_name_becomes_an_address_carrying_it() {
        let path = ipc_path("mango-hub").expect("one path segment");
        assert!(
            path.to_string_lossy().contains("mango-hub"),
            "{}",
            path.display()
        );
    }

    #[test]
    fn a_name_that_could_escape_its_directory_is_refused() {
        for name in ["", "a/b", "a\\b", "..", "a..b"] {
            let error = ipc_path(name).expect_err("a name that is not one segment");
            assert!(
                error
                    .to_string()
                    .contains("expected one non-empty path segment"),
                "{name:?}: {error}"
            );
        }
    }

    #[test]
    fn an_identity_says_what_the_platform_offered() {
        let both = PeerIdentity {
            process_id: Some(42),
            user: Some(PeerUser {
                uid: 1000,
                gid: 100,
            }),
        };
        assert_eq!(both.to_string(), "uid 1000 gid 100 in process 42");
        let windows = PeerIdentity {
            process_id: Some(42),
            user: None,
        };
        assert_eq!(windows.to_string(), "process 42");
    }
}
