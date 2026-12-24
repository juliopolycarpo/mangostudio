//! Capture, hash, and reverse replay of filesystem checkpoint snapshots.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::CallContext;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::freshness::{ContentDigest, ReadObservation};
use super::io;
use super::params::{
    SnapshotCaptureParams, SnapshotExpectedPath, SnapshotHashParams, SnapshotReadChunkParams,
    SnapshotReleaseParams, SnapshotRevertOperation, SnapshotRevertParams, SnapshotStageChunkParams,
};
use super::policy::PathPolicy;
use super::service::{
    ResponseBudget, Service, before_json, run_locked, snapshot_limit, snapshot_limit_bytes,
};
use super::stage::{SNAPSHOT_CHUNK_MAX_BYTES, SNAPSHOT_INLINE_MAX_BYTES, StageStore, Staged};
use crate::blocking::run_blocking;
use crate::ports::audit::lock;
use crate::registry::Registry;

const ABSENT_HASH: &str = "absent";

/// Registers the snapshot methods beside the filesystem methods that produce their data.
pub(super) fn register(registry: Registry, service: Arc<Service>) -> Registry {
    let capture = Arc::clone(&service);
    let hash = Arc::clone(&service);
    let read_chunk = Arc::clone(&service);
    let stage_chunk = Arc::clone(&service);
    let release = Arc::clone(&service);
    registry
        .implement("snapshot.capture", move |params, context: CallContext| {
            let response = ResponseBudget::from_context(&context);
            Arc::clone(&capture).capture_snapshot(params, response, context.cancel().clone())
        })
        .implement("snapshot.hash", move |params, context: CallContext| {
            Arc::clone(&hash).hash_snapshot(params, context.cancel().clone())
        })
        .implement(
            "snapshot.read-chunk",
            move |params, context: CallContext| {
                Arc::clone(&read_chunk).read_snapshot_chunk(params, context.cancel().clone())
            },
        )
        .implement(
            "snapshot.stage-chunk",
            move |params, context: CallContext| {
                Arc::clone(&stage_chunk).stage_snapshot_chunk(params, context.cancel().clone())
            },
        )
        .implement("snapshot.release", move |params, context: CallContext| {
            Arc::clone(&release).release_snapshot(params, context.cancel().clone())
        })
        .implement("snapshot.revert", move |params, context: CallContext| {
            let response = ResponseBudget::from_context(&context);
            Arc::clone(&service).revert_snapshots(params, response, context.cancel().clone())
        })
}

impl Service {
    async fn capture_snapshot(
        self: Arc<Self>,
        params: SnapshotCaptureParams,
        response: ResponseBudget,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        let paths = vec![params.path.clone()];
        let locks = self.state.locks.clone();
        run_locked(locks, paths, cancel.clone(), move || {
            let policy =
                self.compile_policy("snapshot.capture", &None, &[&params.path], false, &cancel)?;
            if !io::path_is_file(&policy, &params.path)? {
                let result = json!({"exists":false});
                let result = response.preflight_snapshot(result)?;
                return Ok(result);
            }
            let (size, _) = io::current_metadata(&policy, &params.path)?;
            let captured = self.capture_file(
                &policy,
                &params.path,
                size,
                snapshot_limit_bytes(params.snapshot_max_bytes),
                &cancel,
            )?;
            let result = response.preflight_snapshot(captured.json())?;
            captured.keep_staged();
            Ok(result)
        })
        .await
    }

    /// Reads a file for a checkpoint: inline when it is small, otherwise
    /// streamed into the staging area in fixed memory.
    ///
    /// `size` is the length the caller already observed; it decides the limit
    /// check and the inline-or-staged choice, while the stream itself enforces
    /// the limit again on the bytes that actually arrive.
    ///
    /// # Example
    ///
    /// ```ignore
    /// let captured = service.capture_file(&policy, path, size, limit, &cancel)?;
    /// let before = captured.json();
    /// ```
    pub(super) fn capture_file(
        &self,
        policy: &super::policy::CompiledPolicy,
        path: &Path,
        size: u64,
        max_bytes: u64,
        cancel: &CancellationToken,
    ) -> Result<CapturedFile<'_>, RemoteError> {
        snapshot_limit(path, size, max_bytes)?;
        if size <= SNAPSHOT_INLINE_MAX_BYTES {
            let observed = io::read(policy, path, SNAPSHOT_INLINE_MAX_BYTES as usize, cancel)?;
            return Ok(CapturedFile::Inline(observed.bytes));
        }
        let mut source = io::open_regular_for_streaming(policy, path)?;
        let staged = self
            .state
            .stage
            .stage_stream(&mut source, size, max_bytes, cancel)
            .map_err(|error| oversized_while_streaming(path, max_bytes, error))?;
        Ok(CapturedFile::Staged(StagedGuard::new(
            &self.state.stage,
            staged,
        )))
    }

    async fn read_snapshot_chunk(
        self: Arc<Self>,
        params: SnapshotReadChunkParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        run_blocking(move || {
            io::check_cancel(&cancel)?;
            self.authorize("snapshot.read-chunk", false)?;
            let length = params.length.min(SNAPSHOT_CHUNK_MAX_BYTES);
            let bytes = self
                .state
                .stage
                .read_chunk(&params.staged_id, params.offset, length)?;
            Ok(json!({"contentBase64": STANDARD.encode(bytes)}))
        })
        .await
    }

    async fn stage_snapshot_chunk(
        self: Arc<Self>,
        params: SnapshotStageChunkParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        run_blocking(move || {
            io::check_cancel(&cancel)?;
            self.authorize("snapshot.stage-chunk", false)?;
            let bytes = decode_node_base64(&params.content_base64);
            if bytes.len() as u64 > SNAPSHOT_CHUNK_MAX_BYTES {
                return Err(RemoteError::new(
                    codes::INVALID_PARAMS,
                    format!(
                        "Cannot stage {} bytes at once: a chunk holds at most {SNAPSHOT_CHUNK_MAX_BYTES} bytes.",
                        bytes.len()
                    ),
                ));
            }
            let staged_bytes =
                self.state
                    .stage
                    .append_chunk(&params.staged_id, params.offset, &bytes)?;
            Ok(json!({"stagedBytes": staged_bytes}))
        })
        .await
    }

    async fn release_snapshot(
        self: Arc<Self>,
        params: SnapshotReleaseParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        run_blocking(move || {
            io::check_cancel(&cancel)?;
            self.authorize("snapshot.release", false)?;
            self.state.stage.release(&params.staged_id)?;
            Ok(json!({"ok": true}))
        })
        .await
    }

    async fn hash_snapshot(
        self: Arc<Self>,
        params: SnapshotHashParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        let paths = vec![params.path.clone()];
        let locks = self.state.locks.clone();
        run_locked(locks, paths, cancel.clone(), move || {
            let policy =
                self.compile_policy("snapshot.hash", &None, &[&params.path], false, &cancel)?;
            let hash = io::hash_file_if_present_cancellable(&policy, &params.path, &cancel)?;
            hash_result(&policy, &params.path, hash)
        })
        .await
    }

    async fn revert_snapshots(
        self: Arc<Self>,
        params: SnapshotRevertParams,
        response: ResponseBudget,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        self.revert_snapshots_with_hasher(params, response, cancel, NativeSnapshotHasher)
            .await
    }

    async fn revert_snapshots_with_hasher<H>(
        self: Arc<Self>,
        params: SnapshotRevertParams,
        response: ResponseBudget,
        cancel: CancellationToken,
        hasher: H,
    ) -> Result<Value, RemoteError>
    where
        H: SnapshotHasher + Send + 'static,
    {
        self.revert_snapshots_with_components(
            params,
            response,
            cancel,
            hasher,
            NativeSnapshotPolicyCompiler,
        )
        .await
    }

    async fn revert_snapshots_with_components<H, P>(
        self: Arc<Self>,
        mut params: SnapshotRevertParams,
        response: ResponseBudget,
        cancel: CancellationToken,
        mut hasher: H,
        mut compiler: P,
    ) -> Result<Value, RemoteError>
    where
        H: SnapshotHasher + Send + 'static,
        P: SnapshotPolicyCompiler + Send + 'static,
    {
        // The TypeScript entry point treats an empty optional root as absent.
        params.containment_root = params
            .containment_root
            .filter(|root| !root.as_os_str().is_empty());
        let paths = revert_paths(&params);
        let locks = self.state.locks.clone();
        run_locked(locks, paths, cancel.clone(), move || {
            let requested_policy = PathPolicy {
                containment_root: params.containment_root.clone(),
                ..PathPolicy::default()
            };
            let all_paths = revert_paths(&params);
            assert_initial_containment(params.containment_root.as_deref(), &all_paths)?;
            // Refuse a malformed content source now, while nothing has been
            // touched, rather than halfway down the replay.
            for operation in &params.operations {
                operation.restore_source()?;
            }
            let checked_paths = all_paths.iter().map(PathBuf::as_path).collect::<Vec<_>>();
            let policy = compiler.compile(
                &self,
                &Some(requested_policy.clone()),
                &checked_paths,
                &cancel,
            )?;
            let Replay {
                operations,
                mut current,
            } = plan_replay(
                &policy,
                &params.expected,
                &params.operations,
                &cancel,
                &mut hasher,
            )?;
            // An upload the hub got wrong must fail here, before the first
            // mutation, not as a half-applied replay.
            verify_staged_sources(&self.state.stage, &operations, &cancel)?;
            // The expected-state pass is the last safe cancellation point. The
            // replay below is one reverse transaction from the caller's point
            // of view, and a move stopped halfway matches neither its
            // after-state nor its restored state on a retry.
            let reverted_files = params
                .operations
                .iter()
                .map(SnapshotRevertOperation::path)
                .collect::<std::collections::HashSet<_>>()
                .len();
            let result = json!({"revertedFiles":reverted_files});
            let result = response.preflight_snapshot(result)?;
            // Expected-state hashing can take long enough for permission or a
            // containment path to change. Repeat both checks immediately
            // before the first possible mutation while the whole path set is
            // still locked.
            let policy =
                compiler.compile(&self, &Some(requested_policy), &checked_paths, &cancel)?;
            // `compile` checks cancellation before its own authorization and
            // path work. Check again after that work so a cancellation that
            // lands while it runs cannot report an idempotent success or
            // begin replay.
            io::check_cancel(&cancel)?;
            for operation in operations {
                replay_operation(&self, &policy, &params.chat_id, operation, &mut current)?;
            }
            Ok(result)
        })
        .await
    }
}

