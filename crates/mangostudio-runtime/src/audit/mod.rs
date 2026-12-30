//! Recording every call's outcome to `audit.log`, for real.
//!
//! One JSON line per call, size-bounded rotation, a bounded in-memory buffer
//! for a line a write could not yet land, and a sidecar `.error` file naming the last write failure.
//!
//! Entries carry no `params`; [`crate::ports::audit`]'s module docs give the
//! reason.

use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use mangostudio_runtime_contract::schemas::{RuntimeHomeDocument, validate_runtime_home};
use serde_json::{Map, Value, json};

use crate::ports::audit::{Audit, AuditEntry, Outcome, lock};
use crate::ports::wall_clock::{WallClock, format_iso8601_millis};
use crate::runtime_home::atomic::{Rename, RenameRetryPolicy, StdRename, rename_with_retry};
use crate::runtime_home::lock::{LockPolicy, with_slot_lock};
use crate::runtime_home::owner_only::{
    close_to_other_accounts, create_private_dir_all, private_file_options,
};

/// Written before any hub has identified itself.
const UNIDENTIFIED_HUB: &str = "unidentified hub";

/// Rotate once the active file would exceed one megabyte.
const DEFAULT_MAX_BYTES: u64 = 1_048_576;

/// Keep the active file plus this many rotated generations.
const DEFAULT_MAX_FILES: u32 = 3;

/// A line this sink could not yet write is held in memory up to this many
/// entries; beyond it, the oldest buffered line is dropped rather than
/// growing without bound.
///
/// The bound covers the queue (`State::buffered`), the only place a line
/// waits. The one line a drain has popped and is writing is owned by the
/// writer, outside the queue, so peak ownership is this many queued lines
/// plus that one in-flight line. If that write fails, the line is the oldest
/// record and goes back to the front only while the queue has room; a queue
/// refilled to the cap by producers in the meantime has no room, so the
/// line is dropped and counted, never retained past the cap.
const MAX_BUFFERED_RECORDS: usize = 1_024;

/// Methods whose successful calls are per-interaction rather than
/// per-operation. A terminal sends one `terminal.write` per keystroke and one `terminal.ack`
/// per output window, so recording their successes would rotate the whole
/// retention window (`DEFAULT_MAX_BYTES` x `DEFAULT_MAX_FILES`) away in
/// hours and put keystroke timing on disk. `terminal.open`, `.attach`,
/// `.detach` and `.close` are the operations, and they stay.
const HIGH_FREQUENCY_METHODS: [&str; 3] = ["terminal.write", "terminal.ack", "terminal.resize"];

/// Whether one call earns a line. A denial or a failure always does; only
/// the successful high-frequency legs are dropped.
///
/// Usage: `should_record("terminal.write", Outcome::Ok)` is `false`.
fn should_record(method: &str, outcome: Outcome) -> bool {
    !matches!(outcome, Outcome::Ok) || !HIGH_FREQUENCY_METHODS.contains(&method)
}

/// Who a recorded call's hub was, once its handshake identifies it. Mirrors
/// TypeScript's `HubIdentity`.
#[derive(Debug, Clone)]
pub struct HubIdentity {
    /// The account name a transport (ssh, an OS account) attributes the hub to.
    pub user: String,
    /// The host a transport attributes the hub to.
    pub host: String,
}

/// `HubIdentitySchema`'s `maxLength` on both fields, counted the way
/// TypeBox counts a string's length: in UTF-16 code units.
const HUB_IDENTITY_FIELD_MAX: usize = 255;

impl HubIdentity {
    /// The hub's identity from its `hello.capabilities`, validated rather
    /// than trusted: `capabilities.hub` must be exactly `{ host, user }`,
    /// both non-empty strings of at most 255 characters, as the shared
    /// `HubIdentitySchema` requires. Anything else is `None`, so an audit
    /// line never names a host taken from an unvalidated field.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime::audit::HubIdentity;
    ///
    /// let capabilities = serde_json::json!({ "hub": { "user": "bob", "host": "desk" } });
    /// let hub = HubIdentity::from_capabilities(capabilities.as_object().unwrap()).unwrap();
    /// assert_eq!((hub.user.as_str(), hub.host.as_str()), ("bob", "desk"));
    /// ```
    #[must_use]
    pub fn from_capabilities(capabilities: &Map<String, Value>) -> Option<Self> {
        let hub = capabilities.get("hub")?.as_object()?;
        if hub.len() != 2 {
            return None;
        }
        let field = |name: &str| -> Option<String> {
            let value = hub.get(name)?.as_str()?;
            let length = value.encode_utf16().count();
            (1..=HUB_IDENTITY_FIELD_MAX)
                .contains(&length)
                .then(|| value.to_string())
        };
        Some(Self {
            user: field("user")?,
            host: field("host")?,
        })
    }

    fn label(&self) -> String {
        format!("{}@{}", self.user, self.host)
    }
}

fn outcome_str(outcome: Outcome) -> &'static str {
    match outcome {
        Outcome::Ok => "ok",
        Outcome::Denied => "denied",
        Outcome::Error => "error",
    }
}

/// Where one buffered line lands on disk. [`FileAudit`] holds one per
/// instance so a test can pause or fail the write; production always uses
/// [`DiskAppend`].
trait AppendLine: Send + Sync {
    /// Writes `line` for `audit`, with `audit.write_lock` already held.
    ///
    /// Usage: `DiskAppend.append(&audit, "{\"ts\":...}")` appends one line to
    /// `audit`'s log, rotating first when the file would pass `max_bytes`.
    fn append(&self, audit: &FileAudit, line: &str) -> std::io::Result<()>;
}

/// The real filesystem append: [`FileAudit::append_line_locked`].
struct DiskAppend;

impl AppendLine for DiskAppend {
    fn append(&self, audit: &FileAudit, line: &str) -> std::io::Result<()> {
        audit.append_line_locked(line)
    }
}

struct State {
    hub_label: String,
    buffered: VecDeque<String>,
    dropped: usize,
    error_maybe_present: bool,
    old_files_closed: bool,
}

impl State {
    /// Puts back the line a failed append took out of the queue's front.
    ///
    /// `line` is the oldest record. While it was in flight, producers kept
    /// enqueuing, so the queue may already be at [`MAX_BUFFERED_RECORDS`]; in
    /// that case the oldest-first drop rule applies to `line` itself, and it
    /// is dropped and counted instead of pushing the queue past its cap.
    ///
    /// Usage: with a full queue, `state.reinsert_oldest(line)` leaves the
    /// queue as it was and raises `state.dropped` by one.
    fn reinsert_oldest(&mut self, line: String) {
        if self.buffered.len() >= MAX_BUFFERED_RECORDS {
            self.dropped += 1;
            return;
        }
        self.buffered.push_front(line);
    }
}

