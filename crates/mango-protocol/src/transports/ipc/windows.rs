//! The Windows half of the local socket transport: a named pipe in byte
//! mode, one instance per accepted connection.

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::io::{ReadHalf, WriteHalf};
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer};

use crate::transports::deadline::{ConnectDeadline, ConnectError, connect_within};
use crate::transports::ndjson::NdjsonPort;

use super::{IpcCloseOutcome, PeerIdentity};

mod security;

/// `ERROR_PIPE_BUSY`: every instance of the pipe is serving someone else, so
/// the dialler waits for one to free up rather than failing the address.
const ERROR_PIPE_BUSY: i32 = 231;

/// How long a dialler waits before looking for a free pipe instance again.
const BUSY_RETRY: Duration = Duration::from_millis(20);

/// The port a dialled connection produces.
pub type IpcPort = NdjsonPort<ReadHalf<NamedPipeClient>, WriteHalf<NamedPipeClient>>;

/// The port an accepted connection produces. A named pipe's two ends are
/// different kinds of object, unlike a Unix socket's.
pub type IpcServerPort = NdjsonPort<ReadHalf<NamedPipeServer>, WriteHalf<NamedPipeServer>>;

/// Named pipes live in a flat namespace spelled with backslashes; forward
/// slashes are not equivalent (local-socket.md, Addresses).
pub(super) fn address_for(name: &str) -> PathBuf {
    PathBuf::from(format!(r"\\.\pipe\{name}"))
}

/// The half of an accepted connection that its port writes through.
pub(super) type ServerWriter = WriteHalf<NamedPipeServer>;

/// The named pipe behind an [`IpcListener`](super::IpcListener).
#[derive(Debug)]
pub(super) struct Acceptor {
    /// The instance waiting for the next client. A named pipe serves one
    /// client per instance, so accepting means handing this one over and
    /// creating the next.
    idle: NamedPipeServer,
    /// The address every further instance is created on.
    path: PathBuf,
}

impl Acceptor {
    pub(super) async fn bind(path: &Path) -> io::Result<Self> {
        Ok(Self {
            idle: security::create_owner_only_instance(path, true)?,
            path: path.to_path_buf(),
        })
    }

    /// The next client. Cancel-safe: its one await is the connect itself, and
    /// `idle` is replaced only after it.
    pub(super) async fn accept(
        &mut self,
    ) -> io::Result<(ReadHalf<NamedPipeServer>, ServerWriter, PeerIdentity)> {
        self.idle.connect().await?;
        // The next client needs an instance of its own, created with the same
        // restriction as the first: a second instance created without one
        // would publish an address anybody could answer on.
        let next = match security::create_owner_only_instance(&self.path, false) {
            Ok(next) => next,
            Err(error) => {
                // A client is already connected to the idle instance. Left
                // alone it would be neither served nor told, and the next
                // `accept` would hand it out as a fresh arrival, because
                // `connect` on an already-connected instance succeeds.
                let _ = self.idle.disconnect();
                return Err(error);
            }
        };
        let connected = std::mem::replace(&mut self.idle, next);
        let identity = PeerIdentity {
            process_id: security::client_process_id(&connected),
            user: None,
        };
        let (reader, writer) = tokio::io::split(connected);
        Ok((reader, writer, identity))
    }

    /// Stops accepting. A pipe's name goes with its last instance.
    pub(super) fn close(self, _path: PathBuf) -> IpcCloseOutcome {
        drop(self.idle);
        IpcCloseOutcome::NoFilesystemPath
    }
}

/// Connects to a named pipe and returns the port for that connection.
///
/// Every instance being busy is not a refusal: the dialler waits for one to
/// free up, bounded by `deadline` like every other way an attempt can stall.
///
/// # Errors
///
/// [`ConnectError::Io`] with the operating system's own error when the pipe
/// does not exist, and [`ConnectError::TimedOut`]/[`ConnectError::Cancelled`]
/// when `deadline` abandoned the attempt.
pub async fn connect_ipc(
    path: impl AsRef<Path>,
    deadline: &ConnectDeadline,
) -> Result<IpcPort, ConnectError> {
    let path = path.as_ref();
    let target = path.display().to_string();
    let client = connect_within(&target, deadline, async {
        loop {
            match ClientOptions::new().open(path) {
                Ok(client) => return Ok(client),
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(BUSY_RETRY).await;
                }
                Err(error) => return Err(ConnectError::Io(error)),
            }
        }
    })
    .await?;

    let (reader, writer) = tokio::io::split(client);
    Ok(NdjsonPort::new(reader, writer))
}

