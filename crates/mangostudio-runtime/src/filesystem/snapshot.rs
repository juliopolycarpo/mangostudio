//! Capture, hash, and reverse replay of filesystem checkpoint snapshots.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use mango_protocol::error::{RemoteError, codes};
use mango_protocol::session::CallContext;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::access::Access;
use super::freshness::{ContentDigest, ReadObservation};
use super::io;
use super::params::{
    SnapshotCaptureParams, SnapshotExpectedPath, SnapshotHashParams, SnapshotReadChunkParams,
    SnapshotReleaseParams, SnapshotRevertOperation, SnapshotRevertParams, SnapshotStageChunkParams,
};
use super::policy::PathPolicy;
use super::service::{
    Before, ResponseBudget, Service, before_json, run_locked, snapshot_limit, snapshot_limit_bytes,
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
            return Ok(CapturedFile::Inline(observed));
        }
        let mut source = io::open_regular_for_streaming(policy, path)?;
        let access = Access::of(&source).map_err(io::io_error)?;
        let staged = self
            .state
            .stage
            .stage_stream(&mut source, size, max_bytes, cancel)
            .map_err(|error| oversized_while_streaming(path, max_bytes, error))?;
        let guard = StagedGuard::new(&self.state.stage, staged);
        Ok(CapturedFile::Staged(guard, access))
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
            let bytes = decode_content(&params.content_base64, "stage a snapshot chunk")?;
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
            let Replay { steps, mut current } = plan_replay(
                &policy,
                &params.expected,
                &params.operations,
                &cancel,
                &mut hasher,
            )?;
            // An upload the hub got wrong must fail here, before the first
            // mutation, not as a half-applied replay.
            verify_staged_sources(&self.state.stage, &steps, &cancel)?;
            // The expected-state pass is the last safe cancellation point. The
            // replay below is one reverse transaction from the caller's point
            // of view: it ends only where a step cannot be done.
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
            refuse_directories_that_stay(&policy, &params.operations, &steps, &current)?;
            refuse_files_where_a_directory_goes(&steps, &current)?;
            for step in &steps {
                if step.puts_back_a_file(&current) {
                    refuse_file_above(step.path, &current)?;
                    remove_emptied_directory(&policy, step.path)?;
                }
                run_step(&self, &policy, &params.chat_id, step, &mut current)?;
            }
            Ok(result)
        })
        .await
    }
}

/// A file's pre-mutation bytes and mode as a checkpoint records them.
pub(super) enum CapturedFile<'a> {
    /// Small enough to ride in the response as base64.
    Inline(io::Observed),
    /// Held in the staging area; the response names it and the hub pulls it.
    Staged(StagedGuard<'a>, Access),
}

impl CapturedFile<'_> {
    /// The SHA-256 of the captured bytes.
    pub(super) fn sha256(&self) -> String {
        match self {
            Self::Inline(observed) => io::sha256_hex(&observed.bytes),
            Self::Staged(guard, _) => guard.staged.sha256.clone(),
        }
    }

    /// The `before` value of a `mutations[]` record.
    pub(super) fn json(&self) -> Value {
        match self {
            Self::Inline(observed) => before_json(Some(Before::of(observed))),
            Self::Staged(guard, access) => {
                let mut before = json!({
                    "exists": true,
                    "hash": guard.staged.sha256,
                    "sizeBytes": guard.staged.size,
                    "stagedId": guard.staged.id,
                });
                if let Some(mode) = access.mode() {
                    before["mode"] = json!(mode);
                }
                if let Some(owner) = access.ownership() {
                    before["owner"] = json!(owner);
                }
                before
            }
        }
    }

    /// Keeps a staged copy alive past this value, because the response that
    /// names it is being returned. A capture that errors instead drops the
    /// guard, which releases the copy nobody will ever pull.
    pub(super) fn keep_staged(self) {
        if let Self::Staged(guard, _) = self {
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
#[derive(Clone, Copy)]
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
                ..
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

    /// The access to give the restored file, when the capture has it.
    fn access(&self) -> Option<Access> {
        match self {
            Self::Create { .. } => None,
            Self::Restore { mode, owner, .. } | Self::Move { mode, owner, .. } => {
                Access::recorded(*mode, owner.clone())
            }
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

/// One change of a revert. A move takes two, so an undo that stops between them
/// is in a state of its own.
struct Step<'a> {
    path: &'a Path,
    change: Change<'a>,
}

enum Change<'a> {
    RenameFrom(&'a Path),
    Write {
        source: RestoreSource<'a>,
        sha256: String,
        access: Option<Access>,
    },
    Delete,
}

/// What every path of a revert holds: a SHA-256, or [`ABSENT_HASH`].
type PathStates<'a> = HashMap<&'a Path, String>;

impl Step<'_> {
    fn changes(&self, states: &PathStates<'_>) -> bool {
        let content = match &self.change {
            // Something else removed the file since: there is nothing to move,
            // and the content to write is known.
            Change::RenameFrom(from) => return states[from] != ABSENT_HASH,
            Change::Write { sha256, .. } => sha256,
            Change::Delete => ABSENT_HASH,
        };
        states[self.path] != content
    }

    /// Whether the step needs its name free of a directory.
    fn puts_back_a_file(&self, states: &PathStates<'_>) -> bool {
        !matches!(self.change, Change::Delete) && states[self.path] == ABSENT_HASH
    }
}

impl<'a> Step<'a> {
    fn apply(&self, states: &mut PathStates<'a>) {
        let content = match &self.change {
            Change::RenameFrom(from) => states
                .insert(from, ABSENT_HASH.to_owned())
                .unwrap_or_else(|| ABSENT_HASH.to_owned()),
            Change::Write { sha256, .. } => sha256.clone(),
            Change::Delete => ABSENT_HASH.to_owned(),
        };
        states.insert(self.path, content);
    }
}

/// The steps a revert still has to run, and what the paths hold before them.
struct Replay<'a> {
    steps: Vec<Step<'a>>,
    current: PathStates<'a>,
}

/// Finds out how far an earlier attempt at this revert got, and returns the
/// steps that are left.
///
/// Every step has a known result, so the content of all paths is known after
/// each of them, starting from what the message left. The revert goes on from
/// the first of those states that the disk is in; two equal states lead to the
/// same end. A disk in none of them was changed by somebody else, which is a
/// conflict. Paths that cannot affect each other ([`connected_paths`]) are
/// compared separately.
fn plan_replay<'a>(
    policy: &super::policy::CompiledPolicy,
    expected: &'a [SnapshotExpectedPath],
    operations: &'a [SnapshotRevertOperation],
    cancel: &CancellationToken,
    hasher: &mut impl SnapshotHasher,
) -> Result<Replay<'a>, RemoteError> {
    let mut current = PathStates::new();
    let paths = expected.iter().map(|entry| entry.path.as_path());
    for path in paths.chain(operations.iter().flat_map(SnapshotRevertOperation::paths)) {
        if !current.contains_key(path) {
            let observed = hasher.hash_if_present(policy, path, cancel)?;
            current.insert(path, observed.unwrap_or_else(|| ABSENT_HASH.to_owned()));
        }
    }
    // This must be after the final expected-state hash, including idempotent
    // retries, and before replay starts.
    io::check_cancel(cancel)?;
    // A path the hub says nothing about counts as unchanged.
    let mut states = current.clone();
    states.extend(
        expected
            .iter()
            .map(|entry| (entry.path.as_path(), entry.after_hash.clone())),
    );

    let set_of = connected_paths(expected, operations);
    let mut sets: BTreeMap<usize, (Vec<&Path>, Vec<&SnapshotRevertOperation>)> = BTreeMap::new();
    for (path, set) in &set_of {
        sets.entry(*set).or_default().0.push(path);
    }
    for operation in operations {
        let set = set_of[operation.path()];
        sets.entry(set).or_default().1.push(operation);
    }
    let mut steps = Vec::new();
    let mut unmatched = HashSet::new();
    for (paths, operations) in sets.values() {
        let mut differing: HashSet<&Path> = paths.iter().copied().collect();
        let mut compare = |states: &PathStates<'_>| {
            differing.retain(|path| states[path] != current[path]);
            paths.iter().all(|path| states[path] == current[path])
        };
        let mut resumed = compare(&states);
        for step in steps_of(operations)? {
            if !step.changes(&states) {
                continue;
            }
            step.apply(&mut states);
            if resumed {
                steps.push(step);
            } else {
                resumed = compare(&states);
            }
        }
        if !resumed {
            // Blame a file that never held its content; failing that, files
            // whose contents do not go together.
            unmatched.extend(if differing.is_empty() {
                paths.iter().copied().collect()
            } else {
                differing
            });
        }
    }
    let conflicts: Vec<_> = expected
        .iter()
        .filter(|entry| unmatched.contains(entry.path.as_path()))
        .collect();
    let changed =
        |entry: &&&SnapshotExpectedPath| current[entry.path.as_path()] != entry.after_hash;
    if let Some(entry) = conflicts.iter().find(changed).or(conflicts.first()) {
        return Err(snapshot_conflict(&entry.path));
    }
    Ok(Replay { steps, current })
}