/// Records every call's outcome (bar a successful keystroke-rate terminal
/// leg, see `should_record`) as one JSON line per call in `audit.log`,
/// under `slot`'s runtime-home directory.
///
/// # Example
///
/// ```
/// use mangostudio_runtime::audit::FileAudit;
/// use mangostudio_runtime::ports::audit::{Audit, AuditEntry, Outcome};
/// use mangostudio_runtime::ports::wall_clock::SystemWallClock;
/// use std::sync::Arc;
/// use std::time::Duration;
///
/// # #[tokio::main(flavor = "current_thread")]
/// # async fn main() {
/// let dir = std::env::temp_dir().join("mango-file-audit-doctest");
/// std::fs::create_dir_all(&dir).unwrap();
/// let audit = FileAudit::new(dir.join("audit.log"), Arc::new(SystemWallClock));
/// audit
///     .record(AuditEntry {
///         method: "runtime.health".to_string(),
///         outcome: Outcome::Ok,
///         duration: Duration::from_millis(5),
///         capability: None,
///         code: None,
///     })
///     .await;
/// let contents = std::fs::read_to_string(dir.join("audit.log")).unwrap();
/// assert!(contents.contains("\"method\":\"runtime.health\""));
/// # std::fs::remove_dir_all(&dir).unwrap();
/// # }
/// ```
#[derive(Clone)]
pub struct FileAudit {
    path: PathBuf,
    error_path: PathBuf,
    max_bytes: u64,
    max_files: u32,
    wall_clock: Arc<dyn WallClock>,
    append: Arc<dyn AppendLine>,
    state: Arc<Mutex<State>>,
    /// Serialises `append_line_locked`'s read-size, maybe-rotate, then-write
    /// sequence, kept separate from `state`: two `record` calls dispatched
    /// as concurrent tasks (mango_protocol's `JoinSet`, not TypeScript's
    /// single-threaded event loop) can both read the file's current length
    /// near the rotation threshold and both decide to rotate, racing each
    /// other's rename of `audit.log` to `audit.log.1` — one generation is
    /// lost, and lines can land in whichever file wins. A dedicated lock
    /// for just this sequence means a hub-label update (`set_hub`) never
    /// has to wait on that I/O, which sharing `state`'s own lock would
    /// force.
    write_lock: Arc<Mutex<()>>,
    /// Only one drain from this sink may occupy the process-wide blocking
    /// pool. The guard moves into the blocking closure, so cancellation of
    /// a waiter cannot free the gate while that drain is still running.
    drain_gate: Arc<tokio::sync::Mutex<()>>,
}

impl FileAudit {
    /// Builds a sink writing to `path`, timestamping every line with
    /// `wall_clock`. Starts with no hub identified — see
    /// [`FileAudit::set_hub`].
    #[must_use]
    pub fn new(path: PathBuf, wall_clock: Arc<dyn WallClock>) -> Self {
        let mut error_path = path.clone().into_os_string();
        error_path.push(".error");
        Self {
            path,
            error_path: PathBuf::from(error_path),
            max_bytes: DEFAULT_MAX_BYTES,
            max_files: DEFAULT_MAX_FILES,
            wall_clock,
            append: Arc::new(DiskAppend),
            state: Arc::new(Mutex::new(State {
                hub_label: UNIDENTIFIED_HUB.to_string(),
                buffered: VecDeque::new(),
                dropped: 0,
                // A previous process may have left a sidecar. The first
                // successful drain checks once without doing I/O in `new`.
                error_maybe_present: true,
                old_files_closed: false,
            })),
            write_lock: Arc::new(Mutex::new(())),
            drain_gate: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// Overrides the rotation threshold and generation count this build
    /// otherwise defaults to — for a test that needs rotation to trigger
    /// without writing a megabyte of lines first.
    #[must_use]
    pub fn with_rotation(mut self, max_bytes: u64, max_files: u32) -> Self {
        self.max_bytes = max_bytes;
        self.max_files = max_files.max(1);
        self
    }

    /// Replaces the disk append with `append`, for a test that needs to
    /// pause or fail a write.
    #[cfg(test)]
    fn with_append(mut self, append: Arc<dyn AppendLine>) -> Self {
        self.append = append;
        self
    }

    /// Names every subsequent line's `hub` field, once a handshake
    /// identifies the peer. `None` reverts to `"unidentified hub"`.
    pub fn set_hub(&self, hub: Option<HubIdentity>) {
        lock(&self.state).hub_label =
            hub.map_or_else(|| UNIDENTIFIED_HUB.to_string(), |hub| hub.label());
    }

    /// Drains every currently buffered line, retrying its write. A line that still cannot
    /// be written is put back (in order) while the buffer has room, and
    /// reported via the sidecar error file. If producers refilled the
    /// buffer to its cap meanwhile, that oldest line is dropped instead and
    /// counted in the sidecar's dropped total.
    ///
    /// # Example
    ///
    /// ```
    /// use mangostudio_runtime::audit::FileAudit;
    /// use mangostudio_runtime::ports::wall_clock::SystemWallClock;
    /// use std::sync::Arc;
    ///
    /// # #[tokio::main(flavor = "current_thread")]
    /// # async fn main() {
    /// let audit = FileAudit::new(std::env::temp_dir().join("mango-audit-close.log"), Arc::new(SystemWallClock));
    /// audit.close().await;
    /// # }
    /// ```
    pub async fn close(&self) {
        self.drain().await;
    }

    async fn drain(&self) {
        let gate = Arc::clone(&self.drain_gate).lock_owned().await;
        let writer = self.clone();
        crate::blocking::run_blocking(move || {
            let _gate = gate;
            writer.drain_buffer();
        })
        .await;
    }

    fn generation_path(&self, index: u32) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(format!(".{index}"));
        PathBuf::from(name)
    }

    /// Older versions made the log readable for everybody. Once per sink, before its first line.
    fn close_old_files(&self) {
        if std::mem::replace(&mut lock(&self.state).old_files_closed, true) {
            return;
        }
        close_to_other_accounts(&self.path);
        for index in 1..=self.max_files {
            close_to_other_accounts(&self.generation_path(index));
        }
    }

    fn rotate(&self) -> std::io::Result<()> {
        self.rotate_with(&StdRename)
    }

    fn rotate_with(&self, rename: &impl Rename) -> std::io::Result<()> {
        let retry = RenameRetryPolicy::default();
        let oldest = self.generation_path(self.max_files);
        let _ = std::fs::remove_file(&oldest);
        for index in (1..self.max_files).rev() {
            let from = self.generation_path(index);
            if from.exists() {
                rename_with_retry(rename, &from, &self.generation_path(index + 1), &retry)?;
            }
        }
        if self.path.exists() {
            rename_with_retry(rename, &self.path, &self.generation_path(1), &retry)?;
        }
        Ok(())
    }

    /// The read-size, maybe-rotate, then-write sequence itself, assuming
    /// `write_lock` is already held — [`DiskAppend`], reached only through
    /// [`FileAudit::drain_buffer`], is the sole caller, and `drain_buffer`
    /// takes `write_lock` itself before calling in; nothing here takes it
    /// again, or draining a batch would deadlock against its own outer lock. See `write_lock`'s own doc comment for
    /// why a partial hold (or none at all) lets two concurrent callers both
    /// decide to rotate from the same stale length.
    fn append_line_locked(&self, line: &str) -> std::io::Result<()> {
        // Mirrors `writeBatch`'s own `mkdir(dirname(path), { recursive:
        // true })`: a slot whose runtime-home directory does not exist yet
        // would otherwise fail every write with `ENOENT`, buffer forever,
        // hit the `MAX_BUFFERED_RECORDS` cap, and never manage to write
        // even the sidecar `.error` file explaining why — a silent no-op
        // audit log instead of a directory that gets created on demand.
        if let Some(parent) = self.path.parent() {
            create_private_dir_all(parent)?;
        }
        self.close_old_files();
        let incoming_len = (line.len() + 1) as u64;
        let is_full = || {
            let current_len = std::fs::metadata(&self.path)
                .map(|meta| meta.len())
                .unwrap_or(0);
            current_len > 0 && current_len + incoming_len > self.max_bytes
        };
        if is_full() {
            // Other sinks, in this process or another, append to the same file and hold their own
            // `write_lock`. Whoever gets the file lock second finds the log already rotated.
            let mut lock_path = self.path.clone().into_os_string();
            lock_path.push(".lock");
            with_slot_lock(lock_path.as_ref(), &LockPolicy::default(), || {
                if is_full() { self.rotate() } else { Ok(()) }
            })
            .map_err(std::io::Error::other)??;
        }
        use std::io::Write as _;
        let mut file = private_file_options().append(true).open(&self.path)?;
        // One write: the system appends each write whole, but another sink's record can land
        // between two of them.
        file.write_all(format!("{line}\n").as_bytes())
    }

    fn set_error(&self, message: &str) {
        // Even a failed write may have created a partial sidecar.
        lock(&self.state).error_maybe_present = true;
        use std::io::Write as _;
        let _ = private_file_options()
            .write(true)
            .truncate(true)
            .open(&self.error_path)
            .and_then(|mut file| file.write_all(format!("{message}\n").as_bytes()));
    }

    fn clear_error(&self) {
        if !lock(&self.state).error_maybe_present {
            return;
        }
        match std::fs::remove_file(&self.error_path) {
            Ok(()) => lock(&self.state).error_maybe_present = false,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                lock(&self.state).error_maybe_present = false;
            }
            Err(_) => {}
        }
    }