/// A file's pre-mutation bytes as a checkpoint records them.
pub(super) enum CapturedFile<'a> {
    /// Small enough to ride in the response as base64.
    Inline(Vec<u8>),
    /// Held in the staging area; the response names it and the hub pulls it.
    Staged(StagedGuard<'a>),
}

impl CapturedFile<'_> {
    /// The SHA-256 of the captured bytes.
    pub(super) fn sha256(&self) -> String {
        match self {
            Self::Inline(bytes) => io::sha256_hex(bytes),
            Self::Staged(guard) => guard.staged.sha256.clone(),
        }
    }

    /// The `before` value of a `mutations[]` record.
    pub(super) fn json(&self) -> Value {
        match self {
            Self::Inline(bytes) => before_json(Some(bytes)),
            Self::Staged(guard) => json!({
                "exists": true,
                "hash": guard.staged.sha256,
                "sizeBytes": guard.staged.size,
                "stagedId": guard.staged.id,
            }),
        }
    }

    /// Keeps a staged copy alive past this value, because the response that
    /// names it is being returned. A capture that errors instead drops the
    /// guard, which releases the copy nobody will ever pull.
    pub(super) fn keep_staged(self) {
        if let Self::Staged(guard) = self {
            guard.keep();
        }
    }
}

/// Releases a staged copy when dropped, unless the response naming it went out.
pub(super) struct StagedGuard<'a> {
    store: &'a StageStore,
    staged: Staged,
    keep: bool,
}

impl<'a> StagedGuard<'a> {
    pub(super) fn new(store: &'a StageStore, staged: Staged) -> Self {
        Self {
            store,
            staged,
            keep: false,
        }
    }

    fn keep(mut self) {
        self.keep = true;
    }
}

impl Drop for StagedGuard<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let _ = self.store.release(&self.staged.id);
        }
    }
}

/// Names the file in a refusal raised while streaming it into the staging
/// area, where the stage itself only knows byte counts.
fn oversized_while_streaming(path: &Path, max_bytes: u64, error: RemoteError) -> RemoteError {
    if io::detail_str(&error, "kind") != Some("snapshot_too_large") {
        return error;
    }
    error
        .with_detail("resolvedPath", path.to_string_lossy().as_ref())
        .with_detail("limitBytes", max_bytes)
}

/// Where a revert operation's restored bytes come from.
enum RestoreSource<'a> {
    Inline(&'a str),
    Staged { id: &'a str, hash: &'a str },
}

impl SnapshotRevertOperation {
    /// The content source of a restore or move, or `None` for a create.
    /// Exactly one of `contentBase64` or `stagedId` (with its `hash`) must
    /// be present.
    fn restore_source(&self) -> Result<Option<RestoreSource<'_>>, RemoteError> {
        let (path, content, staged_id, hash) = match self {
            Self::Create { .. } => return Ok(None),
            Self::Restore {
                path,
                content_base64,
                staged_id,
                hash,
            }
            | Self::Move {
                path,
                content_base64,
                staged_id,
                hash,
                ..
            } => (path, content_base64, staged_id, hash),
        };
        match (content, staged_id, hash) {
            (Some(content), None, _) => Ok(Some(RestoreSource::Inline(content))),
            (None, Some(id), Some(hash)) => Ok(Some(RestoreSource::Staged { id, hash })),
            _ => Err(RemoteError::new(
                codes::INVALID_PARAMS,
                format!(
                    "Cannot revert \"{}\": expected contentBase64, or stagedId with hash, received contentBase64: {}, stagedId: {}, hash: {}.",
                    path.display(),
                    content.is_some(),
                    staged_id.is_some(),
                    hash.is_some()
                ),
            )),
        }
    }

    fn path(&self) -> &Path {
        match self {
            Self::Create { path } | Self::Restore { path, .. } | Self::Move { path, .. } => path,
        }
    }

    fn paths(&self) -> impl Iterator<Item = &Path> {
        let (first, second) = match self {
            Self::Create { path } | Self::Restore { path, .. } => (path.as_path(), None),
            Self::Move { path, moved_to, .. } => (path.as_path(), Some(moved_to.as_path())),
        };
        std::iter::once(first).chain(second)
    }
}

/// The `snapshot.hash` result: the digest, and for a present file the size,
/// modification time and link-ness of the path's own entry. A checkpoint caller
/// that must not trust a followed symlink, load more bytes than it budgeted, or
/// claim another process's write reads them from here; an older runtime omits
/// them and the caller degrades.
fn hash_result(
    policy: &super::policy::CompiledPolicy,
    path: &Path,
    hash: Option<String>,
) -> Result<Value, RemoteError> {
    let mut result = json!({ "hash": hash });
    if result["hash"].is_null() {
        return Ok(result);
    }
    if let Some(stat) = io::snapshot_stat(policy, path)? {
        result["size"] = json!(stat.len);
        result["symlink"] = json!(stat.symlink);
        if let Some(modified_ms) = stat.modified_ms {
            result["modifiedAtMs"] = json!(modified_ms);
        }
    }
    Ok(result)
}

fn revert_paths(params: &SnapshotRevertParams) -> Vec<PathBuf> {
    params
        .expected
        .iter()
        .map(|entry| entry.path.clone())
        .chain(
            params
                .operations
                .iter()
                .flat_map(SnapshotRevertOperation::paths)
                .map(Path::to_path_buf),
        )
        .collect()
}

/// Mirrors the TypeScript snapshot entry point's user-facing containment
/// error. The compiled policy below repeats the decision under the same locks
/// and binds each actual filesystem operation to verified handles.
fn assert_initial_containment(root: Option<&Path>, paths: &[PathBuf]) -> Result<(), RemoteError> {
    let Some(root) = root else {
        return Ok(());
    };
    let policy = PathPolicy {
        containment_root: Some(root.to_path_buf()),
        ..PathPolicy::default()
    }
    .compile()
    .map_err(|error| {
        io::path_error(format!(
            "Cannot resolve the chat working directory \"{}\": {}",
            root.display(),
            error.message
        ))
    })?;
    for path in paths {
        if !policy.allows(path) {
            return Err(io::path_error(format!(
                "Path \"{}\" is outside the chat working directory. Use a path inside \"{}\".",
                path.display(),
                root.display()
            )));
        }
    }
    Ok(())
}

trait SnapshotHasher {
    fn hash_if_present(
        &mut self,
        policy: &super::policy::CompiledPolicy,
        path: &Path,
        cancel: &CancellationToken,
    ) -> Result<Option<String>, RemoteError>;
}

struct NativeSnapshotHasher;

impl SnapshotHasher for NativeSnapshotHasher {
    fn hash_if_present(
        &mut self,
        policy: &super::policy::CompiledPolicy,
        path: &Path,
        cancel: &CancellationToken,
    ) -> Result<Option<String>, RemoteError> {
        io::hash_file_if_present_cancellable(policy, path, cancel)
    }
}

/// Authorizes `snapshot.revert` again and compiles its policy; a seam so a test
/// can cancel during the last compilation.
trait SnapshotPolicyCompiler {
    fn compile(
        &mut self,
        service: &Service,
        policy: &Option<PathPolicy>,
        paths: &[&Path],
        cancel: &CancellationToken,
    ) -> Result<super::policy::CompiledPolicy, RemoteError>;
}

struct NativeSnapshotPolicyCompiler;

impl SnapshotPolicyCompiler for NativeSnapshotPolicyCompiler {
    fn compile(
        &mut self,
        service: &Service,
        policy: &Option<PathPolicy>,
        paths: &[&Path],
        cancel: &CancellationToken,
    ) -> Result<super::policy::CompiledPolicy, RemoteError> {
        service.compile_policy("snapshot.revert", policy, paths, false, cancel)
    }
}

/// The operations a revert still has to run, and what the check before them
/// found at each path. The replay keeps `current` up to date, so every
/// operation knows what it may overwrite.
struct Replay<'a> {
    operations: Vec<&'a SnapshotRevertOperation>,
    current: HashMap<PathBuf, String>,
}