/// Splits operations into steps. Where the next operation writes the same path
/// again, this one's content is left out: nobody needs it, and a large file is
/// written once.
fn steps_of<'a>(operations: &[&'a SnapshotRevertOperation]) -> Result<Vec<Step<'a>>, RemoteError> {
    let mut steps = Vec::new();
    for (index, operation) in operations.iter().enumerate() {
        let path = operation.path();
        if let SnapshotRevertOperation::Move { moved_to, .. } = operation {
            let change = Change::RenameFrom(moved_to);
            steps.push(Step { path, change });
        }
        let overwritten = operations.get(index + 1).is_some_and(|next| {
            next.path() == path && !matches!(next, SnapshotRevertOperation::Move { .. })
        });
        if overwritten {
            continue;
        }
        let change = match operation.restore_source()? {
            None => Change::Delete,
            Some(source) => {
                let sha256 = match source {
                    RestoreSource::Inline(content) => {
                        ContentDigest::of(&decode_content(content, &restoring(path))?).sha256
                    }
                    RestoreSource::Staged { hash, .. } => hash.to_owned(),
                };
                Change::Write {
                    source,
                    sha256,
                    access: operation.access(),
                }
            }
        };
        steps.push(Step { path, change });
    }
    Ok(steps)
}

/// Numbers the sets of paths that affect each other, in the order of their first
/// operation: the two ends of a move, and a file and the paths below it, which
/// cannot exist at the same time. Any other path is a set of its own.
fn connected_paths<'a>(
    expected: &'a [SnapshotExpectedPath],
    operations: &'a [SnapshotRevertOperation],
) -> HashMap<&'a Path, usize> {
    let paths = operations.iter().flat_map(SnapshotRevertOperation::paths);
    let paths = paths.chain(expected.iter().map(|entry| entry.path.as_path()));
    let mut set_of = HashMap::new();
    for (path, set) in paths.zip(0..) {
        set_of.entry(path).or_insert(set);
    }
    let moves = operations.iter().filter_map(|operation| match operation {
        SnapshotRevertOperation::Move { path, moved_to, .. } => {
            Some((path.as_path(), moved_to.as_path()))
        }
        _ => None,
    });
    let nested = set_of.keys().flat_map(|path| {
        let above = path.ancestors().skip(1);
        above
            .filter(|above| set_of.contains_key(above))
            .map(|above| (*path, above))
    });
    let connections: Vec<_> = moves.chain(nested).collect();
    for (path, other) in connections {
        let [kept, joined] = [path, other].map(|path| set_of[path]);
        if kept == joined {
            continue;
        }
        for set in set_of.values_mut() {
            if [kept, joined].contains(set) {
                *set = kept.min(joined);
            }
        }
    }
    set_of
}