    /// Buffers `line` (dropping the oldest buffered line past
    /// [`MAX_BUFFERED_RECORDS`]) and attempts to drain the whole buffer,
    /// oldest first. `line` always goes through the buffer, even when it
    /// could be written immediately: writing it straight to disk first and
    /// only *then* draining whatever was already buffered — the previous
    /// shape here — let a brand-new line land ahead of an older one still
    /// waiting its turn, reordering the file `drain_buffer`'s own doc
    /// promises never happens.
    fn enqueue(&self, line: String) {
        let mut state = lock(&self.state);
        state.buffered.push_back(line);
        if state.buffered.len() > MAX_BUFFERED_RECORDS {
            state.buffered.pop_front();
            state.dropped += 1;
        }
    }

    #[cfg(test)]
    fn write_or_buffer(&self, line: String) {
        self.enqueue(line);
        self.drain_buffer();
    }

    /// Retries every currently buffered line, oldest first, stopping at the
    /// first one that still fails. That line goes back to the front, so
    /// ordering is preserved for the next attempt, while the queue has
    /// room; if producers refilled the queue to [`MAX_BUFFERED_RECORDS`]
    /// during the write, it is the oldest record and is dropped and
    /// counted instead (see `State::reinsert_oldest`). Holds `write_lock` for the whole
    /// drain rather than re-acquiring it one line at a time: two `record`
    /// calls each buffering their own line and then racing to drain used
    /// to let each drain snapshot a different, disjoint slice of
    /// `state.buffered` and then interleave their writes in whatever order
    /// the two drains happened to acquire the per-line lock, not the order
    /// the lines were buffered in. Popping from the front of the shared
    /// queue one at a time — instead of collecting a snapshot first — means
    /// a line another thread buffers while this drain is already running
    /// still gets picked up by this same drain; that thread's own call to
    /// `drain_buffer` then simply finds an empty queue once it gets its
    /// turn at `write_lock`, and returns immediately.
    fn drain_buffer(&self) {
        let _write_guard = lock(&self.write_lock);
        loop {
            let Some(line) = lock(&self.state).buffered.pop_front() else {
                self.clear_error();
                return;
            };
            if let Err(error) = self.append.append(self, &line) {
                let dropped = {
                    let mut state = lock(&self.state);
                    state.reinsert_oldest(line);
                    state.dropped
                };
                let suffix = if dropped > 0 {
                    format!(" ({dropped} record(s) dropped)")
                } else {
                    String::new()
                };
                self.set_error(&format!("{error}{suffix}"));
                return;
            }
        }
    }

    fn build_line(&self, entry: &AuditEntry, hub_label: &str) -> String {
        let mut object = Map::new();
        object.insert(
            "ts".to_string(),
            Value::String(format_iso8601_millis(self.wall_clock.now())),
        );
        object.insert("method".to_string(), Value::String(entry.method.clone()));
        object.insert("hub".to_string(), Value::String(hub_label.to_string()));
        object.insert(
            "outcome".to_string(),
            Value::String(outcome_str(entry.outcome).to_string()),
        );
        // Rounded to a whole millisecond, as an integer: every line an older
        // runtime wrote to the same `audit.log` holds a whole number, and
        // `serde_json` would write a float `5.0` as `5.0`, not `5`.
        object.insert(
            "durationMs".to_string(),
            json!((entry.duration.as_secs_f64() * 1000.0).round() as u64),
        );
        if let Some(capability) = &entry.capability {
            object.insert("capability".to_string(), Value::String(capability.clone()));
        }
        if let Some(code) = &entry.code {
            object.insert("code".to_string(), Value::String(code.clone()));
        }
        let value = Value::Object(object);
        debug_assert!(
            validate_runtime_home(RuntimeHomeDocument::AuditRecord, &value).is_ok(),
            "a line this sink builds must always match the schema it also validates against"
        );
        serde_json::to_string(&value)
            .expect("a plain object of strings and numbers always serialises")
    }
}