/// Checks that every path holds what the message left there or what reverting
/// it produces, and picks the operations that are left.
///
/// Paths that no move connects are independent: one that is already reverted is
/// skipped, so a revert that a conflict stopped halfway can be finished. Of
/// several operations on such a path only the last one counts, because it holds
/// the earliest content; running the others would leave states in between that
/// a retry could not tell from an outside change.
///
/// Paths connected by moves are replayed as a whole or not at all. Resuming in
/// the middle could remove a file that an earlier operation had put back, so a
/// connected set that is partly reverted is a conflict.
fn plan_replay<'a>(
    policy: &super::policy::CompiledPolicy,
    expected: &[SnapshotExpectedPath],
    operations: &'a [SnapshotRevertOperation],
    cancel: &CancellationToken,
    hasher: &mut impl SnapshotHasher,
) -> Result<Replay<'a>, RemoteError> {
    let moved = paths_connected_by_moves(operations);
    let mut current = HashMap::new();
    let mut pending_moves = HashSet::new();
    let mut reverted_moves = HashMap::new();
    let mut reverted_paths = HashSet::new();
    for entry in expected {
        let observed = hasher
            .hash_if_present(policy, &entry.path, cancel)?
            .unwrap_or_else(|| ABSENT_HASH.to_owned());
        let matches_after = observed == entry.after_hash;
        let matches_reverted = entry.reverted_hash.as_ref() == Some(&observed);
        if !matches_after && !matches_reverted {
            return Err(snapshot_conflict(&entry.path));
        }
        // A path whose two states coincide matches both and settles nothing.
        match moved.get(entry.path.as_path()) {
            Some(set) if !matches_reverted => {
                pending_moves.insert(*set);
            }
            Some(set) if !matches_after => {
                reverted_moves.entry(*set).or_insert(&entry.path);
            }
            None if !matches_after => {
                reverted_paths.insert(entry.path.as_path());
            }
            _ => {}
        }
        current.insert(entry.path.clone(), observed);
    }
    if let Some((_, path)) = reverted_moves
        .iter()
        .find(|(set, _)| pending_moves.contains(*set))
    {
        return Err(snapshot_conflict(path));
    }
    // This must be after the final expected-state hash, including idempotent
    // retries, and before replay starts.
    io::check_cancel(cancel)?;
    let last: HashMap<&Path, usize> = operations
        .iter()
        .enumerate()
        .map(|(index, operation)| (operation.path(), index))
        .collect();
    let operations = operations
        .iter()
        .enumerate()
        .filter(|(index, operation)| match moved.get(operation.path()) {
            Some(set) => !reverted_moves.contains_key(set),
            None => last[operation.path()] == *index && !reverted_paths.contains(operation.path()),
        })
        .map(|(_, operation)| operation)
        .collect();
    Ok(Replay {
        operations,
        current,
    })
}

/// Numbers the sets of paths that moves connect, directly or through a shared
/// path. A path that no move names is not in the map.
fn paths_connected_by_moves(operations: &[SnapshotRevertOperation]) -> HashMap<&Path, usize> {
    let mut sets = HashMap::new();
    for (index, operation) in operations.iter().enumerate() {
        let SnapshotRevertOperation::Move { path, moved_to, .. } = operation else {
            continue;
        };
        let joined = [path, moved_to].map(|path| *sets.entry(path.as_path()).or_insert(index));
        for set in sets.values_mut().filter(|set| joined.contains(*set)) {
            *set = index;
        }
    }
    sets
}

/// Runs one operation if its paths still hold what `current` says, and records
/// what it leaves there. A save that landed since the check is a conflict.
fn replay_operation(
    service: &Service,
    policy: &super::policy::CompiledPolicy,
    chat_id: &str,
    operation: &SnapshotRevertOperation,
    current: &mut HashMap<PathBuf, String>,
) -> Result<(), RemoteError> {
    let path = operation.path();
    let source = operation.restore_source()?;
    if let SnapshotRevertOperation::Move { moved_to, .. } = operation {
        let expected = current_content(current, moved_to);
        let moved_hash = io::assert_regular(policy, moved_to, "revert move")
            .and_then(|_| io::move_current(policy, moved_to, path, expected))
            .map_err(|error| {
                let gone =
                    io::is_not_found(&error) && matches!(expected, io::CurrentContent::Sha256(_));
                if gone || io::detail_str(&error, "kind") == Some("file_changed") {
                    return snapshot_conflict(moved_to);
                }
                let taken = io::detail_flag(&error, "alreadyExists") == Some(true);
                if taken && current_content(current, path) == io::CurrentContent::Absent {
                    return snapshot_conflict(path);
                }
                error
            })?;
        lock(&service.state.ledger).rekey(chat_id, moved_to, path);
        current.insert(moved_to.clone(), ABSENT_HASH.to_owned());
        if matches!(&source, Some(RestoreSource::Staged { hash, .. }) if *hash == moved_hash) {
            // The move brought the very content back; writing a large file a
            // second time would only copy and hash it again.
            current.insert(path.to_path_buf(), moved_hash);
            return Ok(());
        }
        current.insert(path.to_path_buf(), moved_hash);
    }
    let expected = current_content(current, path);
    let restored = match source {
        Some(source) => restore_content(service, policy, chat_id, path, source, expected),
        None => remove_created_file(policy, path, expected).map(|()| {
            lock(&service.state.ledger).forget(chat_id, path);
            ABSENT_HASH.to_owned()
        }),
    };
    let restored = restored.map_err(|error| {
        if io::is_destination_conflict(&error) {
            return snapshot_conflict(path);
        }
        error
    })?;
    current.insert(path.to_path_buf(), restored);
    Ok(())
}

fn current_content<'a>(
    current: &'a HashMap<PathBuf, String>,
    path: &Path,
) -> io::CurrentContent<'a> {
    match current.get(path).map(String::as_str) {
        None => io::CurrentContent::Unknown,
        Some(ABSENT_HASH) => io::CurrentContent::Absent,
        Some(sha256) => io::CurrentContent::Sha256(sha256),
    }
}

/// Proves every staged upload a revert names still matches the digest the hub
/// sent for it, reading each in fixed memory.
fn verify_staged_sources(
    store: &StageStore,
    operations: &[&SnapshotRevertOperation],
    cancel: &CancellationToken,
) -> Result<(), RemoteError> {
    for operation in operations {
        if let Some(RestoreSource::Staged { id, hash }) = operation.restore_source()? {
            store.open_verified(id, hash, cancel)?;
        }
    }
    Ok(())
}

/// Publishes the restored content over the `current` one at `path`, records it
/// as read and returns its hash. A staged upload is copied in fixed memory and
/// checked against its hash before it replaces anything.
fn restore_content(
    service: &Service,
    policy: &super::policy::CompiledPolicy,
    chat_id: &str,
    path: &Path,
    source: RestoreSource<'_>,
    current: io::CurrentContent<'_>,
) -> Result<String, RemoteError> {
    let (mtime, digest) = match source {
        RestoreSource::Inline(content_base64) => {
            let bytes = decode_node_base64(content_base64);
            let content = io::Payload::Bytes(&bytes);
            let mtime = service.write_io.restore(policy, path, content, current)?;
            (mtime, ContentDigest::of(&bytes))
        }
        RestoreSource::Staged { id, hash } => {
            let (mut staged, size) = service.state.stage.open(id)?;
            let content = io::Payload::Stream {
                source: &mut staged,
                sha256: hash,
            };
            let mtime = service.write_io.restore(policy, path, content, current)?;
            let sha256 = hash.to_owned();
            (mtime, ContentDigest { sha256, size })
        }
    };
    lock(&service.state.ledger).record_read_digest(
        chat_id,
        path,
        &digest,
        mtime,
        ReadObservation::WholeFile,
    );
    Ok(digest.sha256)
}

fn remove_created_file(
    policy: &super::policy::CompiledPolicy,
    path: &Path,
    current: io::CurrentContent<'_>,
) -> Result<(), RemoteError> {
    io::assert_current_content(policy, path, current)?;
    match io::delete_file(policy, path) {
        Ok(()) => Ok(()),
        Err(error) if io::is_not_found(&error) => Ok(()),
        Err(error) => Err(error),
    }
}

fn snapshot_conflict(path: &Path) -> RemoteError {
    RemoteError::new(
        codes::INTERNAL,
        format!(
            "Cannot revert \"{}\": the file changed on disk since this assistant message completed.",
            path.display()
        ),
    )
    .with_detail("kind", "snapshot_conflict")
    .with_detail("resolvedPath", path.display().to_string())
}