/// Refuses the revert if a directory stands where a step puts a file back and
/// will still hold something then. The turn replaced the file with a directory,
/// which [`remove_emptied_directory`] removes right before the step.
fn refuse_directories_that_stay(
    policy: &super::policy::CompiledPolicy,
    operations: &[SnapshotRevertOperation],
    steps: &[Step<'_>],
    current: &PathStates<'_>,
) -> Result<(), RemoteError> {
    let leaving: HashSet<&Path> = operations
        .iter()
        .filter_map(|operation| match operation {
            SnapshotRevertOperation::Create { path } => Some(path.as_path()),
            SnapshotRevertOperation::Move { moved_to, .. } => Some(moved_to.as_path()),
            SnapshotRevertOperation::Restore { .. } => None,
        })
        .collect();
    for step in steps.iter().filter(|step| step.puts_back_a_file(current)) {
        refuse_directory_that_stays(policy, step.path, &leaving)?;
    }
    Ok(())
}

/// Refuses the directory at `path` unless it and those below it hold nothing
/// but files of `leaving`. A directory without any is not one the revert
/// empties, and stays.
fn refuse_directory_that_stays(
    policy: &super::policy::CompiledPolicy,
    path: &Path,
    leaving: &HashSet<&Path>,
) -> Result<(), RemoteError> {
    let Some(entries) = io::directory_entries(policy, path)? else {
        return Ok(());
    };
    if !leaving.iter().any(|file| file.starts_with(path)) {
        return Err(snapshot_conflict(path));
    }
    for (entry, is_directory) in entries {
        if is_directory {
            refuse_directory_that_stays(policy, &entry, leaving)?;
        } else if !leaving.contains(entry.as_path()) {
            return Err(snapshot_conflict(&entry));
        }
    }
    Ok(())
}

/// Refuses the revert if a step puts a file back below a path that is itself a
/// file by then. This follows the steps, because an earlier one may move or
/// remove the file.
fn refuse_files_where_a_directory_goes(
    steps: &[Step<'_>],
    current: &PathStates<'_>,
) -> Result<(), RemoteError> {
    let mut states = current.clone();
    for step in steps {
        if step.puts_back_a_file(&states) {
            refuse_file_above(step.path, &states)?;
        }
        step.apply(&mut states);
    }
    Ok(())
}

/// Refuses the nearest thing above `path` that is not a directory. `states` says
/// what the paths of the revert hold; the disk answers for any other.
fn refuse_file_above(path: &Path, states: &PathStates<'_>) -> Result<(), RemoteError> {
    for above in path.ancestors().skip(1) {
        match states.get(above) {
            Some(state) if state == ABSENT_HASH => continue,
            Some(_) => return Err(snapshot_conflict(above)),
            None => {}
        }
        match std::fs::symlink_metadata(above) {
            // A link counts as what it leads to, and a broken one is in the way.
            Ok(entry) if entry.is_dir() || above.is_dir() => return Ok(()),
            Ok(entry) if !entry.is_symlink() && leaves_under_another_name(above, states) => {}
            Ok(_) => return Err(snapshot_conflict(above)),
            Err(error) if io::is_absent(&error) => {}
            Err(error) => return Err(io::io_error(error)),
        }
    }
    Ok(())
}

/// Whether the file at `path` is one of the revert's paths, gone by now, that is
/// spelled differently: in other case, or through a linked directory.
fn leaves_under_another_name(path: &Path, states: &PathStates<'_>) -> bool {
    std::fs::canonicalize(path).is_ok_and(|file| {
        states.iter().any(|(other, state)| {
            state == ABSENT_HASH
                && std::fs::symlink_metadata(other).is_ok_and(|entry| !entry.is_symlink())
                && std::fs::canonicalize(other).is_ok_and(|other| other == file)
        })
    })
}

/// Removes the directory at `path`, if one is there, with the empty ones below
/// it. This looks at the disk right before the step that needs the name: an
/// earlier step may have emptied the directory, or made it for a file that a
/// later one moved on.
fn remove_emptied_directory(
    policy: &super::policy::CompiledPolicy,
    path: &Path,
) -> Result<(), RemoteError> {
    let Some(entries) = io::directory_entries(policy, path)? else {
        return Ok(());
    };
    for (entry, is_directory) in entries {
        if !is_directory {
            return Err(snapshot_conflict(&entry));
        }
        remove_emptied_directory(policy, &entry)?;
    }
    io::remove_empty_directory(policy, path).map_err(|error| conflict_at(path, error))
}

/// Runs one step if its paths still hold what `current` says, and records what
/// it leaves there. A save that landed since the check is a conflict.
fn run_step<'a>(
    service: &Service,
    policy: &super::policy::CompiledPolicy,
    chat_id: &str,
    step: &Step<'a>,
    current: &mut PathStates<'a>,
) -> Result<(), RemoteError> {
    let path = step.path;
    match &step.change {
        Change::RenameFrom(moved_to) => {
            rename_back(policy, moved_to, path, &current[moved_to])?;
            lock(&service.state.ledger).rekey(chat_id, moved_to, path);
        }
        Change::Write { source, access, .. } => {
            let state = match current[path].as_str() {
                ABSENT_HASH => io::CurrentContent::Absent,
                sha256 => io::CurrentContent::Sha256(sha256),
            };
            restore_content(
                service,
                policy,
                chat_id,
                path,
                (*source, access.clone()),
                state,
            )
            .map_err(|error| conflict_at(path, error))?;
        }
        Change::Delete => {
            io::delete_current(policy, path, &current[path])
                .map_err(|error| conflict_at(path, error))?;
            lock(&service.state.ledger).forget(chat_id, path);
        }
    }
    step.apply(current);
    Ok(())
}

fn rename_back(
    policy: &super::policy::CompiledPolicy,
    moved_to: &Path,
    path: &Path,
    sha256: &str,
) -> Result<(), RemoteError> {
    io::assert_regular(policy, moved_to, "revert move")
        .and_then(|_| io::move_current(policy, moved_to, path, sha256))
        .map(|_| ())
        .map_err(|error| {
            let changed = io::detail_str(&error, "kind") == Some("file_changed");
            if changed || io::is_not_found(&error) {
                return snapshot_conflict(moved_to);
            }
            conflict_at(path, error)
        })
}

fn conflict_at(path: &Path, error: RemoteError) -> RemoteError {
    if io::is_destination_conflict(&error) {
        return snapshot_conflict(path);
    }
    error
}

/// Proves every staged upload a revert still needs matches the digest the hub
/// sent for it, reading each in fixed memory.
fn verify_staged_sources(
    store: &StageStore,
    steps: &[Step<'_>],
    cancel: &CancellationToken,
) -> Result<(), RemoteError> {
    for step in steps {
        if let Change::Write {
            source: RestoreSource::Staged { id, hash },
            ..
        } = step.change
        {
            store.open_verified(id, hash, cancel)?;
        }
    }
    Ok(())
}

/// Publishes the restored content over the `current` one at `path`, records it
/// as read. A staged upload is copied in fixed memory and
/// checked against its hash before it replaces anything.
fn restore_content(
    service: &Service,
    policy: &super::policy::CompiledPolicy,
    chat_id: &str,
    path: &Path,
    (source, access): (RestoreSource<'_>, Option<Access>),
    current: io::CurrentContent<'_>,
) -> Result<(), RemoteError> {
    let (mtime, digest) = match source {
        RestoreSource::Inline(content_base64) => {
            let bytes = decode_content(content_base64, &restoring(path))?;
            let content = io::Payload::Bytes(&bytes);
            let mtime = service
                .write_io
                .restore(policy, path, content, access, current)?;
            (mtime, ContentDigest::of(&bytes))
        }
        RestoreSource::Staged { id, hash } => {
            let (mut staged, size) = service.state.stage.open(id)?;
            let content = io::Payload::Stream {
                source: &mut staged,
                sha256: hash,
            };
            let mtime = service
                .write_io
                .restore(policy, path, content, access, current)?;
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
    Ok(())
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

fn restoring(path: &Path) -> String {
    format!("restore \"{}\"", path.display())
}

/// Every hub sends what `Buffer.toString('base64')` writes, so anything else is
/// damaged content that must not reach a file.
fn decode_content(content: &str, action: &str) -> Result<Vec<u8>, RemoteError> {
    STANDARD.decode(content).map_err(|error| {
        RemoteError::new(
            codes::INVALID_PARAMS,
            format!(
                "Cannot {action}: received contentBase64 of {} characters that is malformed ({error}); expected standard base64 with padding.",
                content.len()
            ),
        )
    })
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
            access: Option<Access>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            let mtime = io::restore(policy, path, content, access, current)?;
            if self.writes.fetch_add(1, Ordering::SeqCst) == 0 {
                self.cancel.cancel();
            }
            Ok(mtime)
        }
    }

    const FULL_DISK: &str = "no space left on device";

    /// Counts the writes and fails the one at `fail_at`, counted from 1.
    #[derive(Default)]
    struct CountingReplayWriteIo {
        writes: AtomicUsize,
        fail_at: usize,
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
            access: Option<Access>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            if self.writes.fetch_add(1, Ordering::SeqCst) + 1 == self.fail_at {
                return Err(RemoteError::new(codes::INTERNAL, FULL_DISK));
            }
            io::restore(policy, path, content, access, current)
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
            access: Option<Access>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            self.started.store(true, Ordering::SeqCst);
            self.release
                .lock()
                .expect("test release mutex is not poisoned")
                .recv()
                .expect("test release sender remains alive");
            io::restore(policy, path, content, access, current)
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
            access: Option<Access>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            if !self.swapped.swap(true, Ordering::SeqCst) {
                std::fs::remove_dir_all(&self.parent).unwrap();
                std::os::unix::fs::symlink(&self.outside, &self.parent).unwrap();
            }
            io::restore(policy, path, content, access, current)
        }
    }

    fn expected(path: PathBuf, after: &[u8]) -> SnapshotExpectedPath {
        SnapshotExpectedPath {
            path,
            after_hash: hash_bytes(after),
        }
    }

    fn restore(path: PathBuf, content_base64: &str) -> SnapshotRevertOperation {
        SnapshotRevertOperation::Restore {
            path,
            content_base64: Some(content_base64.to_owned()),
            staged_id: None,
            hash: None,
            mode: None,
            owner: None,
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

    /// Undoes a delete, an edit and a move from exactly what their calls captured.
    #[cfg(unix)]
    #[tokio::test]
    async fn revert_gives_every_file_the_mode_it_had() {
        use std::os::unix::fs::PermissionsExt as _;

        let (home, service) = fixture();
        let set_mode = |path: &Path, mode: u32| {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let files = [
            ("script", 0o755),
            ("secret", 0o600),
            ("read-only", 0o444),
            ("edited", 0o640),
            ("moved", 0o700),
        ];
        for (name, mode) in files {
            let path = home.join(name);
            std::fs::write(&path, b"old\n").unwrap();
            set_mode(&path, mode);
            lock(&service.state.ledger).record_read_digest(
                "chat",
                &path,
                &ContentDigest::of(b"old\n"),
                0.0,
                ReadObservation::WholeFile,
            );
        }
        let delete =
            |name: &str| json!({"type":"delete","inputPath":name,"resolvedPath":home.join(name)});
        let hunks = json!([{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]);
        let patch = json!({"chatId":"chat","captureSnapshot":true,"operations":[
            delete("script"), delete("secret"), delete("read-only"),
            {"type":"update","inputPath":"edited","resolvedPath":home.join("edited"),"hunks":hunks},
            {"type":"update","inputPath":"moved","resolvedPath":home.join("moved"),"moveTo":"there","resolvedMoveTo":home.join("there"),"hunks":hunks},
        ]});
        let patched = super::super::patch_apply::apply(
            Arc::clone(&service),
            serde_json::from_value(patch).unwrap(),
            CancellationToken::new(),
            ResponseBudget::unbounded(),
        )
        .await
        .unwrap();
        // Something put the edited file back with other permissions before the turn ended.
        set_mode(&home.join("edited"), 0o644);

        let mut expected = Vec::new();
        let mut operations = Vec::new();
        for mutation in patched["mutations"].as_array().unwrap() {
            let path = &mutation["path"];
            let (kind, moved_to) = match &mutation["movedTo"] {
                Value::Null => ("restore", Value::Null),
                moved_to => ("move", moved_to.clone()),
            };
            let holds = if moved_to.is_null() { path } else { &moved_to };
            expected.push(json!({"path":holds,"afterHash":mutation["afterHash"]}));
            operations.push(json!({"type":kind,"path":path,"movedTo":moved_to,
                "contentBase64":mutation["before"]["contentBase64"],"mode":mutation["before"]["mode"],
                "owner":mutation["before"]["owner"]}));
        }
        let params = json!({"chatId":"chat","expected":expected,"operations":operations});
        revert(&service, serde_json::from_value(params).unwrap())
            .await
            .unwrap();

        for (name, mode) in files {
            let path = home.join(name);
            assert_eq!(std::fs::read(&path).unwrap(), b"old\n", "{name}");
            let received = std::fs::metadata(&path).unwrap().permissions().mode() & 0o7777;
            assert_eq!(
                received, mode,
                "(snapshot.revert): expected {name} with mode {mode:o} | received: {received:o}"
            );
        }
    }

    /// A changed file keeps its group and access list, and so do a changed, a
    /// moved and a deleted one after the undo. Without them the file would be
    /// closed to a server that reads it through its group.
    #[cfg(any(target_os = "linux", windows))]
    #[tokio::test]
    async fn a_change_and_its_undo_keep_the_group_and_the_access_list() {
        let (home, service) = fixture();
        let [edited, moved, there, deleted] =
            ["edited", "moved", "there", "deleted"].map(|name| home.join(name));
        let access_of = |path: &Path| Access::of(&std::fs::File::open(path).unwrap()).unwrap();
        for path in [&edited, &moved, &deleted] {
            std::fs::write(path, b"old\n").unwrap();
            #[cfg(target_os = "linux")]
            crate::filesystem::access::give_a_group_and_a_list(path);
            #[cfg(windows)]
            crate::filesystem::windows_access_list::give_an_own_list(path, false);
            lock(&service.state.ledger).record_read_digest(
                "chat",
                path,
                &ContentDigest::of(b"old\n"),
                0.0,
                ReadObservation::WholeFile,
            );
        }
        let before = access_of(&edited);
        let hunks = json!([{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]);
        let patch = json!({"chatId":"chat","captureSnapshot":true,"operations":[
            {"type":"delete","inputPath":"deleted","resolvedPath":deleted},
            {"type":"update","inputPath":"edited","resolvedPath":edited,"hunks":hunks},
            {"type":"update","inputPath":"moved","resolvedPath":moved,"moveTo":"there","resolvedMoveTo":there,"hunks":hunks},
        ]});
        let patched = super::super::patch_apply::apply(
            Arc::clone(&service),
            serde_json::from_value(patch).unwrap(),
            CancellationToken::new(),
            ResponseBudget::unbounded(),
        )
        .await
        .unwrap();
        assert_eq!(access_of(&edited), before, "after the edit");
        assert_eq!(access_of(&there), before, "after the edit and move");

        let operation = |index: usize, kind: &str| {
            let mutation = &patched["mutations"][index];
            let captured = &mutation["before"];
            json!({"type":kind,"path":mutation["path"],"movedTo":mutation["movedTo"],
                "contentBase64":captured["contentBase64"],
                "mode":captured["mode"],"owner":captured["owner"]})
        };
        let new = hash_bytes(b"new\n");
        let params = json!({"chatId":"chat",
            "expected":[{"path":deleted,"afterHash":ABSENT_HASH},{"path":edited,"afterHash":new},
                {"path":there,"afterHash":new}],
            "operations":[operation(2, "move"),operation(1, "restore"),operation(0, "restore")]});
        revert(&service, serde_json::from_value(params).unwrap())
            .await
            .unwrap();
        for path in [&edited, &moved, &deleted] {
            assert_eq!(std::fs::read(path).unwrap(), b"old\n");
            assert_eq!(access_of(path), before, "{} after the undo", path.display());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_capture_records_the_mode_of_a_small_and_a_staged_file() {
        use std::os::unix::fs::PermissionsExt as _;

        let (home, service) = fixture();
        for size in [3, 2 * SNAPSHOT_INLINE_MAX_BYTES as usize] {
            let path = home.join("captured");
            std::fs::write(&path, vec![b'x'; size]).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o750)).unwrap();
            let captured = Arc::clone(&service)
                .capture_snapshot(
                    SnapshotCaptureParams {
                        path,
                        snapshot_max_bytes: None,
                    },
                    ResponseBudget::unbounded(),
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(
                captured["mode"], 0o750,
                "(snapshot.capture): expected mode 0o750 for {size} bytes | received: {}",
                captured["mode"]
            );
        }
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
                expected: vec![expected(path.clone(), b"after")],
                operations: vec![SnapshotRevertOperation::Restore {
                    path: path.clone(),
                    content_base64: None,
                    staged_id: Some("upload-restore".to_owned()),
                    hash: Some(hash_bytes(&bytes)),
                    mode: None,
                    owner: None,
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
                    expected(small.clone(), b"after-small"),
                    expected(large.clone(), b"after-large"),
                ],
                operations: vec![
                    restore(small.clone(), "YmVmb3JlLXNtYWxs"),
                    SnapshotRevertOperation::Restore {
                        path: large.clone(),
                        content_base64: None,
                        staged_id: Some("upload-corrupt".to_owned()),
                        hash: Some(hash_bytes(b"not the uploaded bytes")),
                        mode: None,
                        owner: None,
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
                    expected(small.clone(), b"after-small"),
                    expected(large.clone(), b"after-large"),
                ],
                operations: vec![
                    restore(small.clone(), "YmVmb3JlLXNtYWxs"),
                    SnapshotRevertOperation::Restore {
                        path: large,
                        content_base64: None,
                        staged_id: Some("never-uploaded".to_owned()),
                        hash: Some(hash_bytes(b"x")),
                        mode: None,
                        owner: None,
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
            mode: None,
            owner: None,
        };
        let neither = SnapshotRevertOperation::Restore {
            path: path.clone(),
            content_base64: None,
            staged_id: None,
            hash: None,
            mode: None,
            owner: None,
        };
        let staged_without_hash = SnapshotRevertOperation::Restore {
            path: path.clone(),
            content_base64: None,
            staged_id: Some("up".to_owned()),
            hash: None,
            mode: None,
            owner: None,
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
                    expected: vec![expected(path.clone(), b"after")],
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
    async fn hash_returns_null_for_a_path_below_a_file() {
        let (home, service) = fixture();
        std::fs::write(home.join("was-directory"), b"now a file").unwrap();
        let below = home.join("was-directory").join("a.txt");
        let result = service
            .hash_snapshot(SnapshotHashParams { path: below }, CancellationToken::new())
            .await;
        assert_eq!(
            result.as_ref().map_err(|error| error.message.as_str()),
            Ok(&json!({"hash": null})),
            "expected a path below a file to be absent"
        );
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
        let expected = vec![expected(path, b"after")];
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
                expected: vec![expected(path.clone(), b"after")],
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
                    },
                    SnapshotExpectedPath {
                        path: moved_to.clone(),
                        after_hash: hash_bytes(b"after-move"),
                    },
                ],
                operations: vec![SnapshotRevertOperation::Move {
                    path: source.clone(),
                    moved_to: moved_to.clone(),
                    content_base64: Some("YmVmb3JlLW1vdmU=".to_owned()),
                    staged_id: None,
                    hash: None,
                    mode: None,
                    owner: None,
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
    async fn reverted_files_are_skipped_but_contents_that_do_not_go_together_conflict() {
        let (home, service) = fixture();
        let retry = home.join("retry");
        std::fs::write(&retry, b"before").unwrap();
        let result = revert(
            &service,
            SnapshotRevertParams {
                chat_id: "chat".to_owned(),
                containment_root: None,
                expected: vec![expected(retry.clone(), b"after")],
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
                    expected(pending.clone(), b"after-one"),
                    expected(restored.clone(), b"after-two"),
                ],
                operations: vec![SnapshotRevertOperation::Move {
                    path: restored.clone(),
                    moved_to: pending.clone(),
                    content_base64: Some("YmVmb3JlLXR3bw==".to_owned()),
                    staged_id: None,
                    hash: None,
                    mode: None,
                    owner: None,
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
            access: Option<Access>,
            current: io::CurrentContent<'_>,
        ) -> Result<f64, RemoteError> {
            if path == self.before_writing && !self.saved.swap(true, Ordering::SeqCst) {
                std::fs::write(&self.save_to, b"saved meanwhile").unwrap();
            }
            io::restore(policy, path, content, access, current)
        }
    }

    fn state(path: &Path, after: Option<&[u8]>) -> SnapshotExpectedPath {
        SnapshotExpectedPath {
            path: path.to_path_buf(),
            after_hash: after.map_or(ABSENT_HASH.to_owned(), hash_bytes),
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
                        vec![state(&first, Some(b"after")), state(&second, after)],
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
                    state(&first, Some(b"after")),
                    state(&created, Some(b"after")),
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
                        state(&first, Some(b"after")),
                        state(&source, None),
                        state(&moved, Some(b"after")),
                    ],
                    vec![
                        restore(first, "YmVmb3Jl"),
                        SnapshotRevertOperation::Move {
                            path: source,
                            moved_to: moved,
                            content_base64: Some("YmVmb3Jl".to_owned()),
                            staged_id: None,
                            hash: None,
                            mode: None,
                            owner: None,
                        },
                    ],
                ),
            )
            .await;

            assert_conflict_on(result, &files.join(save_to));
        }
    }

    /// The turn edited `first`, then `second`, then `first` again. Stopping at
    /// `second` must not leave the middle content of `first` behind.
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
                    state(&first, Some(b"after")),
                    state(&second, Some(b"after")),
                ],
                vec![
                    restore(first.clone(), "bWlkZGxl"),
                    restore(second.clone(), "YmVmb3Jl"),
                    restore(first.clone(), "emVybw=="),
                ],
            )
        };

        assert_conflict_on(revert(&service, params()).await, &second);
        assert_eq!(std::fs::read(&first).unwrap(), b"zero");

        std::fs::write(&second, b"after").unwrap();
        revert(&service, params()).await.unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"zero");
        assert_eq!(std::fs::read(&second).unwrap(), b"before");
    }

    #[test]
    fn moves_and_directories_connect_paths() {
        let moved = |path: &str, moved_to: &str| SnapshotRevertOperation::Move {
            path: path.into(),
            moved_to: moved_to.into(),
            content_base64: Some(String::new()),
            staged_id: None,
            hash: None,
            mode: None,
            owner: None,
        };
        let operations = [
            moved("a", "b"),
            moved("x", "y"),
            restore("alone".into(), ""),
            moved("c", "d"),
            moved("b", "c"),
        ];
        let sets = connected_paths(&[], &operations);
        let set = |path: &str| sets[Path::new(path)];
        for path in ["b", "c", "d"] {
            assert_eq!(set(path), set("a"), "expected {path} connected to a");
        }
        assert_eq!(set("x"), set("y"));
        assert_ne!(set("x"), set("a"));
        for path in ["a", "x"] {
            assert_ne!(set("alone"), set(path));
        }

        let operations = [
            restore("dir/deep/file".into(), ""),
            restore("dir".into(), ""),
            restore("dirt".into(), ""),
        ];
        let sets = connected_paths(&[], &operations);
        let set = |path: &str| sets[Path::new(path)];
        assert_eq!(set("dir/deep/file"), set("dir"));
        assert_ne!(set("dirt"), set("dir"), "a common prefix is no parent");
    }

    /// A large file that was only moved is moved back, not written again.
    #[tokio::test]
    async fn pure_move_of_a_staged_file_is_not_written_a_second_time() {
        let writes = Arc::new(CountingReplayWriteIo::default());
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let [source, moved] = ["source", "moved"].map(|name| home.join(name));
        std::fs::write(&moved, b"content").unwrap();
        upload_staged(&service, "upload-move", b"content").await;

        revert(
            &service,
            revert_params(
                None,
                vec![state(&source, None), state(&moved, Some(b"content"))],
                vec![SnapshotRevertOperation::Move {
                    path: source.clone(),
                    moved_to: moved.clone(),
                    content_base64: None,
                    staged_id: Some("upload-move".to_owned()),
                    hash: Some(hash_bytes(b"content")),
                    mode: None,
                    owner: None,
                }],
            ),
        )
        .await
        .unwrap();

        assert_eq!(std::fs::read(&source).unwrap(), b"content");
        assert!(!moved.exists());
        assert_eq!(writes.writes.load(Ordering::SeqCst), 0);
    }

    /// One finished turn: what it left, what was there before, and the
    /// operations that undo it, latest change first.
    struct Turn {
        name: &'static str,
        after: &'static [(&'static str, Option<&'static str>)],
        before: &'static [(&'static str, Option<&'static str>)],
        operations: fn(&Path) -> Vec<SnapshotRevertOperation>,
        /// How often the undo writes content; renames and deletes come on top.
        writes: usize,
    }

    fn move_back(root: &Path, path: &str, moved_to: &str, before: &str) -> SnapshotRevertOperation {
        SnapshotRevertOperation::Move {
            path: root.join(path),
            moved_to: root.join(moved_to),
            content_base64: Some(STANDARD.encode(before)),
            staged_id: None,
            hash: None,
            mode: None,
            owner: None,
        }
    }

    const TURNS_WITH_MOVES: [Turn; 5] = [
        Turn {
            name: "move and edit",
            after: &[("a", None), ("b", Some("two"))],
            before: &[("a", Some("one")), ("b", None)],
            operations: |root| vec![move_back(root, "a", "b", "one")],
            writes: 1,
        },
        Turn {
            name: "chained move, edited each time",
            after: &[("a", None), ("b", None), ("c", Some("three"))],
            before: &[("a", Some("one")), ("b", None), ("c", None)],
            operations: |root| {
                vec![
                    move_back(root, "b", "c", "two"),
                    move_back(root, "a", "b", "one"),
                ]
            },
            writes: 2,
        },
        Turn {
            name: "edit, move, edit",
            after: &[("a", None), ("b", Some("three"))],
            before: &[("a", Some("one")), ("b", None)],
            operations: |root| {
                vec![
                    restore(root.join("b"), &STANDARD.encode("two")),
                    move_back(root, "a", "b", "two"),
                    restore(root.join("a"), &STANDARD.encode("one")),
                ]
            },
            writes: 2,
        },
        Turn {
            name: "move and edit, then a new file under the old name",
            after: &[("a", Some("new")), ("b", Some("two"))],
            before: &[("a", Some("one")), ("b", None)],
            operations: |root| {
                vec![
                    SnapshotRevertOperation::Create {
                        path: root.join("a"),
                    },
                    move_back(root, "a", "b", "one"),
                ]
            },
            writes: 1,
        },
        Turn {
            name: "move, then a new file where a shell command removed the moved one",
            after: &[("a", None), ("b", Some("new"))],
            before: &[("a", Some("one")), ("b", None)],
            operations: |root| {
                vec![
                    SnapshotRevertOperation::Create {
                        path: root.join("b"),
                    },
                    move_back(root, "a", "b", "one"),
                ]
            },
            writes: 1,
        },
    ];

    impl Turn {
        fn params(&self, root: &Path, confined: bool) -> SnapshotRevertParams {
            let expected = self
                .after
                .iter()
                .map(|(name, after)| state(&root.join(name), after.map(str::as_bytes)));
            revert_params(
                confined.then_some(root),
                expected.collect(),
                (self.operations)(root),
            )
        }

        fn finish(&self, root: &Path) {
            for (name, content) in self.after {
                match content {
                    Some(content) => std::fs::write(root.join(name), content).unwrap(),
                    None => drop(std::fs::remove_file(root.join(name))),
                }
            }
        }
    }

    fn contents(root: &Path) -> BTreeMap<String, String> {
        std::fs::read_dir(root)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                let name = entry.file_name().into_string().unwrap();
                (name, std::fs::read_to_string(entry.path()).unwrap())
            })
            .collect()
    }

    /// Runs `check` on a directory where the undo of each turn failed at each
    /// of its writes, as it does on a full disk.
    async fn for_every_interrupted_undo(
        mut check: impl AsyncFnMut(&Turn, &Path, &Arc<Service>, bool, String),
    ) {
        for confined in [false, true] {
            for turn in &TURNS_WITH_MOVES {
                for fail_at in 1..=turn.writes {
                    let case = format!("{}, write {fail_at}, confined: {confined}", turn.name);
                    let files = scratch_dir("snapshot-interrupted-undo");
                    turn.finish(&files);
                    let writes = Arc::new(CountingReplayWriteIo {
                        fail_at,
                        ..CountingReplayWriteIo::default()
                    });
                    let (_home, service) =
                        fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);

                    let error = revert(&service, turn.params(&files, confined))
                        .await
                        .expect_err("the disk is full");
                    assert_eq!(error.message, FULL_DISK, "{case}");
                    check(turn, &files, &service, confined, case).await;
                }
            }
        }
    }

    #[tokio::test]
    async fn an_undo_that_stopped_at_any_write_is_finished_by_the_next_one() {
        for_every_interrupted_undo(async |turn, files, service, confined, case| {
            let result = revert(service, turn.params(files, confined)).await;
            result.unwrap_or_else(|error| panic!("{case}: {error:?}"));
            let before = turn.before.iter().filter_map(|(name, content)| {
                content.map(|content| ((*name).to_owned(), content.to_owned()))
            });
            assert_eq!(contents(files), before.collect(), "{case}");
        })
        .await;
    }

    #[tokio::test]
    async fn a_save_between_two_undos_is_a_conflict_and_nothing_changes() {
        for_every_interrupted_undo(async |turn, files, service, confined, case| {
            let left = contents(files);
            for (name, content) in &left {
                let path = files.join(name);
                std::fs::write(&path, "saved").unwrap();
                let saved = contents(files);

                let error = revert(service, turn.params(files, confined))
                    .await
                    .expect_err(&case);

                assert_eq!(error.message, snapshot_conflict(&path).message, "{case}");
                assert_eq!(contents(files), saved, "{case}");
                std::fs::write(&path, content).unwrap();
            }
        })
        .await;
    }

    /// Removing a file is a step as well, and so is a rename: an undo can be
    /// stopped after either by a crash.
    #[tokio::test]
    async fn an_undo_goes_on_from_every_state_between_its_steps() {
        let turn = &TURNS_WITH_MOVES[3];
        for between in [
            [("a", None), ("b", Some("two"))],
            [("a", Some("two")), ("b", None)],
            [("a", Some("one")), ("b", None)],
        ] {
            let (_home, service) = fixture();
            let files = scratch_dir("snapshot-between-steps");
            for (name, content) in between {
                if let Some(content) = content {
                    std::fs::write(files.join(name), content).unwrap();
                }
            }

            let result = revert(&service, turn.params(&files, false)).await;

            result.unwrap_or_else(|error| panic!("{between:?}: {error:?}"));
            let before = [("a".to_owned(), "one".to_owned())];
            assert_eq!(contents(&files), before.into(), "{between:?}");
        }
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
                    expected(first.clone(), b"after-first"),
                    expected(source.clone(), b"source"),
                    expected(destination.clone(), b"destination"),
                ],
                operations: vec![
                    restore(first.clone(), "YmVmb3JlLWZpcnN0"),
                    SnapshotRevertOperation::Move {
                        path: source,
                        moved_to: destination,
                        content_base64: Some("c291cmNl".to_owned()),
                        staged_id: None,
                        hash: None,
                        mode: None,
                        owner: None,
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
                        expected(first.clone(), b"after-first"),
                        expected(second.clone(), b"after-second"),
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
        let writes = Arc::new(CountingReplayWriteIo::default());
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let path = home.join("after");
        std::fs::write(&path, b"after").unwrap();
        let error = Arc::clone(&service)
            .revert_snapshots_with_hasher(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after")],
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
        let writes = Arc::new(CountingReplayWriteIo::default());
        let (home, service) = fixture_with_write_io(Arc::clone(&writes) as Arc<dyn WriteIo>);
        let path = home.join("after");
        std::fs::write(&path, b"after").unwrap();
        let error = Arc::clone(&service)
            .revert_snapshots_with_components(
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![expected(path.clone(), b"after")],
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
                    expected: vec![expected(path.clone(), b"after")],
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
                        expected: vec![expected(task_path.clone(), b"after")],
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
                    expected: vec![expected(revert_path.clone(), b"after")],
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
                expected: vec![expected(path.clone(), b"after")],
                operations: vec![restore(path, "YmVmb3Jl")],
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert!(!outside.join("file").exists());
    }

    #[tokio::test]
    async fn malformed_base64_is_refused_before_a_revert_changes_anything() {
        let (home, service) = fixture();
        let [first, second] = ["first", "second"].map(|name| home.join(name));
        for path in [&first, &second] {
            std::fs::write(path, b"after").unwrap();
        }
        for malformed in ["YmVmb3J", "YmVm\nb3Jl", "_-8=", "%%%"] {
            let error = revert(
                &service,
                SnapshotRevertParams {
                    chat_id: "chat".to_owned(),
                    containment_root: None,
                    expected: vec![
                        expected(first.clone(), b"after"),
                        expected(second.clone(), b"after"),
                    ],
                    operations: vec![
                        restore(first.clone(), "YmVmb3Jl"),
                        restore(second.clone(), malformed),
                    ],
                },
            )
            .await
            .expect_err("malformed content is not restored");
            assert_eq!(
                error.code,
                codes::INVALID_PARAMS,
                "{malformed:?}: {error:?}"
            );
            assert!(
                error.message.contains(&second.display().to_string())
                    && error.message.contains("expected standard base64"),
                "expected the path and the shape named | received: {}",
                error.message
            );
            for path in [&first, &second] {
                assert_eq!(std::fs::read(path).unwrap(), b"after", "{malformed:?}");
            }

            let staged = Arc::clone(&service)
                .stage_snapshot_chunk(
                    SnapshotStageChunkParams {
                        staged_id: "00000000-0000-4000-8000-000000000001".to_owned(),
                        offset: 0,
                        content_base64: malformed.to_owned(),
                    },
                    CancellationToken::new(),
                )
                .await
                .expect_err("a malformed chunk is not staged");
            assert_eq!(
                staged.code,
                codes::INVALID_PARAMS,
                "{malformed:?}: {staged:?}"
            );
        }
    }

    /// A turn that replaced the file `a` with a directory of two files.
    fn file_replaced_by_directory(home: &Path) -> (PathBuf, impl Fn() -> SnapshotRevertParams) {
        let file = home.join("a");
        let [inner, nested] = [file.join("b"), file.join("sub").join("c")];
        std::fs::create_dir_all(file.join("sub")).unwrap();
        std::fs::write(&inner, b"inner").unwrap();
        std::fs::write(&nested, b"nested").unwrap();
        let root = home.to_path_buf();
        let replaced = file.clone();
        let params = move || SnapshotRevertParams {
            chat_id: "chat".to_owned(),
            containment_root: Some(root.clone()),
            expected: vec![
                SnapshotExpectedPath {
                    path: replaced.clone(),
                    after_hash: ABSENT_HASH.to_owned(),
                },
                expected(inner.clone(), b"inner"),
                expected(nested.clone(), b"nested"),
            ],
            operations: vec![
                SnapshotRevertOperation::Create {
                    path: nested.clone(),
                },
                SnapshotRevertOperation::Create {
                    path: inner.clone(),
                },
                restore(replaced.clone(), "YmVmb3Jl"),
            ],
        };
        (file, params)
    }

    #[tokio::test]
    async fn a_file_replaced_by_a_directory_comes_back() {
        let (home, service) = fixture();
        let (file, params) = file_replaced_by_directory(&home);
        // The second round starts where a revert stopped that had deleted the
        // files and not yet the directories.
        for stopped_before in [false, true] {
            if stopped_before {
                std::fs::remove_file(&file).unwrap();
                std::fs::create_dir_all(file.join("sub")).unwrap();
            }
            let result = revert(&service, params()).await;
            assert_eq!(
                result.map_err(|error| error.message),
                Ok(json!({"revertedFiles": 3})),
                "stopped before: {stopped_before}"
            );
            assert_eq!(std::fs::read(&file).unwrap(), b"before");
        }
    }

    /// The turn moved `a` to `b`, created `a/created` and deleted `b`. The undo
    /// has to delete `a/created` before it moves `b` back.
    #[tokio::test]
    async fn a_moved_file_comes_back_after_the_directory_under_its_name_is_empty() {
        for confined in [false, true] {
            let (home, service) = fixture();
            let files = home.join("files");
            let [a, b, created] = ["a", "b", "a/created"].map(|name| files.join(name));
            std::fs::create_dir_all(&a).unwrap();
            std::fs::write(&created, "created").unwrap();
            let params = revert_params(
                confined.then_some(files.as_path()),
                vec![
                    state(&a, None),
                    state(&b, None),
                    state(&created, Some(b"created")),
                ],
                vec![
                    restore(b.clone(), &STANDARD.encode("one")),
                    SnapshotRevertOperation::Create { path: created },
                    move_back(&files, "a", "b", "one"),
                ],
            );
            let result = revert(&service, params).await;
            result.unwrap_or_else(|error| panic!("confined: {confined}: {error:?}"));
            assert_eq!(
                contents(&files),
                [("a".to_owned(), "one".to_owned())].into()
            );
        }
    }

    /// The turn deleted `a`, created `a/b/c`, moved it to `c` and removed the
    /// empty directories, so only the undo makes them again.
    #[tokio::test]
    async fn a_directory_the_undo_made_itself_does_not_stay_in_the_way() {
        let (home, service) = fixture();
        let files = home.join("files");
        let [a, nested, moved] = ["a", "a/b/c", "c"].map(|name| files.join(name));
        std::fs::create_dir(&files).unwrap();
        std::fs::write(&moved, "created").unwrap();
        let params = revert_params(
            None,
            vec![
                state(&a, None),
                state(&nested, None),
                state(&moved, Some(b"created")),
            ],
            vec![
                move_back(&files, "a/b/c", "c", "created"),
                SnapshotRevertOperation::Create { path: nested },
                restore(a, &STANDARD.encode("before")),
            ],
        );
        revert(&service, params).await.unwrap();
        assert_eq!(
            contents(&files),
            [("a".to_owned(), "before".to_owned())].into()
        );
    }

    #[tokio::test]
    async fn a_directory_with_anything_else_in_it_is_kept_and_nothing_changes() {
        for (extra, is_directory) in [("sub/kept.log", false), ("empty", true)] {
            let (home, service) = fixture();
            let (file, params) = file_replaced_by_directory(&home);
            let extra = file.join(extra);
            if is_directory {
                std::fs::create_dir(&extra).unwrap();
            } else {
                std::fs::write(&extra, b"not part of the turn").unwrap();
            }
            let error = revert(&service, params())
                .await
                .expect_err("a directory with other content is not removed");
            let details = error.details.as_ref().unwrap();
            assert_eq!(details["kind"], "snapshot_conflict", "{error:?}");
            assert_eq!(
                details["resolvedPath"].as_str().map(PathBuf::from),
                Some(extra.clone()),
                "expected the entry in the way to be named"
            );
            assert!(extra.exists());
            assert_eq!(std::fs::read(file.join("b")).unwrap(), b"inner");
            assert_eq!(std::fs::read(file.join("sub/c")).unwrap(), b"nested");
        }
    }

    /// The turn moved `notes/x` to `x` and edited `z`, and `notes` was removed.
    /// The undo puts `z` back first and needs the folder `notes` after that.
    fn undo_that_needs_a_folder(files: &Path) -> SnapshotRevertParams {
        std::fs::create_dir(files).unwrap();
        std::fs::write(files.join("x"), "moved").unwrap();
        std::fs::write(files.join("z"), "edited").unwrap();
        revert_params(
            Some(files),
            vec![
                state(&files.join("notes/x"), None),
                state(&files.join("x"), Some(b"moved")),
                state(&files.join("z"), Some(b"edited")),
            ],
            vec![
                restore(files.join("z"), &STANDARD.encode("before")),
                move_back(files, "notes/x", "x", "moved"),
            ],
        )
    }

    fn assert_conflict_at(error: &RemoteError, path: &Path) {
        assert_eq!(
            error.details,
            snapshot_conflict(path).details,
            "expected a conflict that names what is in the way | received: {error:?}"
        );
    }

    #[tokio::test]
    async fn a_file_where_a_folder_has_to_be_refuses_the_undo_before_any_change() {
        let (home, service) = fixture();
        let files = home.join("files");
        let params = undo_that_needs_a_folder(&files);
        std::fs::write(files.join("notes"), "not part of the turn").unwrap();
        let before = contents(&files);

        let error = revert(&service, params)
            .await
            .expect_err("an undo cannot make a folder where a file is");

        assert_conflict_at(&error, &files.join("notes"));
        assert_eq!(contents(&files), before);
    }

    /// The check of the whole set has passed when the file appears.
    #[tokio::test]
    async fn a_file_saved_during_the_undo_where_a_folder_has_to_be_is_a_conflict() {
        let (scratch, _home, service) =
            SavingDuringReplayWriteIo::fixture("files/z", "files/notes");
        let files = scratch.join("files");
        let params = undo_that_needs_a_folder(&files);
        assert_conflict_on(revert(&service, params).await, &files.join("notes"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_broken_link_where_a_folder_has_to_be_refuses_the_undo_before_any_change() {
        let (home, service) = fixture();
        let files = home.join("files");
        let params = undo_that_needs_a_folder(&files);
        let link = files.join("notes");
        std::os::unix::fs::symlink(files.join("nowhere"), &link).unwrap();

        let error = revert(&service, params)
            .await
            .expect_err("an undo cannot make a folder where a broken link is");

        assert_conflict_at(&error, &link);
        assert_eq!(std::fs::read(files.join("z")).unwrap(), b"edited");
    }

    /// The turn deleted `notes/x`, then edited a file somebody else had put at
    /// `notes`. The undo gives that file its content back, so it stays.
    #[tokio::test]
    async fn a_file_the_undo_keeps_refuses_the_undo_of_what_was_below_it() {
        let (home, service) = fixture();
        let files = home.join("files");
        let [notes, inside] = ["notes", "notes/x"].map(|name| files.join(name));
        std::fs::create_dir(&files).unwrap();
        std::fs::write(&notes, "edited").unwrap();
        let params = revert_params(
            Some(&files),
            vec![state(&notes, Some(b"edited")), state(&inside, None)],
            vec![
                restore(notes.clone(), &STANDARD.encode("theirs")),
                restore(inside, &STANDARD.encode("before")),
            ],
        );

        let error = revert(&service, params)
            .await
            .expect_err("the undo keeps the file that is in the way");

        assert_conflict_at(&error, &notes);
        assert_eq!(std::fs::read(&notes).unwrap(), b"edited");
    }

    #[tokio::test]
    async fn a_file_the_undo_removes_or_moves_first_is_not_in_the_way() {
        for moved in [false, true] {
            let (home, service) = fixture();
            let files = home.join("files");
            let [notes, inside] = ["notes", "notes/x"].map(|name| files.join(name));
            std::fs::create_dir(&files).unwrap();
            std::fs::write(&notes, "other").unwrap();
            let mut states = vec![state(&notes, Some(b"other")), state(&inside, None)];
            let first = if moved {
                states.push(state(&files.join("other"), None));
                move_back(&files, "other", "notes", "other")
            } else {
                SnapshotRevertOperation::Create { path: notes }
            };
            let operations = vec![first, restore(inside.clone(), &STANDARD.encode("before"))];

            let result = revert(&service, revert_params(Some(&files), states, operations)).await;

            result.unwrap_or_else(|error| panic!("moved: {moved}: {error:?}"));
            assert_eq!(std::fs::read(&inside).unwrap(), b"before", "moved: {moved}");
        }
    }

    /// As on a disk that ignores case, one file has two spellings here.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_the_undo_removes_under_another_name_is_not_in_the_way() {
        let (home, service) = fixture();
        let files = home.join("files");
        std::fs::create_dir(&files).unwrap();
        std::fs::write(files.join("notes"), "created").unwrap();
        std::os::unix::fs::symlink(&files, home.join("link")).unwrap();
        let created = home.join("link/notes");
        let inside = files.join("notes/x");
        let params = revert_params(
            None,
            vec![state(&created, Some(b"created")), state(&inside, None)],
            vec![
                SnapshotRevertOperation::Create { path: created },
                restore(inside.clone(), &STANDARD.encode("before")),
            ],
        );

        revert(&service, params).await.unwrap();

        assert_eq!(std::fs::read(&inside).unwrap(), b"before");
    }

    #[test]
    fn only_an_empty_directory_is_removed() {
        let home = scratch_dir("filesystem-snapshot-empty-directory");
        let policy = PathPolicy::default().compile().unwrap();
        let directory = home.join("directory");
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("file"), b"content").unwrap();
        assert_eq!(
            io::directory_entries(&policy, &directory).unwrap(),
            Some(vec![(directory.join("file"), false)])
        );
        let file = io::directory_entries(&policy, &directory.join("file"));
        assert_eq!(file.unwrap(), None, "a file has no entries");

        let error = io::remove_empty_directory(&policy, &directory).unwrap_err();
        assert!(io::is_destination_conflict(&error), "received {error:?}");
        std::fs::remove_file(directory.join("file")).unwrap();
        io::remove_empty_directory(&policy, &directory).unwrap();
        assert!(!directory.exists());
    }
}