/// Addresses for this module's tests and the shared ones in `ipc.rs`.
#[cfg(test)]
pub(super) mod test_address {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ADDRESS: AtomicU64 = AtomicU64::new(0);

    /// A pipe name no other test, and no other run, is using.
    pub(in super::super) struct Address(PathBuf);

    impl Address {
        pub(in super::super) fn new() -> Self {
            let unique = NEXT_ADDRESS.fetch_add(1, Ordering::Relaxed);
            let process = std::process::id();
            Self(PathBuf::from(format!(
                r"\\.\pipe\mango-ipc-{process}-{unique}"
            )))
        }

        pub(in super::super) fn path(&self) -> PathBuf {
            self.0.clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::listen_ipc;
    use super::test_address::Address;
    use super::{ConnectDeadline, connect_ipc};
    use crate::frame::Frame;
    use crate::port::{Inbound, Port, PortRx, PortTx};
    use crate::transports::deadline::ConnectError;
    use std::io;
    use std::time::Duration;

    #[tokio::test]
    async fn the_owner_can_open_the_pipe_it_created() {
        // The whole point of the descriptor: narrow enough to exclude every
        // other account, wide enough that this one still gets through. A
        // descriptor that admitted nobody would fail exactly here.
        let path = Address::new().path();
        let mut listener = listen_ipc(&path).await.expect("the address is free");

        let dial = tokio::spawn({
            let path = path.clone();
            async move { connect_ipc(path, &ConnectDeadline::default()).await }
        });
        let (accepted, identity) = listener.accept().await.expect("a client arrives");
        let dialled = dial
            .await
            .expect("the dial task runs")
            .expect("it connects");

        assert_eq!(
            identity.process_id,
            Some(std::process::id()),
            "the pipe names the process that opened it"
        );

        let (mut dialled_tx, _dialled_rx) = dialled.split();
        let (_accepted_tx, mut accepted_rx) = accepted.split();
        dialled_tx.send(Frame::Ping).await;
        assert_eq!(accepted_rx.recv().await, Some(Inbound::Frame(Frame::Ping)));
        listener.close().await;
    }

    #[tokio::test]
    async fn listener_release_frees_the_pipe_with_the_terminal_reader_retained() {
        let path = Address::new().path();
        let mut listener = listen_ipc(&path).await.expect("the address is free");
        let client = connect_ipc(&path, &ConnectDeadline::default())
            .await
            .expect("the client connects");
        let (accepted, _) = listener.accept().await.expect("the listener accepts");
        let (_accepted_tx, mut accepted_rx) = accepted.split();
        let (_client_tx, mut client_rx) = client.split();

        let (outcome, local, peer) = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(listener.close(), accepted_rx.recv(), client_rx.recv())
        })
        .await
        .expect("both sides receive listener release");
        assert_eq!(outcome, super::super::IpcCloseOutcome::NoFilesystemPath);
        assert!(matches!(
            local,
            Some(Inbound::Closed(crate::port::PortClosure::Closed {
                code: Some(crate::close::close_codes::RELEASED),
                ..
            }))
        ));
        assert!(matches!(
            peer,
            Some(Inbound::Frame(Frame::Close(close))) if close.code == crate::close::close_codes::RELEASED
        ));

        let rebound = listen_ipc(&path)
            .await
            .expect("the terminal reader no longer owns the named pipe");
        assert_eq!(accepted_rx.recv().await, None);
        rebound.close().await;
    }

    #[tokio::test]
    async fn a_second_listener_on_the_same_address_is_refused() {
        let path = Address::new().path();
        let first = listen_ipc(&path).await.expect("the address is free");

        let error = listen_ipc(&path)
            .await
            .expect_err("the address is already served");

        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        first.close().await;
    }

    #[tokio::test]
    async fn dialling_an_address_with_no_listener_reports_the_system_error() {
        let error = connect_ipc(Address::new().path(), &ConnectDeadline::default())
            .await
            .expect_err("nothing is listening");
        assert!(
            matches!(error, ConnectError::Io(_)),
            "expected an operating system error, got {error:?}"
        );
    }
}