impl Audit for FileAudit {
    fn record<'a>(&'a self, entry: AuditEntry) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if !should_record(&entry.method, entry.outcome) {
                return;
            }
            let hub_label = lock(&self.state).hub_label.clone();
            let line = self.build_line(&entry, &hub_label);
            self.enqueue(line);
            self.drain().await;
        })
    }

    fn identify_hub(&self, capabilities: &Map<String, Value>) {
        self.set_hub(HubIdentity::from_capabilities(capabilities));
    }
}

#[cfg(test)]
mod tests {
    use std::io;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use serde_json::{Value, json};

    use super::{AppendLine, FileAudit, HubIdentity, MAX_BUFFERED_RECORDS};
    use crate::ports::audit::{Audit, AuditEntry, Outcome, lock};
    use crate::ports::wall_clock::FixedWallClock;
    use crate::runtime_home::atomic::Rename;
    use crate::test_support::{ScratchDir, scratch_dir};

    /// What the first line [`PausedAppend`] sees ends in.
    #[derive(Clone, Copy)]
    enum PausedOutcome {
        Fail,
        Land,
    }

    /// A per-instance append fake. Its first call reports the line it was
    /// handed on `entered`, then blocks until `release` is signalled, so a
    /// test holds one append in flight while producers enqueue; it then fails
    /// or lands per `outcome`. Later calls skip the pause and follow
    /// `outcome` at once, and every landed line is kept in `landed`, in
    /// write order. Like the real append, it requires the caller to hold
    /// `audit.write_lock` and panics naming that contract otherwise.
    struct PausedAppend {
        entered: Sender<String>,
        release: Mutex<Receiver<()>>,
        outcome: PausedOutcome,
        calls: AtomicUsize,
        landed: Mutex<Vec<String>>,
    }