/// Decodes the permissive `Buffer.from(value, "base64")` subset used by the
/// TypeScript runtime: each UTF-16 code unit is truncated to its low byte,
/// ASCII noise is ignored, both alphabets are accepted, and the first padding
/// marker ends the input.
fn decode_node_base64(content: &str) -> Vec<u8> {
    let mut sextets = Vec::with_capacity(content.len());
    for byte in content.encode_utf16().map(|unit| unit as u8) {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        sextets.push(value);
    }
    let mut bytes = Vec::with_capacity(sextets.len() / 4 * 3 + 2);
    let (groups, remainder) = sextets.as_chunks::<4>();
    for group in groups {
        bytes.push(group[0] << 2 | group[1] >> 4);
        bytes.push(group[1] << 4 | group[2] >> 2);
        bytes.push(group[2] << 6 | group[3]);
    }
    match remainder {
        [first, second] => bytes.push(first << 2 | second >> 4),
        [first, second, third] => {
            bytes.push(first << 2 | second >> 4);
            bytes.push(second << 4 | third >> 2);
        }
        [] | [_] => {}
        _ => unreachable!("base64 remainder is at most three sextets"),
    }
    bytes
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    };
    use std::time::Duration;

    use serde_json::json;

    use super::*;
    use crate::filesystem::io::sha256_hex as hash_bytes;
    use crate::filesystem::service::{NativeMoveIo, NativeWriteIo, WriteIo, test_service};
    use crate::filesystem::stage::{SNAPSHOT_DEFAULT_MAX_BYTES, SNAPSHOT_HARD_MAX_BYTES};
    use crate::runtime_home::{RuntimeSlot, write_runtime_slot_config};
    use crate::test_support::ScratchDir;
    use crate::test_support::scratch_dir;

    fn fixture() -> (ScratchDir, Arc<Service>) {
        fixture_with_write_io(Arc::new(NativeWriteIo))
    }

    fn fixture_with_write_io(write_io: Arc<dyn WriteIo>) -> (ScratchDir, Arc<Service>) {
        test_service("filesystem-snapshot", Arc::new(NativeMoveIo), write_io)
    }

    struct CancellingLastHash {
        values: Vec<Option<String>>,
        cancel: CancellationToken,
    }

    impl SnapshotHasher for CancellingLastHash {
        fn hash_if_present(
            &mut self,
            _: &super::super::policy::CompiledPolicy,
            _: &Path,
            _: &CancellationToken,
        ) -> Result<Option<String>, RemoteError> {
            let value = self.values.remove(0);
            if self.values.is_empty() {
                self.cancel.cancel();
            }
            Ok(value)
        }
    }

    struct RevokingSnapshotHasher {
        home: PathBuf,
        revoked: bool,
    }

    impl SnapshotHasher for RevokingSnapshotHasher {
        fn hash_if_present(
            &mut self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            cancel: &CancellationToken,
        ) -> Result<Option<String>, RemoteError> {
            let hash = io::hash_file_if_present_cancellable(policy, path, cancel)?;
            if !self.revoked {
                write_runtime_slot_config(
                    RuntimeSlot::Host,
                    &self.home,
                    &[("allow", Some(json!({"fsWrite":false})))],
                )
                .unwrap();
                self.revoked = true;
            }
            Ok(hash)
        }
    }

    struct CancellingFinalPolicyCompiler {
        cancel: CancellationToken,
        calls: usize,
    }

    impl SnapshotPolicyCompiler for CancellingFinalPolicyCompiler {
        fn compile(
            &mut self,
            service: &Service,
            policy: &Option<PathPolicy>,
            paths: &[&Path],
            cancel: &CancellationToken,
        ) -> Result<super::super::policy::CompiledPolicy, RemoteError> {
            let compiled = NativeSnapshotPolicyCompiler.compile(service, policy, paths, cancel)?;
            self.calls += 1;
            if self.calls == 2 {
                self.cancel.cancel();
            }
            Ok(compiled)
        }
    }

    struct CancellingReplayWriteIo {
        cancel: CancellationToken,
        writes: AtomicUsize,
    }

    impl WriteIo for CancellingReplayWriteIo {
        fn write_atomic_if_unchanged(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            expected: &[u8],
            bytes: &[u8],
        ) -> Result<f64, RemoteError> {
            io::write_atomic_if_unchanged(policy, path, expected, bytes)
        }

        fn restore(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            content: io::Payload<'_>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            let mtime = io::restore(policy, path, content, current)?;
            if self.writes.fetch_add(1, Ordering::SeqCst) == 0 {
                self.cancel.cancel();
            }
            Ok(mtime)
        }
    }

    struct CountingReplayWriteIo {
        writes: AtomicUsize,
    }

    impl WriteIo for CountingReplayWriteIo {
        fn write_atomic_if_unchanged(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            expected: &[u8],
            bytes: &[u8],
        ) -> Result<f64, RemoteError> {
            io::write_atomic_if_unchanged(policy, path, expected, bytes)
        }

        fn restore(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            content: io::Payload<'_>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            self.writes.fetch_add(1, Ordering::SeqCst);
            io::restore(policy, path, content, current)
        }
    }

    struct BlockingReplayWriteIo {
        started: AtomicBool,
        release: StdMutex<mpsc::Receiver<()>>,
    }

    impl WriteIo for BlockingReplayWriteIo {
        fn write_atomic_if_unchanged(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            expected: &[u8],
            bytes: &[u8],
        ) -> Result<f64, RemoteError> {
            io::write_atomic_if_unchanged(policy, path, expected, bytes)
        }

        fn restore(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            content: io::Payload<'_>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            self.started.store(true, Ordering::SeqCst);
            self.release
                .lock()
                .expect("test release mutex is not poisoned")
                .recv()
                .expect("test release sender remains alive");
            io::restore(policy, path, content, current)
        }
    }

    #[cfg(unix)]
    struct ParentSwappingWriteIo {
        parent: PathBuf,
        outside: PathBuf,
        swapped: AtomicBool,
    }

    #[cfg(unix)]
    impl WriteIo for ParentSwappingWriteIo {
        fn write_atomic_if_unchanged(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            expected: &[u8],
            bytes: &[u8],
        ) -> Result<f64, RemoteError> {
            io::write_atomic_if_unchanged(policy, path, expected, bytes)
        }

        fn restore(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            content: io::Payload<'_>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            if !self.swapped.swap(true, Ordering::SeqCst) {
                std::fs::remove_dir_all(&self.parent).unwrap();
                std::os::unix::fs::symlink(&self.outside, &self.parent).unwrap();
            }
            io::restore(policy, path, content, current)
        }
    }

    fn expected(path: PathBuf, after: &[u8], reverted: Option<&[u8]>) -> SnapshotExpectedPath {
        SnapshotExpectedPath {
            path,
            after_hash: hash_bytes(after),
            reverted_hash: reverted.map(hash_bytes),
        }
    }

    fn restore(path: PathBuf, content_base64: &str) -> SnapshotRevertOperation {
        SnapshotRevertOperation::Restore {
            path,
            content_base64: Some(content_base64.to_owned()),
            staged_id: None,
            hash: None,
        }
    }

    async fn revert(
        service: &Arc<Service>,
        params: SnapshotRevertParams,
    ) -> Result<Value, RemoteError> {
        Arc::clone(service)
            .revert_snapshots(
                params,
                ResponseBudget::unbounded(),
                CancellationToken::new(),
            )
            .await
    }

    #[tokio::test]
    async fn capture_follows_regular_symlinks_and_treats_missing_or_directories_as_absent() {
        let (home, service) = fixture();
        let missing = home.join("missing");
        let directory = home.join("directory");
        std::fs::create_dir(&directory).unwrap();
        for path in [&missing, &directory] {
            let result = Arc::clone(&service)
                .capture_snapshot(
                    SnapshotCaptureParams {
                        path: path.clone(),
                        snapshot_max_bytes: None,
                    },
                    ResponseBudget::unbounded(),
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(result, json!({"exists":false}));
        }

        #[cfg(unix)]
        {
            let target = home.join("target");
            let link = home.join("link");
            std::fs::write(&target, b"contents").unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let result = Arc::clone(&service)
                .capture_snapshot(
                    SnapshotCaptureParams {
                        path: link,
                        snapshot_max_bytes: None,
                    },
                    ResponseBudget::unbounded(),
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(result["hash"], hash_bytes(b"contents"));
        }
    }

    /// A pre-cancelled capture is refused as CANCELLED instead of reporting
    /// the file's bytes, and leaves no path lock behind.
    #[tokio::test]
    async fn capture_refuses_a_pre_cancelled_call_before_reading() {
        let (home, service) = fixture();
        let path = home.join("file");
        std::fs::write(&path, b"contents").unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();

        let refused = Arc::clone(&service)
            .capture_snapshot(
                SnapshotCaptureParams {
                    path,
                    snapshot_max_bytes: None,
                },
                ResponseBudget::unbounded(),
                cancel,
            )
            .await;
        let code = refused.as_ref().err().map(|error| error.code.clone());
        let active = service.state.locks.active_paths();
        assert_eq!(
            (code.as_deref(), active),
            (Some(codes::CANCELLED), 0),
            "expected (code, active locks) = ({}, 0) | received: ({refused:?}, {active})",
            codes::CANCELLED
        );
    }

    fn pattern_bytes(len: usize) -> Vec<u8> {
        (0..len).map(|index| (index * 7 % 251) as u8).collect()
    }

    /// Uploads `bytes` the way the hub does: sequential bounded chunks.
    async fn upload_staged(service: &Arc<Service>, staged_id: &str, bytes: &[u8]) {
        let mut offset = 0_u64;
        for chunk in bytes.chunks(SNAPSHOT_CHUNK_MAX_BYTES as usize) {
            let result = Arc::clone(service)
                .stage_snapshot_chunk(
                    SnapshotStageChunkParams {
                        staged_id: staged_id.to_owned(),
                        offset,
                        content_base64: STANDARD.encode(chunk),
                    },
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            offset += chunk.len() as u64;
            assert_eq!(result["stagedBytes"], offset);
        }
    }

    /// Pulls a staged capture the way the hub does: sequential bounded chunks.
    async fn download_staged(service: &Arc<Service>, staged_id: &str) -> Vec<u8> {
        let mut downloaded = Vec::new();
        loop {
            let result = Arc::clone(service)
                .read_snapshot_chunk(
                    SnapshotReadChunkParams {
                        staged_id: staged_id.to_owned(),
                        offset: downloaded.len() as u64,
                        length: SNAPSHOT_CHUNK_MAX_BYTES,
                    },
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            let chunk = STANDARD
                .decode(result["contentBase64"].as_str().unwrap())
                .unwrap();
            if chunk.is_empty() {
                return downloaded;
            }
            downloaded.extend_from_slice(&chunk);
        }
    }

    #[tokio::test]
    async fn capture_refuses_a_file_past_the_requested_limit_and_names_size_and_limit() {
        let (home, service) = fixture();
        let oversized = home.join("oversized");
        std::fs::write(&oversized, vec![b'x'; 2048]).unwrap();
        let error = Arc::clone(&service)
            .capture_snapshot(
                SnapshotCaptureParams {
                    path: oversized.clone(),
                    snapshot_max_bytes: Some(1024),
                },
                ResponseBudget::unbounded(),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        let details = error.details.as_ref().unwrap();
        assert_eq!(
            (
                details["kind"].as_str(),
                details["sizeBytes"].as_u64(),
                details["limitBytes"].as_u64(),
            ),
            (Some("snapshot_too_large"), Some(2048), Some(1024)),
            "(snapshot.capture): expected snapshot_too_large naming size 2048 and limit 1024 | received: {error:?}"
        );
        assert!(
            error.message.contains("2048") && error.message.contains("1024"),
            "(snapshot.capture): the refusal must state the size and the limit | received: {}",
            error.message
        );
    }

    #[tokio::test]
    async fn capture_clamps_a_requested_limit_to_the_hard_ceiling() {
        assert_eq!(snapshot_limit_bytes(None), SNAPSHOT_DEFAULT_MAX_BYTES);
        assert_eq!(snapshot_limit_bytes(Some(5)), 5);
        assert_eq!(
            snapshot_limit_bytes(Some(u64::MAX)),
            SNAPSHOT_HARD_MAX_BYTES
        );
    }

    #[tokio::test]
    async fn capture_of_a_file_past_the_inline_size_stages_it_and_the_chunks_reassemble_it() {
        let (home, service) = fixture();
        let large = home.join("large.bin");
        let bytes = pattern_bytes(3 * 1024 * 1024 + 123);
        std::fs::write(&large, &bytes).unwrap();

        let result = Arc::clone(&service)
            .capture_snapshot(
                SnapshotCaptureParams {
                    path: large,
                    snapshot_max_bytes: None,
                },
                ResponseBudget::limited(4096),
                CancellationToken::new(),
            )
            .await
            .unwrap();

        assert!(
            result.get("contentBase64").is_none(),
            "(snapshot.capture): a staged capture must not inline its bytes | received keys: {:?}",
            result
                .as_object()
                .map(|object| object.keys().collect::<Vec<_>>())
        );
        assert_eq!(result["exists"], true);
        assert_eq!(result["sizeBytes"], bytes.len());
        assert_eq!(result["hash"], hash_bytes(&bytes));
        let staged_id = result["stagedId"].as_str().unwrap().to_owned();
        let downloaded = download_staged(&service, &staged_id).await;
        assert_eq!(
            downloaded.len(),
            bytes.len(),
            "(snapshot.read-chunk): expected {} downloaded bytes",
            bytes.len()
        );
        assert!(downloaded == bytes, "(snapshot.read-chunk): bytes differ");

        Arc::clone(&service)
            .release_snapshot(
                SnapshotReleaseParams { staged_id },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(service.state.stage.staged_count(), 0);
    }

    #[tokio::test]
    async fn capture_releases_its_staged_copy_when_the_response_cannot_be_sent() {
        let (home, service) = fixture();
        let large = home.join("large.bin");
        std::fs::write(&large, pattern_bytes(2 * 1024 * 1024)).unwrap();

        let error = Arc::clone(&service)
            .capture_snapshot(
                SnapshotCaptureParams {
                    path: large,
                    snapshot_max_bytes: None,
                },
                ResponseBudget::limited(16),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();

        assert_eq!(error.code, codes::FRAME_TOO_LARGE);
        assert_eq!(
            service.state.stage.staged_count(),
            0,
            "(snapshot.capture): a refused response must not leave a staged copy behind"
        );
    }

    #[tokio::test]
    async fn revert_restores_a_staged_upload_byte_identical() {
        let (home, service) = fixture();
        let path = home.join("restored.bin");
        std::fs::write(&path, b"after").unwrap();
        let bytes = pattern_bytes(20 * 1024 * 1024 + 11);
        upload_staged(&service, "upload-restore", &bytes).await;

        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![expected(path.clone(), b"after", None)],
                operations: vec![SnapshotRevertOperation::Restore {
                    path: path.clone(),
                    content_base64: None,
                    staged_id: Some("upload-restore".to_owned()),
                    hash: Some(hash_bytes(&bytes)),
                }],
            },
        )
        .await
        .unwrap();

        assert_eq!(result, json!({"revertedFiles":1}));
        let restored = std::fs::read(&path).unwrap();
        assert_eq!(restored.len(), bytes.len());
        assert!(
            restored == bytes,
            "(snapshot.revert): restored bytes differ"
        );
        let entry = lock(&service.state.ledger)
            .complete_entry("chat", &path)
            .unwrap();
        assert_eq!(
            (entry.sha256, entry.size),
            (hash_bytes(&bytes), bytes.len() as u64)
        );
    }

    #[tokio::test]
    async fn revert_refuses_a_staged_upload_with_the_wrong_hash_before_changing_anything() {
        let (home, service) = fixture();
        let small = home.join("small");
        let large = home.join("large.bin");
        std::fs::write(&small, b"after-small").unwrap();
        std::fs::write(&large, b"after-large").unwrap();
        let bytes = pattern_bytes(2 * 1024 * 1024);
        upload_staged(&service, "upload-corrupt", &bytes).await;

        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![
                    expected(small.clone(), b"after-small", None),
                    expected(large.clone(), b"after-large", None),
                ],
                operations: vec![
                    restore(small.clone(), "YmVmb3JlLXNtYWxs"),
                    SnapshotRevertOperation::Restore {
                        path: large.clone(),
                        content_base64: None,
                        staged_id: Some("upload-corrupt".to_owned()),
                        hash: Some(hash_bytes(b"not the uploaded bytes")),
                    },
                ],
            },
        )
        .await
        .unwrap_err();

        assert_eq!(
            error.details.as_ref().unwrap()["kind"],
            "snapshot_stage_corrupt",
            "(snapshot.revert): expected snapshot_stage_corrupt | received: {error:?}"
        );
        assert_eq!(
            std::fs::read(&small).unwrap(),
            b"after-small",
            "(snapshot.revert): the first operation must not run when a later upload fails verification"
        );
        assert_eq!(std::fs::read(&large).unwrap(), b"after-large");
    }

    #[tokio::test]
    async fn revert_refuses_a_missing_staged_upload_before_changing_anything() {
        let (home, service) = fixture();
        let small = home.join("small");
        let large = home.join("large.bin");
        std::fs::write(&small, b"after-small").unwrap();
        std::fs::write(&large, b"after-large").unwrap();

        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![
                    expected(small.clone(), b"after-small", None),
                    expected(large.clone(), b"after-large", None),
                ],
                operations: vec![
                    restore(small.clone(), "YmVmb3JlLXNtYWxs"),
                    SnapshotRevertOperation::Restore {
                        path: large,
                        content_base64: None,
                        staged_id: Some("never-uploaded".to_owned()),
                        hash: Some(hash_bytes(b"x")),
                    },
                ],
            },
        )
        .await
        .unwrap_err();

        assert_eq!(
            error.details.as_ref().unwrap()["kind"],
            "snapshot_stage_missing",
            "(snapshot.revert): expected snapshot_stage_missing | received: {error:?}"
        );
        assert_eq!(std::fs::read(&small).unwrap(), b"after-small");
    }

    #[tokio::test]
    async fn revert_refuses_an_operation_with_both_or_neither_content_source() {
        let (home, service) = fixture();
        let path = home.join("file");
        std::fs::write(&path, b"after").unwrap();
        let both = SnapshotRevertOperation::Restore {
            path: path.clone(),
            content_base64: Some("YQ==".to_owned()),
            staged_id: Some("up".to_owned()),
            hash: Some(hash_bytes(b"a")),
        };
        let neither = SnapshotRevertOperation::Restore {
            path: path.clone(),
            content_base64: None,
            staged_id: None,
            hash: None,
        };
        let staged_without_hash = SnapshotRevertOperation::Restore {
            path: path.clone(),
            content_base64: None,
            staged_id: Some("up".to_owned()),
            hash: None,
        };
        for (label, operation) in [
            ("both", both),
            ("neither", neither),
            ("stagedId without hash", staged_without_hash),
        ] {
            let error = revert(
                &service,
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after", None)],
                    operations: vec![operation],
                },
            )
            .await
            .unwrap_err();
            assert_eq!(
                error.code,
                codes::INVALID_PARAMS,
                "(snapshot.revert {label}): expected INVALID_PARAMS | received: {error:?}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), b"after");
        }
    }

    #[tokio::test]
    async fn capture_preflights_its_frame() {
        let (home, service) = fixture();
        let framed = home.join("framed");
        std::fs::write(&framed, vec![b'x'; 1024]).unwrap();
        let error = Arc::clone(&service)
            .capture_snapshot(
                SnapshotCaptureParams {
                    path: framed,
                    snapshot_max_bytes: None,
                },
                ResponseBudget::limited(128),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::FRAME_TOO_LARGE);
    }

    #[tokio::test]
    async fn hash_uses_sha256_raw_bytes_and_returns_null_for_an_absent_path() {
        let (home, service) = fixture();
        let present = home.join("bytes");
        std::fs::write(&present, [0, 255, 1]).unwrap();
        let present = Arc::clone(&service)
            .hash_snapshot(
                SnapshotHashParams { path: present },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(present["hash"], hash_bytes(&[0, 255, 1]));
        let absent = Arc::clone(&service)
            .hash_snapshot(
                SnapshotHashParams {
                    path: home.join("absent"),
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(absent["hash"].is_null());
        std::fs::create_dir(home.join("directory")).unwrap();
        let directory = Arc::clone(&service)
            .hash_snapshot(
                SnapshotHashParams {
                    path: home.join("directory"),
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(directory["hash"].is_null());
    }

    #[tokio::test]
    async fn hash_reports_size_and_modification_time_of_a_present_file_only() {
        let (home, service) = fixture();
        let present = home.join("stat-bytes");
        std::fs::write(&present, [1, 2, 3, 4, 5]).unwrap();
        let before_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            * 1000.0;
        let result = Arc::clone(&service)
            .hash_snapshot(
                SnapshotHashParams { path: present },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(result["size"], 5, "expected size 5 | received {result}");
        assert_eq!(result["symlink"], false, "received {result}");
        let modified = result["modifiedAtMs"].as_f64().unwrap();
        // The file was written a moment before `before_ms` was read; a second of
        // slack covers coarse filesystem timestamps without hiding a wrong unit.
        assert!(
            (before_ms - 5_000.0..=before_ms + 1_000.0).contains(&modified),
            "expected modifiedAtMs within seconds of {before_ms} | received {modified}"
        );

        let absent = Arc::clone(&service)
            .hash_snapshot(
                SnapshotHashParams {
                    path: home.join("stat-absent"),
                },
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert!(
            absent.get("size").is_none() && absent.get("modifiedAtMs").is_none(),
            "an absent path has no stat | received {absent}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hash_flags_a_symlink_instead_of_reporting_its_target_as_a_file() {
        let (home, service) = fixture();
        let target = home.join("link-target");
        std::fs::write(&target, b"target").unwrap();
        let link = home.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let result = Arc::clone(&service)
            .hash_snapshot(SnapshotHashParams { path: link }, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(
            result["symlink"], true,
            "expected a symlink flag | received {result}"
        );
    }

    #[test]
    fn a_cancel_during_the_final_hash_refuses_an_already_reverted_retry() {
        let cancel = CancellationToken::new();
        let path = PathBuf::from("already-reverted");
        let expected = vec![expected(path, b"after", Some(b"before"))];
        let mut hasher = CancellingLastHash {
            values: vec![Some(hash_bytes(b"before"))],
            cancel: cancel.clone(),
        };
        let policy = PathPolicy::default().compile().unwrap();
        let error = plan_replay(&policy, &expected, &[], &cancel, &mut hasher)
            .err()
            .expect("the cancelled check must not plan a replay");
        assert_eq!(error.code, codes::CANCELLED);
    }

    #[tokio::test]
    async fn replay_reverses_repeated_paths_and_refreshes_the_ledger() {
        let (home, service) = fixture();
        let path = home.join("file");
        std::fs::write(&path, b"after").unwrap();
        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![expected(path.clone(), b"after", Some(b"zero"))],
                operations: vec![
                    restore(path.clone(), "b25l"),
                    restore(path.clone(), "emVybw=="),
                ],
            },
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"revertedFiles":1}));
        assert_eq!(std::fs::read(&path).unwrap(), b"zero");
        let entry = lock(&service.state.ledger)
            .complete_entry("chat", &path)
            .unwrap();
        assert_eq!(entry.sha256, hash_bytes(b"zero"));
    }

    #[tokio::test]
    async fn create_replay_tolerates_an_already_absent_file_with_a_missing_parent() {
        let (home, service) = fixture();
        let path = home.join("missing/created");
        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![SnapshotExpectedPath {
                    path: path.clone(),
                    after_hash: ABSENT_HASH.to_owned(),
                    reverted_hash: None,
                }],
                operations: vec![SnapshotRevertOperation::Create { path }],
            },
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"revertedFiles":1}));
        assert!(!home.join("missing").exists());
    }

    #[tokio::test]
    async fn move_replay_restores_the_source_rekeys_then_refreshes_its_bytes() {
        let (home, service) = fixture();
        let source = home.join("source");
        let moved_to = home.join("moved");
        std::fs::write(&moved_to, b"after-move").unwrap();
        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![
                    SnapshotExpectedPath {
                        path: source.clone(),
                        after_hash: ABSENT_HASH.to_owned(),
                        reverted_hash: Some(hash_bytes(b"before-move")),
                    },
                    SnapshotExpectedPath {
                        path: moved_to.clone(),
                        after_hash: hash_bytes(b"after-move"),
                        reverted_hash: Some(ABSENT_HASH.to_owned()),
                    },
                ],
                operations: vec![SnapshotRevertOperation::Move {
                    path: source.clone(),
                    moved_to: moved_to.clone(),
                    content_base64: Some("YmVmb3JlLW1vdmU=".to_owned()),
                    staged_id: None,
                    hash: None,
                }],
            },
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"revertedFiles":1}));
        assert_eq!(std::fs::read(&source).unwrap(), b"before-move");
        assert!(!moved_to.exists());
        let entry = lock(&service.state.ledger)
            .complete_entry("chat", &source)
            .unwrap();
        assert_eq!(entry.sha256, hash_bytes(b"before-move"));
    }

    #[tokio::test]
    async fn already_reverted_retries_are_noops_but_a_half_reverted_move_conflicts() {
        let (home, service) = fixture();
        let retry = home.join("retry");
        std::fs::write(&retry, b"before").unwrap();
        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![expected(retry.clone(), b"after", Some(b"before"))],
                operations: vec![restore(retry.clone(), "YmVmb3Jl")],
            },
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"revertedFiles":1}));
        assert_eq!(std::fs::read(&retry).unwrap(), b"before");

        let pending = home.join("pending");
        let restored = home.join("restored");
        std::fs::write(&pending, b"after-one").unwrap();
        std::fs::write(&restored, b"before-two").unwrap();
        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![
                    expected(pending.clone(), b"after-one", Some(b"before-one")),
                    expected(restored.clone(), b"after-two", Some(b"before-two")),
                ],
                operations: vec![SnapshotRevertOperation::Move {
                    path: restored.clone(),
                    moved_to: pending.clone(),
                    content_base64: Some("YmVmb3JlLXR3bw==".to_owned()),
                    staged_id: None,
                    hash: None,
                }],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "snapshot_conflict");
        assert!(error.message.contains(&restored.display().to_string()));
        assert_eq!(std::fs::read(&pending).unwrap(), b"after-one");
        assert_eq!(std::fs::read(&restored).unwrap(), b"before-two");
    }

    /// Saves a file the way an editor would, just before the undo writes
    /// `before_writing`: after its check of the whole set, once.
    struct SavingDuringReplayWriteIo {
        before_writing: PathBuf,
        save_to: PathBuf,
        saved: AtomicBool,
    }

    impl SavingDuringReplayWriteIo {
        fn fixture(before_writing: &str, save_to: &str) -> (ScratchDir, ScratchDir, Arc<Service>) {
            let files = scratch_dir("snapshot-save-during-replay");
            let (home, service) = fixture_with_write_io(Arc::new(Self {
                before_writing: files.join(before_writing),
                save_to: files.join(save_to),
                saved: AtomicBool::new(false),
            }));
            (files, home, service)
        }
    }

    impl WriteIo for SavingDuringReplayWriteIo {
        fn write_atomic_if_unchanged(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            expected: &[u8],
            bytes: &[u8],
        ) -> Result<f64, RemoteError> {
            io::write_atomic_if_unchanged(policy, path, expected, bytes)
        }

        fn restore(
            &self,
            policy: &super::super::policy::CompiledPolicy,
            path: &Path,
            content: io::Payload<'_>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            if path == self.before_writing && !self.saved.swap(true, Ordering::SeqCst) {
                std::fs::write(&self.save_to, b"saved meanwhile").unwrap();
            }
            io::restore(policy, path, content, current)
        }
    }

    fn state(path: &Path, after: Option<&[u8]>, before: Option<&[u8]>) -> SnapshotExpectedPath {
        let hash = |content: Option<&[u8]>| content.map_or(ABSENT_HASH.to_owned(), hash_bytes);
        SnapshotExpectedPath {
            path: path.to_path_buf(),
            after_hash: hash(after),
            reverted_hash: Some(hash(before)),
        }
    }

    fn revert_params(
        root: Option<&Path>,
        expected: Vec<SnapshotExpectedPath>,
        operations: Vec<SnapshotRevertOperation>,
    ) -> SnapshotRevertParams {
        SnapshotRevertParams {
            chat_id: "chat".to_owned(),
            containment_root: root.map(Path::to_path_buf),
            expected,
            operations,
        }
    }

    fn assert_conflict_on(result: Result<Value, RemoteError>, path: &Path) {
        let error = result.expect_err("a file saved during the undo is a conflict");
        assert_eq!(
            error.details,
            snapshot_conflict(path).details,
            "received: {error:?}"
        );
        assert_eq!(error.message, snapshot_conflict(path).message);
        assert_eq!(
            std::fs::read(path).unwrap(),
            b"saved meanwhile",
            "the save must survive"
        );
    }

    /// The first restore goes through, the second meets a save that landed
    /// after the check of the whole set. Once that file is put back, the same
    /// undo finishes.
    #[tokio::test]
    async fn revert_keeps_a_file_saved_during_the_undo_and_a_retry_finishes_it() {
        for confined in [false, true] {
            for after in [Some(b"after".as_slice()), None] {
                let (files, _home, service) =
                    SavingDuringReplayWriteIo::fixture("second", "second");
                let [first, second] = ["first", "second"].map(|name| files.join(name));
                std::fs::write(&first, b"after").unwrap();
                if let Some(after) = after {
                    std::fs::write(&second, after).unwrap();
                }
                let params = || {
                    revert_params(
                        confined.then_some(&*files),
                        vec![
                            state(&first, Some(b"after"), Some(b"before")),
                            state(&second, after, Some(b"before")),
                        ],
                        vec![
                            restore(first.clone(), "YmVmb3Jl"),
                            restore(second.clone(), "YmVmb3Jl"),
                        ],
                    )
                };

                assert_conflict_on(revert(&service, params()).await, &second);
                assert_eq!(std::fs::read(&first).unwrap(), b"before");

                std::fs::remove_file(&second).unwrap();
                if let Some(after) = after {
                    std::fs::write(&second, after).unwrap();
                }
                let retried = revert(&service, params()).await.unwrap();
                assert_eq!(retried, json!({"revertedFiles":2}));
                assert_eq!(std::fs::read(&first).unwrap(), b"before");
                assert_eq!(std::fs::read(&second).unwrap(), b"before");
            }
        }
    }

    #[tokio::test]
    async fn revert_keeps_a_created_file_saved_during_the_undo() {
        let (files, _home, service) = SavingDuringReplayWriteIo::fixture("first", "created");
        let [first, created] = ["first", "created"].map(|name| files.join(name));
        std::fs::write(&first, b"after").unwrap();
        std::fs::write(&created, b"after").unwrap();

        let result = revert(
            &service,
            revert_params(
                None,
                vec![
                    state(&first, Some(b"after"), Some(b"before")),
                    state(&created, Some(b"after"), None),
                ],
                vec![
                    restore(first, "YmVmb3Jl"),
                    SnapshotRevertOperation::Create {
                        path: created.clone(),
                    },
                ],
            ),
        )
        .await;

        assert_conflict_on(result, &created);
    }

    /// Undoing a move checks the moved file, the name it goes back to, and the
    /// file again before its content is replaced.
    #[tokio::test]
    async fn revert_keeps_a_save_on_either_side_of_a_move() {
        for (before_writing, save_to) in [
            ("first", "moved"),
            ("first", "source"),
            ("source", "source"),
        ] {
            let (files, _home, service) =
                SavingDuringReplayWriteIo::fixture(before_writing, save_to);
            let [first, source, moved] = ["first", "source", "moved"].map(|name| files.join(name));
            std::fs::write(&first, b"after").unwrap();
            std::fs::write(&moved, b"after").unwrap();

            let result = revert(
                &service,
                revert_params(
                    None,
                    vec![
                        state(&first, Some(b"after"), Some(b"before")),
                        state(&source, None, Some(b"before")),
                        state(&moved, Some(b"after"), None),
                    ],
                    vec![
                        restore(first, "YmVmb3Jl"),
                        SnapshotRevertOperation::Move {
                            path: source,
                            moved_to: moved,
                            content_base64: Some("YmVmb3Jl".to_owned()),
                            staged_id: None,
                            hash: None,
                        },
                    ],
                ),
            )
            .await;

            assert_conflict_on(result, &files.join(save_to));
        }
    }

    /// The turn edited `first`, then `second`, then `first` again. Stopping at
    /// `second` must not leave the middle content of `first` behind, which no
    /// retry could tell from an outside change.
    #[tokio::test]
    async fn stopped_revert_leaves_no_intermediate_content() {
        let (files, _home, service) = SavingDuringReplayWriteIo::fixture("second", "second");
        let [first, second] = ["first", "second"].map(|name| files.join(name));
        std::fs::write(&first, b"after").unwrap();
        std::fs::write(&second, b"after").unwrap();
        let params = || {
            revert_params(
                None,
                vec![
                    state(&first, Some(b"after"), Some(b"zero")),
                    state(&second, Some(b"after"), Some(b"before")),
                ],
                vec![
                    restore(first.clone(), "bWlkZGxl"),
                    restore(second.clone(), "YmVmb3Jl"),
                    restore(first.clone(), "emVybw=="),
                ],
            )
        };

        assert_conflict_on(revert(&service, params()).await, &second);
        assert_eq!(std::fs::read(&first).unwrap(), b"after");

        std::fs::write(&second, b"after").unwrap();
        revert(&service, params()).await.unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"zero");
        assert_eq!(std::fs::read(&second).unwrap(), b"before");
    }

    #[test]
    fn moves_connect_the_paths_they_share() {
        let moved = |path: &str, moved_to: &str| SnapshotRevertOperation::Move {
            path: path.into(),
            moved_to: moved_to.into(),
            content_base64: Some(String::new()),
            staged_id: None,
            hash: None,
        };
        let operations = [
            moved("a", "b"),
            moved("x", "y"),
            restore("alone".into(), ""),
            moved("c", "d"),
            moved("b", "c"),
        ];
        let sets = paths_connected_by_moves(&operations);
        let set = |path: &str| sets.get(Path::new(path)).copied();
        assert!(set("a").is_some());
        for path in ["b", "c", "d"] {
            assert_eq!(set(path), set("a"), "expected {path} connected to a");
        }
        assert_eq!(set("x"), set("y"));
        assert_ne!(set("x"), set("a"));
        assert_eq!(set("alone"), None);
    }

    /// A large file that was only moved is moved back, not written again.
    #[tokio::test]
    async fn pure_move_of_a_staged_file_is_not_written_a_second_time() {
        let writes = Arc::new(CountingReplayWriteIo {
            writes: AtomicUsize::new(0),
        });
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let [source, moved] = ["source", "moved"].map(|name| home.join(name));
        std::fs::write(&moved, b"content").unwrap();
        upload_staged(&service, "upload-move", b"content").await;

        revert(
            &service,
            revert_params(
                None,
                vec![
                    state(&source, None, Some(b"content")),
                    state(&moved, Some(b"content"), None),
                ],
                vec![SnapshotRevertOperation::Move {
                    path: source.clone(),
                    moved_to: moved.clone(),
                    content_base64: None,
                    staged_id: Some("upload-move".to_owned()),
                    hash: Some(hash_bytes(b"content")),
                }],
            ),
        )
        .await
        .unwrap();

        assert_eq!(std::fs::read(&source).unwrap(), b"content");
        assert!(!moved.exists());
        assert_eq!(writes.writes.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn partial_replay_failure_returns_an_error_after_an_earlier_mutation() {
        let (home, service) = fixture();
        let first = home.join("first");
        let source = home.join("source");
        let destination = home.join("destination");
        std::fs::write(&first, b"after-first").unwrap();
        std::fs::write(&source, b"source").unwrap();
        std::fs::write(&destination, b"destination").unwrap();
        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![
                    expected(first.clone(), b"after-first", Some(b"before-first")),
                    expected(source.clone(), b"source", None),
                    expected(destination.clone(), b"destination", None),
                ],
                operations: vec![
                    restore(first.clone(), "YmVmb3JlLWZpcnN0"),
                    SnapshotRevertOperation::Move {
                        path: source,
                        moved_to: destination,
                        content_base64: Some("c291cmNl".to_owned()),
                        staged_id: None,
                        hash: None,
                    },
                ],
            },
        )
        .await
        .unwrap_err();
        assert_ne!(error.code, codes::CANCELLED);
        assert_eq!(std::fs::read(&first).unwrap(), b"before-first");
    }

    #[tokio::test]
    async fn cancellation_after_the_first_replay_operation_completes_the_replay() {
        let cancel = CancellationToken::new();
        let (home, service) = fixture_with_write_io(Arc::new(CancellingReplayWriteIo {
            cancel: cancel.clone(),
            writes: AtomicUsize::new(0),
        }));
        let first = home.join("first");
        let second = home.join("second");
        std::fs::write(&first, b"after-first").unwrap();
        std::fs::write(&second, b"after-second").unwrap();
        let result = Arc::clone(&service)
            .revert_snapshots(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![
                        expected(first.clone(), b"after-first", Some(b"before-first")),
                        expected(second.clone(), b"after-second", Some(b"before-second")),
                    ],
                    operations: vec![
                        restore(first.clone(), "YmVmb3JlLWZpcnN0"),
                        restore(second.clone(), "YmVmb3JlLXNlY29uZA=="),
                    ],
                },
                ResponseBudget::unbounded(),
                cancel.clone(),
            )
            .await
            .unwrap();
        assert_eq!(result, json!({"revertedFiles":2}));
        assert!(cancel.is_cancelled());
        assert_eq!(std::fs::read(first).unwrap(), b"before-first");
        assert_eq!(std::fs::read(second).unwrap(), b"before-second");
    }

    #[tokio::test]
    async fn consent_revoked_after_hashing_refuses_before_any_replay_write() {
        let writes = Arc::new(CountingReplayWriteIo {
            writes: AtomicUsize::new(0),
        });
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let path = home.join("after");
        std::fs::write(&path, b"after").unwrap();
        let error = Arc::clone(&service)
            .revert_snapshots_with_hasher(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after", Some(b"before"))],
                    operations: vec![restore(path.clone(), "YmVmb3Jl")],
                },
                ResponseBudget::unbounded(),
                CancellationToken::new(),
                RevokingSnapshotHasher {
                    home: home.to_path_buf(),
                    revoked: false,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::DENIED);
        assert_eq!(writes.writes.load(Ordering::SeqCst), 0);
        assert_eq!(std::fs::read(path).unwrap(), b"after");
    }

    #[tokio::test]
    async fn cancellation_during_the_final_policy_check_refuses_before_replay_writes() {
        let cancel = CancellationToken::new();
        let writes = Arc::new(CountingReplayWriteIo {
            writes: AtomicUsize::new(0),
        });
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let path = home.join("after");
        std::fs::write(&path, b"after").unwrap();
        let error = Arc::clone(&service)
            .revert_snapshots_with_components(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after", Some(b"before"))],
                    operations: vec![restore(path.clone(), "YmVmb3Jl")],
                },
                ResponseBudget::unbounded(),
                cancel.clone(),
                NativeSnapshotHasher,
                CancellingFinalPolicyCompiler {
                    cancel: cancel.clone(),
                    calls: 0,
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::CANCELLED);
        assert_eq!(writes.writes.load(Ordering::SeqCst), 0);
        assert_eq!(std::fs::read(path).unwrap(), b"after");
    }

    #[tokio::test]
    async fn cancellation_during_the_final_policy_check_refuses_an_already_reverted_retry() {
        let (home, service) = fixture();
        let path = home.join("already-reverted");
        std::fs::write(&path, b"before").unwrap();
        let cancel = CancellationToken::new();
        let error = Arc::clone(&service)
            .revert_snapshots_with_components(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after", Some(b"before"))],
                    operations: vec![restore(path.clone(), "YmVmb3Jl")],
                },
                ResponseBudget::unbounded(),
                cancel.clone(),
                NativeSnapshotHasher,
                CancellingFinalPolicyCompiler { cancel, calls: 0 },
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, codes::CANCELLED);
        assert_eq!(std::fs::read(path).unwrap(), b"before");
    }

    #[tokio::test]
    async fn a_dropped_revert_call_keeps_its_path_lock_until_replay_finishes() {
        let (release_tx, release_rx) = mpsc::channel();
        let write_io = Arc::new(BlockingReplayWriteIo {
            started: AtomicBool::new(false),
            release: StdMutex::new(release_rx),
        });
        let (home, service) = fixture_with_write_io(Arc::clone(&write_io) as Arc<dyn WriteIo>);
        let path = home.join("held");
        std::fs::write(&path, b"after").unwrap();
        let task_service = Arc::clone(&service);
        let task_path = path.clone();
        let task = tokio::spawn(async move {
            task_service
                .revert_snapshots(
                    SnapshotRevertParams {
                        chat_id: "chat".to_owned(),
                        containment_root: None,
                        expected: vec![expected(task_path.clone(), b"after", Some(b"before"))],
                        operations: vec![restore(task_path, "YmVmb3Jl")],
                    },
                    ResponseBudget::unbounded(),
                    CancellationToken::new(),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while !write_io.started.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the replay must reach the blocking write");
        task.abort();
        let error = task.await.unwrap_err();
        assert!(error.is_cancelled());
        assert_eq!(service.state.locks.active_paths(), 1);
        release_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while service.state.locks.active_paths() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the blocking replay releases its lock after completion");
        assert_eq!(std::fs::read(path).unwrap(), b"before");
    }

    #[tokio::test]
    async fn a_capture_waiting_for_a_path_lock_rechecks_revoked_consent() {
        let (home, service) = fixture();
        let path = home.join("private");
        std::fs::write(&path, b"private").unwrap();
        let cancel = CancellationToken::new();
        let held = service
            .state
            .locks
            .acquire(vec![path.clone()], &cancel)
            .await
            .unwrap();
        let pending = Arc::clone(&service).capture_snapshot(
            SnapshotCaptureParams {
                path,
                snapshot_max_bytes: None,
            },
            ResponseBudget::unbounded(),
            cancel,
        );
        tokio::pin!(pending);
        assert!(
            std::future::poll_fn(|context| std::task::Poll::Ready(
                pending.as_mut().poll(context).is_pending()
            ))
            .await
        );
        write_runtime_slot_config(
            RuntimeSlot::Host,
            &home,
            &[("allow", Some(json!({"fsRead":false})))],
        )
        .unwrap();
        drop(held);
        let error = pending.await.unwrap_err();
        assert_eq!(error.code, codes::DENIED);
        assert_eq!(service.state.locks.active_paths(), 0);
    }

    #[tokio::test]
    async fn concurrent_capture_and_revert_serialize_on_the_same_path() {
        let (home, service) = fixture();
        let path = home.join("contended");
        std::fs::write(&path, b"after").unwrap();
        let held = service
            .state
            .locks
            .acquire(vec![path.clone()], &CancellationToken::new())
            .await
            .unwrap();
        let capture_service = Arc::clone(&service);
        let capture_path = path.clone();
        let capture = tokio::spawn(async move {
            capture_service
                .capture_snapshot(
                    SnapshotCaptureParams {
                        path: capture_path,
                        snapshot_max_bytes: None,
                    },
                    ResponseBudget::unbounded(),
                    CancellationToken::new(),
                )
                .await
        });
        tokio::task::yield_now().await;
        let revert_service = Arc::clone(&service);
        let revert_path = path.clone();
        let replay = tokio::spawn(async move {
            revert(
                &revert_service,
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(revert_path.clone(), b"after", Some(b"before"))],
                    operations: vec![restore(revert_path, "YmVmb3Jl")],
                },
            )
            .await
        });
        tokio::task::yield_now().await;
        drop(held);
        let captured = tokio::time::timeout(Duration::from_secs(2), capture)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let reverted = tokio::time::timeout(Duration::from_secs(2), replay)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(captured["hash"], hash_bytes(b"after"));
        assert_eq!(reverted, json!({"revertedFiles":1}));
        assert_eq!(std::fs::read(&path).unwrap(), b"before");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revert_uses_the_typescript_containment_error_for_a_symlink_escape() {
        let (home, service) = fixture();
        let root = home.join("root");
        let outside = scratch_dir("snapshot-outside");
        std::fs::create_dir(&root).unwrap();
        let link = root.join("escape");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let escaped = link.join("file");
        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: Some(root.clone()),
                expected: vec![SnapshotExpectedPath {
                    path: escaped.clone(),
                    after_hash: ABSENT_HASH.to_owned(),
                    reverted_hash: None,
                }],
                operations: vec![SnapshotRevertOperation::Create {
                    path: escaped.clone(),
                }],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.message,
            format!(
                "Path \"{}\" is outside the chat working directory. Use a path inside \"{}\".",
                escaped.display(),
                root.display()
            )
        );
        assert_eq!(error.details.unwrap()["kind"], "path_access");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_parent_swap_after_initial_containment_cannot_escape_the_snapshot_root() {
        let home = scratch_dir("snapshot-parent-swap");
        let root = home.join("root");
        let parent = root.join("inside");
        let outside = scratch_dir("snapshot-parent-swap-outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&parent).unwrap();
        let path = parent.join("file");
        std::fs::write(&path, b"after").unwrap();
        let write_io = ParentSwappingWriteIo {
            parent,
            outside: outside.to_path_buf(),
            swapped: AtomicBool::new(false),
        };
        let (_runtime_home, service) = fixture_with_write_io(Arc::new(write_io));
        let error = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: Some(root),
                expected: vec![expected(path.clone(), b"after", Some(b"before"))],
                operations: vec![restore(path, "YmVmb3Jl")],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!outside.join("file").exists());
    }

    #[test]
    fn base64_restore_matches_nodes_permissive_utf16_buffer_decoding() {
        for (encoded, decoded) in [
            ("TQ", b"M".as_slice()),
            ("TWE===", b"Ma".as_slice()),
            ("T!W@E#", b"Ma".as_slice()),
            ("-_8", &[251, 255][..]),
            ("A===", b"".as_slice()),
            ("AA=A", &[0][..]),
            ("\u{0154}Q==", b"M".as_slice()),
            ("\u{ff34}Q==", &[225][..]),
            ("💖TQ==", b"".as_slice()),
            ("T\u{013d}Q==", b"".as_slice()),
        ] {
            assert_eq!(decode_node_base64(encoded), decoded, "{encoded}");
        }
    }
}
