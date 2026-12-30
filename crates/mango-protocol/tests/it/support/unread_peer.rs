//! A byte peer that says hello and then never reads what it is sent.

use mango_protocol::Frame;
use mango_protocol::transports::ndjson::NdjsonPort;
use tokio::io::{AsyncWriteExt, DuplexStream, ReadHalf, WriteHalf, duplex};

/// How much of a write the pipe takes before its sender blocks: room for a
/// `hello`, and for nothing much larger.
const PIPE_BYTES: usize = 1024;

/// The far end of a pipe whose reader hung. Everything past [`PIPE_BYTES`]
/// blocks its sender for as long as this value is held; dropping it breaks the
/// pipe instead.
pub struct UnreadPeer {
    stream: DuplexStream,
}

impl UnreadPeer {
    /// The peer, and the port a session under test opens over.
    pub fn new() -> (
        Self,
        NdjsonPort<ReadHalf<DuplexStream>, WriteHalf<DuplexStream>>,
    ) {
        let (ours, stream) = duplex(PIPE_BYTES);
        let (reader, writer) = tokio::io::split(ours);
        (Self { stream }, NdjsonPort::new(reader, writer))
    }

    /// Writes one frame to the session under test.
    pub async fn send(&mut self, frame: &Frame) {
        let mut line = serde_json::to_vec(frame).expect("a test frame encodes");
        line.push(b'\n');
        self.stream
            .write_all(&line)
            .await
            .expect("the session under test reads its half");
    }
}