    impl AppendLine for PausedAppend {
        fn append(&self, audit: &FileAudit, line: &str) -> io::Result<()> {
            assert!(
                matches!(
                    audit.write_lock.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                ),
                "expected AppendLine::append to run with write_lock held | received: write_lock free for line {line:?}"
            );
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                self.entered.send(line.to_string()).unwrap();
                lock(&self.release)
                    .recv_timeout(Duration::from_secs(5))
                    .expect("expected the test to release the paused append within 5s");
            }
            match self.outcome {
                PausedOutcome::Fail => Err(io::Error::other("PausedAppend: injected failure")),
                PausedOutcome::Land => {
                    lock(&self.landed).push(line.to_string());
                    Ok(())
                }
            }
        }
    }

    /// A [`FileAudit`] wired to a [`PausedAppend`], plus the test's ends of
    /// its channels.
    struct PausedAudit {
        audit: Arc<FileAudit>,
        append: Arc<PausedAppend>,
        entered: Receiver<String>,
        release: Sender<()>,
        dir: ScratchDir,
    }

    fn paused_audit(name: &str, outcome: PausedOutcome) -> PausedAudit {
        let dir = scratch_dir(name);
        let (entered_tx, entered) = channel();
        let (release, release_rx) = channel();
        let append = Arc::new(PausedAppend {
            entered: entered_tx,
            release: Mutex::new(release_rx),
            outcome,
            calls: AtomicUsize::new(0),
            landed: Mutex::new(Vec::new()),
        });
        let audit = Arc::new(
            FileAudit::new(
                dir.join("audit.log"),
                Arc::new(FixedWallClock::new(SystemTime::now())),
            )
            .with_append(Arc::clone(&append) as Arc<dyn AppendLine>),
        );
        PausedAudit {
            audit,
            append,
            entered,
            release,
            dir,
        }
    }

    /// Fills the queue to `MAX_BUFFERED_RECORDS` (`record-0` oldest), parks
    /// a drain inside the paused append of `record-0`, lets `enqueue_during`
    /// producers each add `newest-<n>`, then releases the append and waits
    /// for the drain to finish.
    fn race_producers_against_paused_append(
        name: &str,
        outcome: PausedOutcome,
        enqueue_during: usize,
    ) -> PausedAudit {
        let paused = paused_audit(name, outcome);
        for index in 0..MAX_BUFFERED_RECORDS {
            paused.audit.enqueue(format!("record-{index}"));
        }
        let draining = Arc::clone(&paused.audit);
        let worker = std::thread::spawn(move || draining.drain_buffer());
        let in_flight = paused
            .entered
            .recv_timeout(Duration::from_secs(5))
            .expect("expected the drain to enter the paused append within 5s");
        assert_eq!(in_flight, "record-0", "expected the oldest line in flight");
        for index in 0..enqueue_during {
            paused.audit.enqueue(format!("newest-{index}"));
        }
        paused.release.send(()).unwrap();
        worker.join().unwrap();
        paused
    }

    fn retained(audit: &FileAudit) -> (Vec<String>, usize) {
        let state = lock(&audit.state);
        (state.buffered.iter().cloned().collect(), state.dropped)
    }

    fn assert_retained_within_cap(retained: &[String]) {
        assert!(
            retained.len() <= MAX_BUFFERED_RECORDS,
            "expected retained <= {MAX_BUFFERED_RECORDS} | received: {}",
            retained.len()
        );
    }

    #[test]
    fn a_failed_append_racing_an_enqueue_keeps_the_buffer_within_its_cap() {
        let race = race_producers_against_paused_append("cap-one-enqueue", PausedOutcome::Fail, 1);

        let (queue, dropped) = retained(&race.audit);
        assert_retained_within_cap(&queue);
        assert!(
            dropped == 1,
            "expected dropped: 1 (the in-flight oldest record) | received: {dropped}"
        );
        assert!(
            queue.first().map(String::as_str) == Some("record-1")
                && queue.last().map(String::as_str) == Some("newest-0"),
            "expected oldest survivor record-1 and newest newest-0 | received: {:?} .. {:?}",
            queue.first(),
            queue.last()
        );
        let sidecar = std::fs::read_to_string(race.dir.join("audit.log.error")).unwrap();
        assert!(
            sidecar.contains("(1 record(s) dropped)"),
            "expected sidecar containing: (1 record(s) dropped) | received: {sidecar:?}"
        );
    }

    #[test]
    fn a_failed_append_racing_two_enqueues_drops_exactly_the_two_oldest_records() {
        let race = race_producers_against_paused_append("cap-two-enqueues", PausedOutcome::Fail, 2);

        let (queue, dropped) = retained(&race.audit);
        assert_retained_within_cap(&queue);
        assert!(
            dropped == 2,
            "expected dropped: 2 (record-0 and record-1) | received: {dropped}"
        );
        assert!(
            queue.first().map(String::as_str) == Some("record-2")
                && queue.last().map(String::as_str) == Some("newest-1"),
            "expected oldest survivor record-2 and newest newest-1 | received: {:?} .. {:?}",
            queue.first(),
            queue.last()
        );
    }

    #[test]
    fn an_append_that_lands_while_producers_enqueue_drops_nothing() {
        let race = race_producers_against_paused_append("cap-landed", PausedOutcome::Land, 1);

        let (queue, dropped) = retained(&race.audit);
        assert!(
            queue.is_empty() && dropped == 0,
            "expected an empty queue and dropped: 0 | received: {} queued, dropped: {dropped}",
            queue.len()
        );
        let landed = lock(&race.append.landed);
        let expected: Vec<String> = (0..MAX_BUFFERED_RECORDS)
            .map(|index| format!("record-{index}"))
            .chain(["newest-0".to_string()])
            .collect();
        assert!(
            *landed == expected,
            "expected every record landed oldest first ({} records) | received: {} records, first {:?}, last {:?}",
            expected.len(),
            landed.len(),
            landed.first(),
            landed.last()
        );
    }

    #[test]
    fn a_failed_append_with_room_in_the_queue_puts_its_line_back_in_front() {
        let paused = paused_audit("cap-room", PausedOutcome::Fail);
        for index in 0..3 {
            paused.audit.enqueue(format!("record-{index}"));
        }
        paused.release.send(()).unwrap();

        paused.audit.drain_buffer();

        let (queue, dropped) = retained(&paused.audit);
        assert!(
            queue == ["record-0", "record-1", "record-2"] && dropped == 0,
            "expected [record-0, record-1, record-2] and dropped: 0 | received: {queue:?}, dropped: {dropped}"
        );
    }

    struct SharingViolationOnce {
        attempts: AtomicUsize,
    }

    impl Rename for SharingViolationOnce {
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(io::Error::from_raw_os_error(32));
            }
            std::fs::rename(from, to)
        }
    }

    fn entry(method: &str, outcome: Outcome) -> AuditEntry {
        AuditEntry {
            method: method.to_string(),
            outcome,
            duration: Duration::from_millis(12),
            capability: None,
            code: None,
        }
    }

    fn read_lines(path: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_blocked_audit_write_does_not_block_the_executor() {
        let dir = scratch_dir("off-executor");
        let audit = Arc::new(FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        ));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let held = {
            let audit = Arc::clone(&audit);
            std::thread::spawn(move || {
                let _write_guard = lock(&audit.write_lock);
                ready_tx.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(250));
            })
        };
        ready_rx.recv().unwrap();
        let pending = tokio::spawn({
            let audit = Arc::clone(&audit);
            async move { audit.record(entry("runtime.health", Outcome::Ok)).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !pending.is_finished(),
            "the executor must advance before the blocked audit write finishes"
        );
        pending.await.unwrap();
        held.join().unwrap();
    }

    #[tokio::test]
    async fn close_flushes_a_record_whose_waiter_was_cancelled() {
        let dir = scratch_dir("cancelled-waiter");
        let path = dir.join("audit.log");
        let audit = Arc::new(FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        ));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let held = {
            let audit = Arc::clone(&audit);
            std::thread::spawn(move || {
                let _write_guard = lock(&audit.write_lock);
                ready_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })
        };
        ready_rx.recv().unwrap();
        let pending = tokio::spawn({
            let audit = Arc::clone(&audit);
            async move { audit.record(entry("CANCELLED_WAITER", Outcome::Ok)).await }
        });
        for _ in 0..100 {
            if !lock(&audit.state).buffered.is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(lock(&audit.state).buffered.len(), 1);
        pending.abort();
        let _ = pending.await;
        release_tx.send(()).unwrap();
        held.join().unwrap();

        audit.close().await;

        let lines = read_lines(&path);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["method"], "CANCELLED_WAITER");
    }

    #[tokio::test]
    async fn a_recorded_line_matches_the_runtime_home_audit_record_schema() {
        let dir = scratch_dir("schema-valid");
        let clock = Arc::new(FixedWallClock::new(
            UNIX_EPOCH + Duration::from_secs(1_700_000_000),
        ));
        let audit = FileAudit::new(dir.join("audit.log"), clock);
        audit
            .record(AuditEntry {
                method: "terminal.list".to_string(),
                outcome: Outcome::Denied,
                duration: Duration::from_millis(3),
                capability: Some("shell".to_string()),
                code: Some("DENIED".to_string()),
            })
            .await;

        let lines = read_lines(&dir.join("audit.log"));
        assert_eq!(lines.len(), 1);
        let line = &lines[0];
        assert_eq!(line["method"], "terminal.list");
        assert_eq!(line["outcome"], "denied");
        assert_eq!(line["capability"], "shell");
        assert_eq!(line["code"], "DENIED");
        assert_eq!(line["hub"], "unidentified hub");
        assert!(line["ts"].as_str().unwrap().ends_with('Z'));
        assert!(
            mangostudio_runtime_contract::schemas::validate_runtime_home(
                mangostudio_runtime_contract::schemas::RuntimeHomeDocument::AuditRecord,
                line,
            )
            .is_ok()
        );
    }

    /// `durationMs` must land on the wire as a whole JSON number
    /// (`5`, not `5.0`): `serde_json` serialises those two differently, and
    /// only the former round-trips as the same `Number` a TypeScript-written
    /// line (always an integer, via `Math.round`) would parse to.
    #[tokio::test]
    async fn duration_ms_serialises_as_a_whole_number_not_a_float() {
        let dir = scratch_dir("duration-ms-integer");
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        audit.record(entry("runtime.health", Outcome::Ok)).await;
        let raw = std::fs::read_to_string(dir.join("audit.log")).unwrap();
        assert!(
            !raw.contains("durationMs\":12.0"),
            "durationMs must serialise as an integer, not a float: {raw}"
        );
        let lines = read_lines(&dir.join("audit.log"));
        assert_eq!(
            lines[0]["durationMs"],
            Value::from(12u64),
            "the 12ms duration `entry(\"runtime.health\", ..)` builds must round-trip as the \
             integer JSON number 12, matching what a TypeScript-written line would parse to"
        );
    }

    #[tokio::test]
    async fn an_ok_outcome_carries_neither_capability_nor_code() {
        let dir = scratch_dir("ok-outcome");
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        audit.record(entry("runtime.health", Outcome::Ok)).await;
        let lines = read_lines(&dir.join("audit.log"));
        assert!(lines[0].get("capability").is_none());
        assert!(lines[0].get("code").is_none());
    }

    #[tokio::test]
    async fn set_hub_changes_every_subsequent_lines_hub_field() {
        let dir = scratch_dir("set-hub");
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        audit.record(entry("runtime.health", Outcome::Ok)).await;
        audit.set_hub(Some(HubIdentity {
            user: "ada".to_string(),
            host: "hub.example".to_string(),
        }));
        audit.record(entry("runtime.health", Outcome::Ok)).await;

        let lines = read_lines(&dir.join("audit.log"));
        assert_eq!(lines[0]["hub"], "unidentified hub");
        assert_eq!(lines[1]["hub"], "ada@hub.example");
    }

    #[test]
    fn hub_identity_is_read_only_from_a_schema_valid_capabilities_hub() {
        let long = "x".repeat(256);
        let cases = [
            (
                json!({ "hub": { "user": "bob", "host": "desk" } }),
                Some("bob@desk"),
            ),
            (json!({}), None),
            (json!({ "hub": "bob@desk" }), None),
            (json!({ "hub": { "user": "bob" } }), None),
            (json!({ "hub": { "user": "", "host": "desk" } }), None),
            (json!({ "hub": { "user": "bob", "host": 7 } }), None),
            (json!({ "hub": { "user": "bob", "host": long } }), None),
            (
                json!({ "hub": { "user": "bob", "host": "desk", "extra": "x" } }),
                None,
            ),
        ];
        for (capabilities, expected) in cases {
            let received = HubIdentity::from_capabilities(capabilities.as_object().unwrap())
                .map(|hub| hub.label());
            assert!(
                received.as_deref() == expected,
                "capabilities {capabilities} expected: {expected:?} | received: {received:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_log_is_closed_to_other_accounts_new_or_old() {
        use std::os::unix::fs::PermissionsExt as _;
        let scratch = ScratchDir::created("audit-private");
        let mode = |name: &str| {
            let mode = std::fs::metadata(scratch.join(name))
                .unwrap()
                .permissions()
                .mode();
            format!("{name} {:o}", mode & 0o777)
        };
        for old in ["old.log", "old.log.1"] {
            std::fs::write(scratch.join(old), "{}\n").unwrap();
            let readable = std::fs::Permissions::from_mode(0o644);
            std::fs::set_permissions(scratch.join(old), readable).unwrap();
        }

        for log in ["new.log", "old.log"] {
            FileAudit::new(scratch.join(log), Arc::new(FixedWallClock::new(UNIX_EPOCH)))
                .write_or_buffer("{}".to_string());
        }

        assert_eq!(
            [mode("new.log"), mode("old.log"), mode("old.log.1")],
            ["new.log 600", "old.log 640", "old.log.1 640"],
            "expected a new log for the owner only, and old ones closed to others"
        );
    }

    #[tokio::test]
    async fn rotation_moves_the_active_file_to_generation_one() {
        let dir = scratch_dir("rotate");
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        )
        .with_rotation(80, 3);

        // Each line is roughly 60-70 bytes; the second write should push
        // the file past the 80-byte threshold and trigger a rotation
        // before it lands.
        audit.record(entry("runtime.health", Outcome::Ok)).await;
        audit.record(entry("runtime.health", Outcome::Ok)).await;

        assert!(
            dir.join("audit.log.1").exists(),
            "the first line must have been rotated out"
        );
        let active = read_lines(&dir.join("audit.log"));
        assert_eq!(
            active.len(),
            1,
            "the active file holds only the newest line"
        );
        let rotated = read_lines(&dir.join("audit.log.1"));
        assert_eq!(
            rotated.len(),
            1,
            "the rotated-out file keeps the older line"
        );
    }

    #[test]
    fn rotation_retries_a_windows_sharing_violation() {
        let dir = scratch_dir("rotate-sharing-violation");
        let path = dir.join("audit.log");
        std::fs::write(&path, "old line\n").unwrap();
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        let rename = SharingViolationOnce {
            attempts: AtomicUsize::new(0),
        };

        audit.rotate_with(&rename).unwrap();

        assert_eq!(rename.attempts.load(Ordering::SeqCst), 2);
        assert!(!path.exists());
        assert_eq!(
            std::fs::read_to_string(dir.join("audit.log.1")).unwrap(),
            "old line\n"
        );
    }

    #[tokio::test]
    async fn rotation_drops_generations_beyond_the_configured_cap() {
        let dir = scratch_dir("rotate-cap");
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        )
        .with_rotation(80, 2);

        for _ in 0..6 {
            audit.record(entry("runtime.health", Outcome::Ok)).await;
        }

        assert!(dir.join("audit.log.1").exists());
        assert!(dir.join("audit.log.2").exists());
        assert!(
            !dir.join("audit.log.3").exists(),
            "only max_files generations may exist beyond the active file"
        );
    }

    /// Reads every line in `path` as JSON, or an empty `Vec` when `path`
    /// does not exist — a rotated generation a race never actually created
    /// is exactly as valid an outcome as one that did, as long as no line
    /// went missing entirely.
    fn count_lines(path: &std::path::Path) -> usize {
        std::fs::read_to_string(path)
            .map(|contents| contents.lines().count())
            .unwrap_or(0)
    }

    #[test]
    fn concurrent_writers_at_the_rotation_boundary_lose_no_lines() {
        // The regression this guards: `append_line_locked`'s read-size,
        // maybe-rotate, then-write sequence used to run under no lock at
        // all. Two `record` calls dispatched as concurrent tasks (this
        // crate's real shape — `mango_protocol`'s `JoinSet`, not
        // TypeScript's single-threaded event loop) could both read the
        // same stale file length near the threshold, both decide to
        // rotate, and race each other's rename of `audit.log` to
        // `audit.log.1` — one generation lost, lines landing in whichever
        // file won. A `Barrier`, not a sleep: it makes both threads call
        // `write_or_buffer` at essentially the same instant, and running
        // many iterations is what turns "usually passes" into "never
        // passes while the bug exists".
        for attempt in 0..200 {
            let dir = scratch_dir(&format!("rotate-race-{attempt}"));
            let audit = Arc::new(
                FileAudit::new(
                    dir.join("audit.log"),
                    Arc::new(FixedWallClock::new(SystemTime::now())),
                )
                // Any existing content at all exceeds this threshold, so
                // both racing writers are certain to see a nonempty file
                // and both decide a rotation is needed.
                .with_rotation(1, 3),
            );
            // Seeds real content to rotate away, synchronously — no race
            // on this first write, by construction (nothing else is
            // running yet).
            audit.write_or_buffer("SEED".to_string());

            let barrier = Arc::new(Barrier::new(2));
            let threads: Vec<_> = ["RACER-B", "RACER-C"]
                .into_iter()
                .map(|label| {
                    let audit = Arc::clone(&audit);
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        audit.write_or_buffer(label.to_string());
                    })
                })
                .collect();
            for thread in threads {
                thread.join().unwrap();
            }

            let mut total = count_lines(&dir.join("audit.log"));
            for index in 1..=3u32 {
                total += count_lines(&dir.join(format!("audit.log.{index}")));
            }
            assert_eq!(
                total, 3,
                "attempt {attempt}: seed plus two concurrent writers must total 3 lines across \
                 every generation combined — a lost or duplicated generation means fewer or more"
            );
        }
    }

    /// Every session host builds its own sink, and two runtimes can serve one slot, so
    /// `write_lock` does not cover the file. Each record must still get a line of its own.
    #[test]
    fn separate_sinks_on_one_log_never_join_two_records() {
        const SINKS: usize = 4;
        const RECORDS: usize = 1_000;
        let dir = scratch_dir("shared-log");
        let path = dir.join("audit.log");
        let barrier = Arc::new(Barrier::new(SINKS));
        let writers: Vec<_> = (0..SINKS)
            .map(|sink| {
                let audit = FileAudit::new(
                    path.clone(),
                    Arc::new(FixedWallClock::new(SystemTime::now())),
                );
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    for record in 0..RECORDS {
                        audit.write_or_buffer(format!("sink-{sink}-record-{record}"));
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }

        let contents = std::fs::read_to_string(&path).unwrap();
        let received: std::collections::HashSet<_> = contents.lines().collect();
        let missing: Vec<_> = (0..SINKS)
            .flat_map(|sink| (0..RECORDS).map(move |record| format!("sink-{sink}-record-{record}")))
            .filter(|line| !received.contains(line.as_str()))
            .collect();
        assert!(
            missing.is_empty(),
            "(audit log): expected {} records, each on its own line | received: {} without one, \
             first {:?}",
            SINKS * RECORDS,
            missing.len(),
            missing.first()
        );
    }

    /// Two sinks that both see a full file must rotate it once: a second rotation moves the
    /// generations again and drops the oldest before its time.
    #[test]
    fn separate_sinks_rotate_a_full_log_once() {
        for attempt in 0..50 {
            let dir = scratch_dir(&format!("shared-rotation-{attempt}"));
            let path = dir.join("audit.log");
            std::fs::write(&path, "x".repeat(100) + "\n").unwrap();
            std::fs::write(dir.join("audit.log.1"), "older\n").unwrap();
            let barrier = Arc::new(Barrier::new(2));
            let sinks: Vec<_> = ["RACER-B", "RACER-C"]
                .into_iter()
                .map(|label| {
                    let audit = FileAudit::new(
                        path.clone(),
                        Arc::new(FixedWallClock::new(SystemTime::now())),
                    )
                    .with_rotation(100, 2);
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        audit.write_or_buffer(label.to_string());
                    })
                })
                .collect();
            for sink in sinks {
                sink.join().unwrap();
            }

            let received = ["audit.log", "audit.log.1", "audit.log.2"]
                .map(|name| count_lines(&dir.join(name)));
            assert_eq!(
                received,
                [2, 1, 1],
                "attempt {attempt}: (audit log, .1, .2): expected both new lines, the full file \
                 and the older one | received line counts: {received:?}"
            );
        }
    }

    #[test]
    fn a_line_queued_before_a_race_begins_is_never_written_after_one_queued_during_it() {
        // The regression this guards: `drain_buffer` used to snapshot the
        // whole buffer into a local `Vec` under `state`'s lock, then
        // release that lock before writing anything. Two independent
        // drains racing this way could each grab a disjoint slice of the
        // queue and then compete for the per-line write lock on their own,
        // with no guarantee the drain holding the earlier slice won it
        // first — a line queued later could land on disk before one
        // queued earlier. FIRST is queued here before the race starts, so
        // its position ahead of every racer is established independently
        // of which thread the barrier happens to schedule first; the only
        // correct outcome is FIRST written before all of them, however the
        // race lands. Racing many concurrent writers rather than one
        // widens the window the bug needs: any single racer landing its
        // own disjoint slice ahead of FIRST's is enough to fail.
        //
        // 200 attempts, not 500 like the exclusivity races: measured
        // against this file's pre-fix `drain_buffer` (snapshot-collect,
        // then write outside the lock), 8 racers land roughly 2-2.5% of
        // 200 attempts as a hit — consistently, across five repeated runs
        // — for well over 95% confidence of at least one hit per run.
        const RACERS: usize = 8;
        for attempt in 0..200 {
            let dir = scratch_dir(&format!("drain-order-{attempt}"));
            let audit = Arc::new(FileAudit::new(
                dir.join("audit.log"),
                Arc::new(FixedWallClock::new(SystemTime::now())),
            ));
            lock(&audit.state).buffered.push_back("FIRST".to_string());

            let barrier = Arc::new(Barrier::new(RACERS));
            let threads: Vec<_> = (0..RACERS)
                .map(|racer| {
                    let audit = Arc::clone(&audit);
                    let barrier = Arc::clone(&barrier);
                    std::thread::spawn(move || {
                        barrier.wait();
                        audit.write_or_buffer(format!("RACER-{racer}"));
                    })
                })
                .collect();
            for thread in threads {
                thread.join().unwrap();
            }

            let contents = std::fs::read_to_string(dir.join("audit.log")).unwrap_or_default();
            let lines: Vec<&str> = contents.lines().collect();
            assert_eq!(
                lines.first().copied(),
                Some("FIRST"),
                "attempt {attempt}: FIRST was queued before any racer could even exist and must \
                 never be written after one — got {lines:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_write_that_cannot_land_is_buffered_and_reported_in_the_sidecar_error_file() {
        // A directory sitting where the log file belongs makes every write
        // fail with EISDIR, deterministically and without relying on
        // permission bits — and unlike a missing parent directory, this
        // leaves the sidecar `.error` file's own parent intact, which is
        // what this test needs to actually observe the sidecar being
        // written.
        let dir = scratch_dir("unwritable");
        let blocked_path = dir.join("audit.log");
        std::fs::create_dir(&blocked_path).unwrap();
        let audit = FileAudit::new(
            blocked_path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        audit.record(entry("runtime.health", Outcome::Ok)).await;

        let mut error_path = blocked_path.into_os_string();
        error_path.push(".error");
        let error_path = std::path::PathBuf::from(error_path);
        assert!(
            error_path.exists(),
            "a failed write must leave a sidecar error file"
        );
        let message = std::fs::read_to_string(&error_path).unwrap();
        assert!(!message.trim().is_empty());
    }

    #[tokio::test]
    async fn a_successful_write_clears_a_sidecar_left_by_an_earlier_process() {
        let dir = scratch_dir("stale-error");
        let error_path = dir.join("audit.log.error");
        std::fs::write(&error_path, "old failure\n").unwrap();
        let audit = FileAudit::new(
            dir.join("audit.log"),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        audit.record(entry("runtime.health", Outcome::Ok)).await;

        assert!(!error_path.exists());
    }

    #[tokio::test]
    async fn close_drains_a_buffered_line_once_the_destination_becomes_writable() {
        let dir = scratch_dir("drain-on-close");
        let path = dir.join("audit.log");
        // A directory sitting where the log file belongs blocks every
        // write with EISDIR, deterministically — the same trick the
        // sidecar-error test above uses. A merely *missing* parent
        // directory no longer buffers anything: `append_line_locked` creates it
        // on demand, mirroring `writeBatch`'s own `mkdir(..., { recursive:
        // true })`.
        std::fs::create_dir(&path).unwrap();
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );
        audit.record(entry("runtime.health", Outcome::Ok)).await;

        let mut error_path = path.clone().into_os_string();
        error_path.push(".error");
        let error_path = std::path::PathBuf::from(error_path);
        assert!(
            error_path.exists(),
            "buffered and reported, not yet written"
        );

        std::fs::remove_dir(&path).unwrap();
        audit.close().await;

        let lines = read_lines(&path);
        assert_eq!(lines.len(), 1, "the buffered line must have been drained");
        assert!(
            !error_path.exists(),
            "a successful drain must clear the sidecar error file"
        );
    }

    #[tokio::test]
    async fn the_buffer_drops_the_oldest_record_past_its_cap() {
        let dir = scratch_dir("buffer-cap");
        let path = dir.join("audit.log");
        // Blocks every write with EISDIR — see the comment on the drain
        // test above for why a missing parent directory can no longer be
        // used to force buffering.
        std::fs::create_dir(&path).unwrap();
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        // One more than MAX_BUFFERED_RECORDS (1_024): the very first
        // record must have been dropped, and the buffer must never exceed
        // its cap.
        for index in 0..1_025u32 {
            audit
                .record(entry(&format!("runtime.health.{index}"), Outcome::Ok))
                .await;
        }

        std::fs::remove_dir(&path).unwrap();
        audit.close().await;
        let lines = read_lines(&path);
        assert_eq!(lines.len(), 1_024, "the buffer must never exceed its cap");
        assert_eq!(
            lines[0]["method"], "runtime.health.1",
            "the oldest record (index 0) must have been the one dropped"
        );
    }

    #[tokio::test]
    async fn a_new_record_never_lands_ahead_of_an_older_buffered_one() {
        // The regression this guards: `write_or_buffer` used to try
        // writing the new line straight to disk first, and only *then*
        // drain whatever was already buffered — so a line that landed
        // immediately could get ahead of an older one still waiting its
        // turn. `record("FIRST")` while blocked, then `record("SECOND")`
        // once unblocked, must read back `["FIRST", "SECOND"]`, never the
        // reverse.
        let dir = scratch_dir("order-preserved");
        let path = dir.join("audit.log");
        std::fs::create_dir(&path).unwrap();
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        audit.record(entry("FIRST", Outcome::Ok)).await;
        std::fs::remove_dir(&path).unwrap();
        audit.record(entry("SECOND", Outcome::Ok)).await;

        let lines = read_lines(&path);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["method"], "FIRST");
        assert_eq!(lines[1]["method"], "SECOND");
    }

    #[tokio::test]
    async fn successful_keystroke_terminal_calls_write_no_line_but_their_denials_do() {
        let dir = scratch_dir("high-frequency");
        let path = dir.join("audit.log");
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        for _ in 0..100 {
            audit.record(entry("terminal.write", Outcome::Ok)).await;
        }
        audit.record(entry("terminal.ack", Outcome::Ok)).await;
        audit.record(entry("terminal.resize", Outcome::Ok)).await;
        audit.record(entry("terminal.write", Outcome::Denied)).await;
        audit.record(entry("terminal.resize", Outcome::Error)).await;
        audit.record(entry("terminal.open", Outcome::Ok)).await;

        let methods: Vec<String> = read_lines(&path)
            .iter()
            .map(|line| format!("{} {}", line["method"], line["outcome"]))
            .collect();
        let expected = vec![
            r#""terminal.write" "denied""#.to_string(),
            r#""terminal.resize" "error""#.to_string(),
            r#""terminal.open" "ok""#.to_string(),
        ];
        assert!(
            methods == expected,
            "expected lines: {expected:?} | received: {methods:?}"
        );
    }

    #[tokio::test]
    async fn the_sidecar_error_names_how_many_records_the_buffer_dropped() {
        let dir = scratch_dir("dropped-count");
        let path = dir.join("audit.log");
        std::fs::create_dir(&path).unwrap();
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        // MAX_BUFFERED_RECORDS (1_024) plus three: three oldest are dropped.
        for index in 0..1_027u32 {
            audit
                .record(entry(&format!("runtime.health.{index}"), Outcome::Ok))
                .await;
        }

        let message = std::fs::read_to_string(dir.join("audit.log.error")).unwrap();
        assert!(
            message.contains("(3 record(s) dropped)"),
            "expected sidecar containing: (3 record(s) dropped) | received: {message:?}"
        );
    }

    #[tokio::test]
    async fn append_line_creates_a_missing_parent_directory() {
        // The regression this guards: TypeScript's `writeBatch` does
        // `mkdir(dirname(path), { recursive: true })` before every write.
        // Without the Rust equivalent, a slot whose runtime-home directory
        // does not exist yet would buffer every record, drop them past
        // `MAX_BUFFERED_RECORDS`, and never manage to write even the
        // sidecar `.error` file explaining why — a silent no-op audit log.
        let dir = scratch_dir("missing-parent");
        let path = dir.join("does-not-exist-yet").join("audit.log");
        let audit = FileAudit::new(
            path.clone(),
            Arc::new(FixedWallClock::new(SystemTime::now())),
        );

        audit.record(entry("runtime.health", Outcome::Ok)).await;

        let lines = read_lines(&path);
        assert_eq!(
            lines.len(),
            1,
            "a missing parent directory must be created on demand, not buffered against"
        );
    }
}
