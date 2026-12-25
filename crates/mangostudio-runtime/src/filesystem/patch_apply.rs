//! Transaction-like application of structured filesystem patch operations.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use mango_protocol::error::{RemoteError, codes};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::access::Access;
use super::{
    freshness::{ContentDigest, ReadObservation},
    io,
    params::Mutation,
    patch::{self, V4aUpdateHunk},
    policy::CompiledPolicy,
    service::{Before, ResponseBudget, Service, run_locked, snapshot_record, stale_deletion},
};
use crate::result_value::object;
use crate::tool_argument::tool_argument;
use crate::{blocking::run_blocking, ports::audit::lock};

/// Decoded parameters for `fs.apply-patch`.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApplyPatchParams {
    #[serde(flatten)]
    mutation: Mutation,
    operations: Vec<PatchOperation>,
}

#[derive(Clone, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum PatchOperation {
    Add {
        input_path: String,
        resolved_path: PathBuf,
        content: String,
    },
    Delete {
        input_path: String,
        resolved_path: PathBuf,
    },
    Update {
        input_path: String,
        resolved_path: PathBuf,
        move_to: Option<String>,
        resolved_move_to: Option<PathBuf>,
        hunks: Vec<V4aUpdateHunk>,
    },
}

enum PlannedOperation {
    Add {
        input_path: String,
        resolved_path: PathBuf,
        content: String,
    },
    Delete {
        input_path: String,
        resolved_path: PathBuf,
        source: Vec<u8>,
        source_access: Access,
    },
    Update {
        input_path: String,
        resolved_path: PathBuf,
        move_to: Option<String>,
        resolved_move_to: Option<PathBuf>,
        source: Vec<u8>,
        source_access: Access,
        content: String,
        has_content_changes: bool,
        line_numbers_valid_through_line: u64,
    },
}

/// Plans, revalidates, and commits a multi-file patch under every Mango path lock.
///
/// The lock set serializes Mango mutations only. The tool contract requires the
/// calling environment to exclude unrelated writers until this operation finishes.
pub(super) async fn apply(
    service: Arc<Service>,
    params: ApplyPatchParams,
    cancel: CancellationToken,
    response: ResponseBudget,
) -> Result<Value, RemoteError> {
    let plan_params = params.clone();
    let planned = run_blocking({
        let service = Arc::clone(&service);
        let cancel = cancel.clone();
        move || plan_operations(&service, &plan_params, &cancel)
    })
    .await?;
    assert_no_path_conflicts(&planned)?;
    preflight_mutation_response(&params, &planned, &response)?;
    let paths = planned.iter().flat_map(operation_paths).collect::<Vec<_>>();
    let locks = service.state.locks.clone();
    run_locked(locks, paths, cancel.clone(), move || {
        commit_operations(&service, &params, &planned, &cancel)
    })
    .await
}

fn plan_operations(
    service: &Service,
    params: &ApplyPatchParams,
    cancel: &CancellationToken,
) -> Result<Vec<PlannedOperation>, RemoteError> {
    let mut planned = Vec::with_capacity(params.operations.len());
    let mut failures = Vec::new();
    for operation in &params.operations {
        match plan_operation(service, operation, &params.mutation, cancel) {
            Ok(operation) => planned.push(operation),
            Err(error) if matches!(error.code.as_str(), codes::DENIED | codes::CANCELLED) => {
                return Err(error);
            }
            Err(error) => failures.push((describe_operation(operation), error)),
        }
    }
    if failures.is_empty() {
        Ok(planned)
    } else {
        Err(operation_failures(failures))
    }
}

fn plan_operation(
    service: &Service,
    operation: &PatchOperation,
    mutation: &Mutation,
    cancel: &CancellationToken,
) -> Result<PlannedOperation, RemoteError> {
    let paths = raw_operation_paths(operation);
    let policy = service.compile_mutation_policy("fs.apply-patch", mutation, &paths, cancel)?;
    match operation {
        PatchOperation::Add {
            input_path,
            resolved_path,
            content,
        } => {
            assert_text(content, input_path)?;
            io::assert_destination_available(&policy, resolved_path, input_path)?;
            Ok(PlannedOperation::Add {
                input_path: input_path.clone(),
                resolved_path: resolved_path.clone(),
                content: content.clone(),
            })
        }
        PatchOperation::Delete {
            input_path,
            resolved_path,
        } => {
            let observed =
                read_patch_target(service, &policy, &mutation.chat_id, resolved_path, cancel)?;
            if mutation.capture_snapshot {
                super::service::snapshot_limit(
                    resolved_path,
                    observed.bytes.len() as u64,
                    super::service::snapshot_limit_bytes(mutation.snapshot_max_bytes),
                )?;
            }
            Ok(PlannedOperation::Delete {
                input_path: input_path.clone(),
                resolved_path: resolved_path.clone(),
                source_access: observed.access,
                source: observed.bytes,
            })
        }
        PatchOperation::Update {
            input_path,
            resolved_path,
            move_to,
            resolved_move_to,
            hunks,
        } => {
            if move_to.is_some() != resolved_move_to.is_some() {
                return Err(tool_argument(format!(
                    "Invalid move fields for \"{input_path}\": received moveTo={} and resolvedMoveTo={}; expected both fields or neither.",
                    move_to.is_some(),
                    resolved_move_to.is_some()
                )));
            }
            let observed =
                read_patch_target(service, &policy, &mutation.chat_id, resolved_path, cancel)?;
            if mutation.capture_snapshot {
                super::service::snapshot_limit(
                    resolved_path,
                    observed.bytes.len() as u64,
                    super::service::snapshot_limit_bytes(mutation.snapshot_max_bytes),
                )?;
            }
            let source = std::str::from_utf8(&observed.bytes).map_err(|_| {
                io::path_error(format!(
                    "Cannot patch \"{input_path}\": the file is not valid UTF-8 text."
                ))
            })?;
            // `TextDecoder` removes a leading UTF-8 BOM before the model sees
            // text. Match its visible text, then restore the byte-order mark
            // before committing the replacement bytes.
            let (bom, visible_source) = source
                .strip_prefix('\u{feff}')
                .map_or(("", source), |text| ("\u{feff}", text));
            let applied = patch::apply_update_hunks(visible_source, hunks, input_path)
                .map_err(|error| tool_argument(error.to_string()))?;
            let content = format!("{bom}{}", applied.content);
            assert_text(&content, input_path)?;
            if let Some(destination) = resolved_move_to {
                if destination == resolved_path {
                    return Err(io::path_error(
                        "Source and move destination must be different paths.",
                    ));
                }
                io::assert_destination_available(
                    &policy,
                    destination,
                    move_to.as_deref().unwrap_or_default(),
                )?;
            }
            Ok(PlannedOperation::Update {
                input_path: input_path.clone(),
                resolved_path: resolved_path.clone(),
                move_to: move_to.clone(),
                resolved_move_to: resolved_move_to.clone(),
                source_access: observed.access,
                source: observed.bytes,
                content,
                has_content_changes: !hunks.is_empty(),
                line_numbers_valid_through_line: applied.line_numbers_valid_through_line as u64,
            })
        }
    }
}

fn commit_operations(
    service: &Service,
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    cancel: &CancellationToken,
) -> Result<Value, RemoteError> {
    let revalidated_mtimes = revalidate_operations(service, params, planned, cancel)?;
    commit_revalidated(service, params, planned, &revalidated_mtimes, cancel)
}

fn commit_revalidated(
    service: &Service,
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    revalidated_mtimes: &[Option<f64>],
    cancel: &CancellationToken,
) -> Result<Value, RemoteError> {
    commit_revalidated_with_hook(service, params, planned, revalidated_mtimes, cancel, || {})
}

/// [`commit_revalidated`], with a step between the last policy check and the
/// first write so a test can swap a path there.
fn commit_revalidated_with_hook(
    service: &Service,
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    revalidated_mtimes: &[Option<f64>],
    cancel: &CancellationToken,
    after_final_policy_check: impl FnOnce(),
) -> Result<Value, RemoteError> {
    let paths: Vec<_> = planned.iter().flat_map(operation_paths).collect();
    let borrowed_paths: Vec<_> = paths.iter().map(PathBuf::as_path).collect();
    let policy = service.compile_mutation_policy(
        "fs.apply-patch",
        &params.mutation,
        &borrowed_paths,
        cancel,
    )?;
    after_final_policy_check();

    let mut journal = Vec::new();
    let committed = commit_steps(&policy, planned, &mut journal)
        .map_err(|cause| roll_back(&policy, journal, &cause))?;
    Ok(outcomes(
        service,
        params,
        planned,
        revalidated_mtimes,
        &committed.writes,
        &committed.move_hashes,
    ))
}

/// What the commit learned about each operation, by its index.
struct Committed {
    writes: Vec<Option<f64>>,
    move_hashes: Vec<Option<String>>,
}

/// The changes a commit made, oldest first, each with the call that undoes it.
/// Undoing compares content first, so a file somebody saved since is kept.
type Journal<'a> = Vec<(&'a PlannedOperation, Undo<'a>)>;
type Undo<'a> = Box<dyn FnOnce() -> Result<(), RemoteError> + 'a>;

fn commit_steps<'a>(
    policy: &'a CompiledPolicy,
    planned: &'a [PlannedOperation],
    journal: &mut Journal<'a>,
) -> Result<Committed, RemoteError> {
    let mut writes = vec![None; planned.len()];
    let mut move_hashes = vec![None; planned.len()];
    for (index, operation) in planned.iter().enumerate() {
        let (written, undo): (_, Undo<'a>) = match operation {
            PlannedOperation::Add {
                resolved_path,
                content,
                ..
            } => (
                io::create_new(policy, resolved_path, content.as_bytes()),
                Box::new(|| {
                    io::delete_current(policy, resolved_path, &io::sha256_hex(content.as_bytes()))
                }),
            ),
            PlannedOperation::Update {
                resolved_path,
                source,
                content,
                has_content_changes: true,
                ..
            } => (
                io::write_atomic_if_unchanged(policy, resolved_path, source, content.as_bytes()),
                Box::new(|| {
                    let written = io::sha256_hex(content.as_bytes());
                    let current = io::CurrentContent::Sha256(&written);
                    io::restore(
                        policy,
                        resolved_path,
                        io::Payload::Bytes(source),
                        None,
                        current,
                    )
                    .map(drop)
                }),
            ),
            PlannedOperation::Delete { .. }
            | PlannedOperation::Update {
                has_content_changes: false,
                ..
            } => continue,
        };
        writes[index] = Some(written.map_err(|error| note_uncertain(journal, operation, error))?);
        journal.push((operation, undo));
    }
    for (index, operation) in planned.iter().enumerate() {
        let PlannedOperation::Update {
            resolved_path,
            resolved_move_to: Some(destination),
            ..
        } = operation
        else {
            continue;
        };
        // The move returns the destination hash it verified, so the
        // destination is not read a second time.
        let hash = io::move_no_overwrite(policy, resolved_path, destination)
            .map_err(|error| note_uncertain(journal, operation, error))?;
        move_hashes[index] = Some(hash.clone());
        let undo = move || io::move_current(policy, destination, resolved_path, &hash).map(drop);
        journal.push((operation, Box::new(undo)));
    }
    for operation in planned {
        let PlannedOperation::Delete {
            resolved_path,
            source,
            ..
        } = operation
        else {
            continue;
        };
        let access = io::delete_holding(policy, resolved_path, &io::sha256_hex(source)).map_err(
            |error| note_uncertain(journal, operation, stale_deletion(resolved_path, error)),
        )?;
        let undo = move || io::recreate(policy, resolved_path, source, access).map(drop);
        journal.push((operation, Box::new(undo)));
    }
    Ok(Committed {
        writes,
        move_hashes,
    })
}

/// Records a step that failed and may still have changed its files. Nobody
/// knows how to undo it, but [`roll_back`] then looks at what it left.
fn note_uncertain<'a>(
    journal: &mut Journal<'a>,
    operation: &'a PlannedOperation,
    error: RemoteError,
) -> RemoteError {
    if io::detail_flag(&error, "pathsMayHaveChanged") == Some(true) {
        journal.push((operation, Box::new(|| Ok(()))));
    }
    error
}

/// Undoes what a failed commit changed, newest first, and returns the error for
/// the whole patch.
///
/// The files are read again instead of trusting each undo, so the error names
/// exactly the files that are not back to what they were.
fn roll_back(policy: &CompiledPolicy, journal: Journal<'_>, cause: &RemoteError) -> RemoteError {
    let mut touched = Vec::new();
    let mut refusals = Vec::new();
    for (operation, undo) in journal.into_iter().rev() {
        touched.push(operation);
        if let Err(error) = undo() {
            refusals.push(error.message);
        }
    }
    let mut changed: Vec<&Path> = Vec::new();
    for (path, before) in touched.into_iter().flat_map(PlannedOperation::before) {
        let current = io::hash_file_if_present_cancellable(policy, path, &CancellationToken::new());
        let restored = current.is_ok_and(|current| current == before.map(io::sha256_hex));
        if !restored && !changed.contains(&path) {
            changed.push(path);
        }
    }
    if changed.is_empty() {
        return io::path_error(format!(
            "Patch commit failed and none of its changes were kept. Cause: {}",
            cause.message
        ));
    }
    let paths = changed
        .iter()
        .map(|path| format!("\"{}\"", path.display()))
        .collect::<Vec<_>>()
        .join(", ");
    refusals.insert(0, format!("Cause: {}", cause.message));
    io::path_error(format!(
        "Patch commit failed and could not undo its changes to {paths}. Inspect these files before retrying. {}",
        refusals.join(" Undo: ")
    ))
    .with_detail("changedPaths", json!(changed))
}

/// Proves under the path locks that every operation still applies as planned.
///
/// Returns the current modification time of each file an operation patches or
/// deletes. Its bytes are not returned: they equal the planned `source`.
fn revalidate_operations(
    service: &Service,
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    cancel: &CancellationToken,
) -> Result<Vec<Option<f64>>, RemoteError> {
    let mut values = Vec::with_capacity(planned.len());
    let mut failures = Vec::new();
    for operation in planned {
        let checked = match operation {
            PlannedOperation::Add {
                input_path,
                resolved_path,
                ..
            } => service
                .compile_mutation_policy(
                    "fs.apply-patch",
                    &params.mutation,
                    &[resolved_path],
                    cancel,
                )
                .and_then(|policy| {
                    io::assert_destination_available(&policy, resolved_path, input_path)
                })
                .map(|()| None),
            PlannedOperation::Delete {
                input_path: _,
                resolved_path,
                source,
                ..
            }
            | PlannedOperation::Update {
                input_path: _,
                resolved_path,
                source,
                ..
            } => {
                let checked = service
                    .compile_mutation_policy(
                        "fs.apply-patch",
                        &params.mutation,
                        &[resolved_path],
                        cancel,
                    )
                    .and_then(|policy| {
                        let observed = read_patch_target(
                            service,
                            &policy,
                            &params.mutation.chat_id,
                            resolved_path,
                            cancel,
                        )?;
                        if let PlannedOperation::Update {
                            has_content_changes: true,
                            ..
                        } = operation
                        {
                            io::assert_writable(&policy, resolved_path)?;
                        }
                        Ok(observed)
                    });
                checked.and_then(|observed| {
                    if observed.bytes != *source {
                        return Err(super::freshness::stale_file_error(resolved_path));
                    }
                    if let PlannedOperation::Update {
                        resolved_move_to: Some(destination),
                        move_to,
                        ..
                    } = operation
                    {
                        let policy = service.compile_mutation_policy(
                            "fs.apply-patch",
                            &params.mutation,
                            &[destination],
                            cancel,
                        )?;
                        io::assert_destination_available(
                            &policy,
                            destination,
                            move_to.as_deref().unwrap_or_default(),
                        )?;
                    }
                    Ok(Some(observed.mtime_ms))
                })
            }
        };
        match checked {
            Ok(value) => values.push(value),
            Err(error) => {
                if matches!(error.code.as_str(), codes::DENIED | codes::CANCELLED) {
                    return Err(error);
                }
                failures.push((describe_planned(operation), error));
                values.push(None);
            }
        }
    }
    if failures.is_empty() {
        Ok(values)
    } else {
        Err(operation_failures(failures))
    }
}

/// Records what the commit left on disk, then reports it.
fn outcomes(
    service: &Service,
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    revalidated_mtimes: &[Option<f64>],
    writes: &[Option<f64>],
    move_hashes: &[Option<String>],
) -> Value {
    let chat_id = &params.mutation.chat_id;
    let mut content_hashes = vec![None; planned.len()];
    for (index, operation) in planned.iter().enumerate() {
        match operation {
            PlannedOperation::Add {
                resolved_path,
                content,
                ..
            } => {
                let mtime = writes[index].expect("committed add has a write timestamp");
                let digest = ContentDigest::of(content.as_bytes());
                lock(&service.state.ledger).record_read_digest(
                    chat_id,
                    resolved_path,
                    &digest,
                    mtime,
                    ReadObservation::WholeFile,
                );
                content_hashes[index] = Some(digest.sha256);
            }
            PlannedOperation::Delete { resolved_path, .. } => {
                lock(&service.state.ledger).forget(chat_id, resolved_path);
            }
            PlannedOperation::Update {
                resolved_path,
                resolved_move_to,
                source,
                content,
                has_content_changes,
                line_numbers_valid_through_line,
                ..
            } => {
                let target = resolved_move_to.as_ref().unwrap_or(resolved_path);
                if resolved_move_to.is_some() {
                    lock(&service.state.ledger).rekey(chat_id, resolved_path, target);
                }
                let mtime = writes[index]
                    .or(revalidated_mtimes[index])
                    .expect("update was revalidated");
                let digest = if *has_content_changes {
                    let digest = ContentDigest::of(content.as_bytes());
                    lock(&service.state.ledger).record_edit_digest(
                        chat_id,
                        target,
                        &digest,
                        mtime,
                        *line_numbers_valid_through_line,
                    );
                    digest
                } else {
                    let digest = ContentDigest::of(source);
                    lock(&service.state.ledger).record_read_digest(
                        chat_id,
                        target,
                        &digest,
                        mtime,
                        ReadObservation::WholeFile,
                    );
                    digest
                };
                content_hashes[index] = Some(digest.sha256);
            }
        }
    }
    patch_report(params, planned, |index| ReportedHashes {
        content: content_hashes[index].as_deref(),
        moved: move_hashes[index].as_deref(),
    })
}

/// The hashes one operation reports. A move's snapshot carries the hash the
/// move verified at its destination, which is not the planned content's hash
/// when another writer changed the file.
struct ReportedHashes<'a> {
    content: Option<&'a str>,
    moved: Option<&'a str>,
}

/// Builds the `fs.apply-patch` answer for `planned`. The size check before the
/// commit and the answer after it both use this, so the check measures the
/// response that is sent.
fn patch_report<'a>(
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    hashes_of: impl Fn(usize) -> ReportedHashes<'a>,
) -> Value {
    let mut files = Vec::with_capacity(planned.len());
    let mut mutations = Vec::with_capacity(planned.len());
    for (index, operation) in planned.iter().enumerate() {
        let hashes = hashes_of(index);
        let content_hash = || hashes.content.expect("written content has a hash");
        match operation {
            PlannedOperation::Add {
                input_path,
                resolved_path,
                ..
            } => {
                let sha256 = content_hash();
                files.push(json!({"path":input_path,"op":"add","sha256":sha256}));
                push_snapshot(
                    &mut mutations,
                    params,
                    resolved_path,
                    "create",
                    None,
                    None,
                    sha256,
                );
            }
            PlannedOperation::Delete {
                input_path,
                resolved_path,
                source,
                source_access,
            } => {
                files.push(json!({"path":input_path,"op":"delete"}));
                push_snapshot(
                    &mut mutations,
                    params,
                    resolved_path,
                    "delete",
                    Some(Before {
                        bytes: source,
                        access: source_access,
                    }),
                    None,
                    "absent",
                );
            }
            PlannedOperation::Update {
                input_path,
                resolved_path,
                move_to,
                resolved_move_to,
                source,
                source_access,
                ..
            } => {
                let sha256 = content_hash();
                let before = Before {
                    bytes: source,
                    access: source_access,
                };
                if let Some(moved_to) = move_to {
                    files.push(
                        json!({"path":input_path,"op":"move","movedTo":moved_to,"sha256":sha256}),
                    );
                    push_snapshot(
                        &mut mutations,
                        params,
                        resolved_path,
                        "move",
                        Some(before),
                        resolved_move_to.as_deref(),
                        hashes.moved.expect("committed move has a destination hash"),
                    );
                } else {
                    files.push(json!({"path":input_path,"op":"update","sha256":sha256}));
                    push_snapshot(
                        &mut mutations,
                        params,
                        resolved_path,
                        "edit",
                        Some(before),
                        None,
                        sha256,
                    );
                }
            }
        }
    }
    patch_response(files, mutations)
}

/// The `fs.apply-patch` answer. `mutations` holds each file's prior content in base64, so both
/// lists move into the result rather than being copied.
fn patch_response(files: Vec<Value>, mutations: Vec<Value>) -> Value {
    let count = files.len();
    let summary = format!(
        "{count} {} changed",
        if count == 1 { "file" } else { "files" }
    );
    object([
        (
            "result",
            object([
                ("files", Value::Array(files)),
                ("summary", Value::String(summary)),
            ]),
        ),
        ("mutations", Value::Array(mutations)),
    ])
}

fn preflight_mutation_response(
    params: &ApplyPatchParams,
    planned: &[PlannedOperation],
    response: &ResponseBudget,
) -> Result<(), RemoteError> {
    const HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
    let report = patch_report(params, planned, |_| ReportedHashes {
        content: Some(HASH),
        moved: Some(HASH),
    });
    response.preflight_patch(report).map(drop)
}

fn push_snapshot(
    output: &mut Vec<Value>,
    params: &ApplyPatchParams,
    path: &Path,
    op: &str,
    before: Option<Before<'_>>,
    moved_to: Option<&Path>,
    after_hash: &str,
) {
    if !params.mutation.capture_snapshot {
        return;
    }
    output.push(snapshot_record(path, op, before, after_hash, moved_to));
}

fn read_patch_target(
    service: &Service,
    policy: &CompiledPolicy,
    chat_id: &str,
    path: &Path,
    cancel: &CancellationToken,
) -> Result<super::io::Observed, RemoteError> {
    io::assert_regular(policy, path, "patch")?;
    service
        .read_fresh(policy, chat_id, path, cancel)
        .map_err(|error| io::explain_unread(policy, path, "patch", error))
}

fn assert_text(content: &str, input_path: &str) -> Result<(), RemoteError> {
    patch::assert_text_content(content, input_path)
        .map_err(|error| tool_argument(error.to_string()))
}

fn assert_no_path_conflicts(planned: &[PlannedOperation]) -> Result<(), RemoteError> {
    let mut owners: Vec<(PathBuf, String)> = Vec::new();
    let mut failures = Vec::new();
    for operation in planned {
        let description = describe_planned(operation);
        for path in operation_paths(operation) {
            let effective = crate::workspace::resolve_through_existing_ancestor(&path)
                .unwrap_or_else(|| path.clone());
            if let Some((_, owner)) = owners.iter().find(|(owned, _)| {
                super::policy::is_prefix(owned, &effective)
                    || super::policy::is_prefix(&effective, owned)
            }) {
                failures.push(format!("{description}: path conflicts with {owner}."));
            } else {
                owners.push((effective, description.clone()));
            }
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(tool_argument(format!(
            "Patch could not be applied:\n{}",
            failures
                .into_iter()
                .map(|failure| format!("- {failure}"))
                .collect::<Vec<_>>()
                .join("\n")
        )))
    }
}

fn operation_failures(mut failures: Vec<(String, RemoteError)>) -> RemoteError {
    if failures.len() == 1 {
        let (description, mut error) = failures.pop().expect("one failure exists");
        error.message = format!(
            "Patch could not be applied:\n- {description}: {}",
            error.message
        );
        return error;
    }
    tool_argument(format!(
        "Patch could not be applied:\n{}",
        failures
            .into_iter()
            .map(|(description, error)| format!("- {description}: {}", error.message))
            .collect::<Vec<_>>()
            .join("\n")
    ))
}

impl PlannedOperation {
    fn primary_path(&self) -> &Path {
        match self {
            Self::Add { resolved_path, .. }
            | Self::Delete { resolved_path, .. }
            | Self::Update { resolved_path, .. } => resolved_path,
        }
    }

    /// The paths of the operation with the content each had before it, `None`
    /// for a path that had none.
    fn before(&self) -> Vec<(&Path, Option<&[u8]>)> {
        match self {
            Self::Add { resolved_path, .. } => vec![(resolved_path, None)],
            Self::Delete {
                resolved_path,
                source,
                ..
            } => vec![(resolved_path, Some(source))],
            Self::Update {
                resolved_path,
                resolved_move_to,
                source,
                ..
            } => {
                let destination = resolved_move_to.iter().map(|path| (path.as_path(), None));
                std::iter::once((resolved_path.as_path(), Some(source.as_slice())))
                    .chain(destination)
                    .collect()
            }
        }
    }
}

fn operation_paths(operation: &PlannedOperation) -> Vec<PathBuf> {
    match operation {
        PlannedOperation::Update {
            resolved_path,
            resolved_move_to: Some(destination),
            ..
        } => vec![resolved_path.clone(), destination.clone()],
        _ => vec![operation.primary_path().to_path_buf()],
    }
}

fn raw_operation_paths(operation: &PatchOperation) -> Vec<&Path> {
    match operation {
        PatchOperation::Update {
            resolved_path,
            resolved_move_to: Some(destination),
            ..
        } => vec![resolved_path, destination],
        PatchOperation::Add { resolved_path, .. }
        | PatchOperation::Delete { resolved_path, .. }
        | PatchOperation::Update { resolved_path, .. } => vec![resolved_path],
    }
}

fn describe_operation(operation: &PatchOperation) -> String {
    match operation {
        PatchOperation::Add { input_path, .. } => format!("Add \"{input_path}\""),
        PatchOperation::Delete { input_path, .. } => format!("Delete \"{input_path}\""),
        PatchOperation::Update { input_path, .. } => format!("Update \"{input_path}\""),
    }
}

fn describe_planned(operation: &PlannedOperation) -> String {
    match operation {
        PlannedOperation::Add { input_path, .. } => format!("Add \"{input_path}\""),
        PlannedOperation::Delete { input_path, .. } => format!("Delete \"{input_path}\""),
        PlannedOperation::Update { input_path, .. } => format!("Update \"{input_path}\""),
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path};

    use serde_json::json;

    use super::*;
    use crate::{
        filesystem::{
            freshness::{ObservedLineRange, ReadObservation},
            policy::PathPolicy,
            service::{NativeMoveIo, NativeWriteIo, test_service},
        },
        runtime_home::RuntimeSlot,
        test_support::ScratchDir,
    };
    use mangostudio_runtime_core::assert_wire_eq;

    fn fixture() -> (ScratchDir, Arc<Service>) {
        test_service(
            "patch-apply",
            Arc::new(NativeMoveIo),
            Arc::new(NativeWriteIo),
        )
    }

    fn params(value: Value) -> ApplyPatchParams {
        serde_json::from_value(value).expect("valid apply-patch parameters")
    }

    async fn apply(
        service: Arc<Service>,
        params: ApplyPatchParams,
        cancel: CancellationToken,
    ) -> Result<Value, RemoteError> {
        super::apply(
            service,
            params,
            cancel,
            ResponseBudget::limited(mango_protocol::codec::ndjson::DEFAULT_MAX_FRAME_BYTES),
        )
        .await
    }

    fn mark_read(service: &Service, path: &Path) {
        let bytes = fs::read(path).expect("fixture file exists");
        lock(&service.state.ledger).record_read(
            "chat",
            path,
            &bytes,
            f64::NAN,
            ReadObservation::WholeFile,
        );
    }

    #[tokio::test]
    async fn commits_add_update_delete_and_move_then_records_snapshots() {
        let (home, service) = fixture();
        let update = home.join("update.txt");
        let delete = home.join("delete.txt");
        let moved = home.join("moved.txt");
        fs::write(&update, "old\n").unwrap();
        fs::write(&delete, "gone\n").unwrap();
        fs::write(&moved, "move\n").unwrap();
        for path in [&update, &delete, &moved] {
            mark_read(&service, path);
        }
        let added = home.join("added.txt");
        let moved_to = home.join("moved-to.txt");
        let result = apply(
            Arc::clone(&service),
            params(json!({
                "chatId":"chat", "captureSnapshot":true,
                "operations":[
                    {"type":"add","inputPath":"added.txt","resolvedPath":added,"content":"added\n"},
                    {"type":"update","inputPath":"update.txt","resolvedPath":update,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]},
                    {"type":"delete","inputPath":"delete.txt","resolvedPath":delete},
                    {"type":"update","inputPath":"moved.txt","resolvedPath":moved,"moveTo":"moved-to.txt","resolvedMoveTo":moved_to,"hunks":[]}
                ]
            })),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(&added).unwrap(), "added\n");
        assert_eq!(fs::read_to_string(&update).unwrap(), "new\n");
        assert!(!delete.exists());
        assert_eq!(fs::read_to_string(&moved_to).unwrap(), "move\n");
        assert!(!moved.exists());
        assert_eq!(result["result"]["summary"], "4 files changed");
        assert_eq!(result["mutations"].as_array().unwrap().len(), 4);
        assert_eq!(result["mutations"][2]["afterHash"], "absent");
    }

    #[tokio::test]
    async fn rejects_unpaired_move_fields_before_reading_or_mutating() {
        let (home, service) = fixture();
        let source = home.join("source.txt");
        let destination = home.join("destination.txt");
        fs::write(&source, "unchanged\n").unwrap();

        for operation in [
            json!({"type":"update","inputPath":"source.txt","resolvedPath":source,"moveTo":"destination.txt","hunks":[]}),
            json!({"type":"update","inputPath":"source.txt","resolvedPath":source,"resolvedMoveTo":destination,"hunks":[]}),
        ] {
            let error = apply(
                Arc::clone(&service),
                params(json!({
                    "chatId":"chat", "captureSnapshot":true, "operations":[operation]
                })),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
            assert_eq!(error.details.unwrap()["kind"], "tool_argument");
            assert!(error.message.contains("expected both fields or neither"));
            assert_eq!(fs::read_to_string(&source).unwrap(), "unchanged\n");
            assert!(!destination.exists());
        }
    }

    #[tokio::test]
    async fn refuses_unread_partial_and_stale_sources_before_any_write() {
        let (home, service) = fixture();
        let file = home.join("source.txt");
        fs::write(&file, "one\ntwo\n").unwrap();
        let patch = || {
            params(
                json!({"chatId":"chat","captureSnapshot":false,"operations":[{"type":"update","inputPath":"source.txt","resolvedPath":file,"hunks":[{"lines":[{"type":"delete","content":"one","ending":"\n"},{"type":"add","content":"first","ending":"\n"}]}]}]}),
            )
        };
        let unread = apply(Arc::clone(&service), patch(), CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(unread.details.unwrap()["kind"], "file_not_read");
        lock(&service.state.ledger).record_read(
            "chat",
            &file,
            b"one\ntwo\n",
            f64::NAN,
            ReadObservation::Window(ObservedLineRange {
                start_line: 1,
                end_line: 1,
                total_lines: 2,
            }),
        );
        let partial = apply(Arc::clone(&service), patch(), CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(partial.details.unwrap()["kind"], "partial_read");
        mark_read(&service, &file);
        fs::write(&file, "outside\n").unwrap();
        let stale = apply(Arc::clone(&service), patch(), CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(stale.details.unwrap()["kind"], "stale_file");
        assert_eq!(fs::read_to_string(&file).unwrap(), "outside\n");
    }

    #[tokio::test]
    async fn matches_a_bom_stripped_text_view_and_preserves_its_bom() {
        let (home, service) = fixture();
        let file = home.join("bom.txt");
        fs::write(&file, "\u{feff}old\n").unwrap();
        mark_read(&service, &file);
        apply(Arc::clone(&service), params(json!({"chatId":"chat","captureSnapshot":false,"operations":[{"type":"update","inputPath":"bom.txt","resolvedPath":file,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]}]})), CancellationToken::new()).await.unwrap();
        assert_eq!(fs::read(&file).unwrap(), "\u{feff}new\n".as_bytes());
    }

    #[tokio::test]
    async fn conflicts_leave_every_destination_untouched_and_cancellation_leaks_no_lock() {
        let (home, service) = fixture();
        let file = home.join("conflict.txt");
        let conflict = apply(Arc::clone(&service), params(json!({"chatId":"chat","captureSnapshot":false,"operations":[{"type":"add","inputPath":"a","resolvedPath":file,"content":"one"},{"type":"add","inputPath":"b","resolvedPath":file,"content":"two"}]})), CancellationToken::new()).await.unwrap_err();
        assert_eq!(conflict.details.unwrap()["kind"], "tool_argument");
        assert!(!file.exists());
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let error = apply(
            Arc::clone(&service),
            params(json!({"chatId":"chat","captureSnapshot":false,"operations":[] })),
            cancelled,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, codes::CANCELLED);
        assert_eq!(service.state.locks.active_paths(), 0);
    }

    #[tokio::test]
    async fn rejects_ancestor_conflicts_in_either_order_before_any_write() {
        for reverse in [false, true] {
            let (home, service) = fixture();
            let parent = home.join("parent");
            let child = parent.join("child.txt");
            let mut operations = vec![
                json!({"type":"add","inputPath":"parent","resolvedPath":parent,"content":"parent"}),
                json!({"type":"add","inputPath":"parent/child.txt","resolvedPath":child,"content":"child"}),
            ];
            if reverse {
                operations.reverse();
            }
            let error = apply(
                Arc::clone(&service),
                params(json!({"chatId":"chat","captureSnapshot":false,"operations":operations})),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
            assert_eq!(error.details.unwrap()["kind"], "tool_argument");
            assert!(!parent.exists());
            assert!(!child.exists());
        }

        let (home, service) = fixture();
        let first = home.join("name");
        let second = home.join("name-longer");
        apply(
            service,
            params(
                json!({"chatId":"chat","captureSnapshot":false,"operations":[
                    {"type":"add","inputPath":"name","resolvedPath":first,"content":"one"},
                    {"type":"add","inputPath":"name-longer","resolvedPath":second,"content":"two"}
                ]}),
            ),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(first).unwrap(), "one");
        assert_eq!(fs::read_to_string(second).unwrap(), "two");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_patch_conflicts_reached_through_symlinked_parents() {
        use std::os::unix::fs::symlink;

        let (home, service) = fixture();
        let real = home.join("real");
        let alias = home.join("alias");
        fs::create_dir(&real).unwrap();
        symlink(&real, &alias).unwrap();
        let aliased = alias.join("file.txt");
        let direct = real.join("file.txt");
        fs::write(&direct, "unchanged\n").unwrap();
        mark_read(&service, &aliased);
        mark_read(&service, &direct);
        let error = apply(
            service,
            params(
                json!({"chatId":"chat","captureSnapshot":false,"operations":[
                    {"type":"delete","inputPath":"alias/file.txt","resolvedPath":aliased},
                    {"type":"delete","inputPath":"real/file.txt","resolvedPath":direct}
                ]}),
            ),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "tool_argument");
        assert_eq!(
            fs::read_to_string(real.join("file.txt")).unwrap(),
            "unchanged\n"
        );
    }

    #[tokio::test]
    async fn rejects_an_aggregate_snapshot_past_the_frame_limit_before_mutating() {
        let (home, service) = fixture();
        let first = home.join("first.txt");
        let second = home.join("second.txt");
        fs::write(&first, vec![b'a'; 1_600]).unwrap();
        fs::write(&second, vec![b'b'; 1_600]).unwrap();
        mark_read(&service, &first);
        mark_read(&service, &second);
        let error = super::apply(
            service,
            params(json!({"chatId":"chat","captureSnapshot":true,"operations":[
                {"type":"delete","inputPath":"first.txt","resolvedPath":first},
                {"type":"delete","inputPath":"second.txt","resolvedPath":second}
            ]})),
            CancellationToken::new(),
            ResponseBudget::limited(mango_protocol::codec::ndjson::MIN_MAX_FRAME_BYTES),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, codes::FRAME_TOO_LARGE);
        assert_eq!(
            error.details.as_ref().unwrap()["kind"],
            "snapshot_too_large"
        );
        assert_eq!(error.details.as_ref().unwrap()["limitBytes"], 4_096);
        assert_eq!(fs::read(&first).unwrap(), vec![b'a'; 1_600]);
        assert_eq!(fs::read(&second).unwrap(), vec![b'b'; 1_600]);
    }

    #[tokio::test]
    async fn rejects_an_aggregate_patch_result_past_the_frame_limit_before_mutating() {
        let (home, service) = fixture();
        let paths = (0..40)
            .map(|index| home.join(format!("result-{index:02}-{}", "x".repeat(100))))
            .collect::<Vec<_>>();
        let operations = paths
            .iter()
            .map(|path| {
                json!({
                    "type":"add",
                    "inputPath":path.file_name().and_then(|name| name.to_str()).unwrap(),
                    "resolvedPath":path,
                    "content":"new"
                })
            })
            .collect::<Vec<_>>();

        let error = super::apply(
            service,
            params(json!({
                "chatId":"chat", "captureSnapshot":false, "operations":operations
            })),
            CancellationToken::new(),
            ResponseBudget::limited(mango_protocol::codec::ndjson::MIN_MAX_FRAME_BYTES),
        )
        .await
        .unwrap_err();

        assert_eq!(error.code, codes::FRAME_TOO_LARGE);
        assert_eq!(error.details.as_ref().unwrap()["limitBytes"], 4_096);
        assert!(paths.iter().all(|path| !path.exists()));
    }

    #[test]
    fn patch_response_pins_the_summary_wording_and_both_lists() {
        let one = patch_response(vec![json!({"path": "a"})], vec![json!({"op": "edit"})]);
        assert_wire_eq!(
            one,
            json!({
                "result": {"files": [{"path": "a"}], "summary": "1 file changed"},
                "mutations": [{"op": "edit"}],
            }),
            "expected a singular summary for one file | received a different object"
        );

        let none = patch_response(Vec::new(), Vec::new());
        assert_wire_eq!(
            none,
            json!({"result": {"files": [], "summary": "0 files changed"}, "mutations": []}),
            "expected a plural summary for no files | received a different object"
        );
    }

    fn assert_no_paths_left_changed(error: &RemoteError) {
        let left = error.details.as_ref().and_then(|it| it.get("changedPaths"));
        assert_eq!(left, None, "expected a full rollback: {}", error.message);
    }

    /// Every file below `root` with its content, to compare a whole tree.
    fn files_below(root: &Path) -> Vec<(PathBuf, String)> {
        let mut files = Vec::new();
        for entry in fs::read_dir(root).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files.extend(files_below(&path));
            } else {
                files.push((path.clone(), fs::read_to_string(&path).unwrap()));
            }
        }
        files.sort();
        files
    }

    /// A patch that updates, adds, updates and moves, and deletes two files,
    /// in a directory of its own.
    fn patch_of_every_kind(service: &Service, root: &Path) -> ApplyPatchParams {
        fs::create_dir(root).unwrap();
        for name in ["update", "move", "delete", "delete-last"] {
            let path = root.join(name);
            fs::write(&path, format!("{name} before\n")).unwrap();
            mark_read(service, &path);
        }
        let hunks = |name: &str| {
            json!([{"lines":[
                {"type":"delete","content":format!("{name} before"),"ending":"\n"},
                {"type":"add","content":format!("{name} after"),"ending":"\n"}
            ]}])
        };
        params(json!({
            "chatId":"chat", "captureSnapshot":true,
            "operations":[
                {"type":"update","inputPath":"update","resolvedPath":root.join("update"),"hunks":hunks("update")},
                {"type":"add","inputPath":"add","resolvedPath":root.join("add"),"content":"add after\n"},
                {"type":"update","inputPath":"move","resolvedPath":root.join("move"),
                    "moveTo":"moved","resolvedMoveTo":root.join("moved"),"hunks":hunks("move")},
                {"type":"delete","inputPath":"delete","resolvedPath":root.join("delete")},
                {"type":"delete","inputPath":"delete-last","resolvedPath":root.join("delete-last")}
            ]
        }))
    }

    #[test]
    fn a_patch_that_fails_in_its_last_step_leaves_every_file_as_it_was() {
        let (home, service) = fixture();
        let root = home.join("project");
        let parameters = patch_of_every_kind(&service, &root);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            for name in ["update", "move", "delete"] {
                fs::set_permissions(root.join(name), fs::Permissions::from_mode(0o750)).unwrap();
            }
        }
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        let mut expected = files_below(&root);
        expected
            .iter_mut()
            .find(|(path, _)| path.ends_with("delete-last"))
            .unwrap()
            .1 = "saved by an editor\n".to_owned();
        let save_last_file =
            || fs::write(root.join("delete-last"), "saved by an editor\n").unwrap();

        let result = commit_revalidated_with_hook(
            &service,
            &parameters,
            &planned,
            &revalidated,
            &cancel,
            save_last_file,
        );

        assert_eq!(
            files_below(&root),
            expected,
            "expected the failed patch to leave every file as it was"
        );
        let error = result.expect_err("a file that changed is not deleted");
        assert_no_paths_left_changed(&error);
        assert!(
            error
                .message
                .contains("changed on disk since it was last read"),
            "expected the refused deletion as the cause | received: {}",
            error.message
        );
        #[cfg(unix)]
        for name in ["update", "move", "delete"] {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(root.join(name)).unwrap().permissions().mode() & 0o777;
            assert_eq!(
                mode, 0o750,
                "expected \"{name}\" to keep mode 750, received {mode:o}"
            );
        }
        // The files are what the chat read, so the patch can be sent again.
        mark_read(&service, &root.join("delete-last"));
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        commit_operations(&service, &parameters, &planned, &cancel).unwrap();
        let names: Vec<_> = files_below(&root);
        assert_eq!(names.len(), 3, "received {names:?}");
    }

    #[test]
    fn a_rollback_keeps_what_was_saved_meanwhile_and_names_those_files() {
        let (home, service) = fixture();
        let root = home.join("project");
        let parameters = patch_of_every_kind(&service, &root);
        let planned = plan_operations(&service, &parameters, &CancellationToken::new()).unwrap();
        let policy = PathPolicy::default().compile().unwrap();
        let mut journal = Vec::new();
        commit_steps(&policy, &planned, &mut journal).unwrap();
        for name in ["update", "add", "moved", "delete"] {
            fs::write(root.join(name), "saved by an editor\n").unwrap();
        }

        let error = roll_back(&policy, journal, &io::path_error("the disk is full"));

        let contents: Vec<_> = files_below(&root)
            .into_iter()
            .map(|(path, content)| (path.file_name().unwrap().to_owned(), content))
            .collect();
        let saved = "saved by an editor\n".to_owned();
        assert_eq!(
            contents,
            [
                ("add".into(), saved.clone()),
                ("delete".into(), saved.clone()),
                ("delete-last".into(), "delete-last before\n".to_owned()),
                ("moved".into(), saved.clone()),
                ("update".into(), saved),
            ],
            "expected every save kept and the untouched deletion undone"
        );
        let expected = ["delete", "move", "moved", "add", "update"].map(|name| root.join(name));
        assert_eq!(
            error.details.as_ref().unwrap()["changedPaths"],
            json!(expected),
            "received: {}",
            error.message
        );
        assert!(
            error.message.contains("Cause: the disk is full"),
            "received: {}",
            error.message
        );
    }

    #[test]
    fn a_failed_step_is_named_only_when_it_left_a_change() {
        let (home, service) = fixture();
        let root = home.join("project");
        let parameters = patch_of_every_kind(&service, &root);
        let planned = plan_operations(&service, &parameters, &CancellationToken::new()).unwrap();
        let policy = PathPolicy::default().compile().unwrap();
        let uncertain = |operation| {
            let error = io::path_error("half done").with_detail("pathsMayHaveChanged", true);
            let mut journal = Vec::new();
            let cause = note_uncertain(&mut journal, operation, error);
            roll_back(&policy, journal, &cause)
        };

        let moved = planned.iter().find(|it| operation_paths(it).len() == 2);
        assert_no_paths_left_changed(&uncertain(moved.unwrap()));
        fs::copy(root.join("move"), root.join("moved")).unwrap();
        assert_eq!(
            uncertain(moved.unwrap()).details.unwrap()["changedPaths"],
            json!([root.join("moved")])
        );
    }

    #[test]
    fn move_snapshot_uses_the_committed_destination_hash() {
        let (home, service) = fixture();
        let source = home.join("source.txt");
        let destination = home.join("destination.txt");
        fs::write(&source, "source\n").unwrap();
        mark_read(&service, &source);
        let parameters = params(json!({
            "chatId":"chat", "captureSnapshot":true,
            "operations":[{"type":"update","inputPath":"source.txt","resolvedPath":source,"moveTo":"destination.txt","resolvedMoveTo":destination,"hunks":[]}]
        }));
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        let policy = PathPolicy::default().compile().unwrap();
        io::move_no_overwrite(&policy, &source, &destination).unwrap();
        fs::write(&destination, "external\n").unwrap();
        let committed_hash = io::hash_file(&policy, &destination).unwrap();
        let result = outcomes(
            &service,
            &parameters,
            &planned,
            &revalidated,
            &[None],
            &[Some(committed_hash.clone())],
        );
        assert_eq!(result["mutations"][0]["afterHash"], committed_hash);
        assert_ne!(result["result"]["files"][0]["sha256"], committed_hash);
    }

    #[test]
    fn an_earlier_move_is_undone_when_a_later_move_fails() {
        let (home, service) = fixture();
        let first = home.join("first.txt");
        let first_to = home.join("first-to.txt");
        let second = home.join("second.txt");
        let second_to = home.join("second-to.txt");
        fs::write(&first, "one\n").unwrap();
        fs::write(&second, "two\n").unwrap();
        mark_read(&service, &first);
        mark_read(&service, &second);
        let parameters = params(json!({
            "chatId":"chat", "captureSnapshot":false,
            "operations":[
                {"type":"update","inputPath":"first.txt","resolvedPath":first,"moveTo":"first-to.txt","resolvedMoveTo":first_to,"hunks":[]},
                {"type":"update","inputPath":"second.txt","resolvedPath":second,"moveTo":"second-to.txt","resolvedMoveTo":second_to,"hunks":[]}
            ]
        }));
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        fs::write(&second_to, "external\n").unwrap();
        let error =
            commit_revalidated(&service, &parameters, &planned, &revalidated, &cancel).unwrap_err();
        assert_no_paths_left_changed(&error);
        assert_eq!(fs::read_to_string(first).unwrap(), "one\n");
        assert!(!first_to.exists());
        assert_eq!(fs::read_to_string(second).unwrap(), "two\n");
    }

    #[test]
    fn refuses_a_later_patch_write_changed_after_revalidation() {
        let (home, service) = fixture();
        let first = home.join("first.txt");
        let second = home.join("second.txt");
        fs::write(&first, "one\n").unwrap();
        fs::write(&second, "two\n").unwrap();
        mark_read(&service, &first);
        mark_read(&service, &second);
        let parameters = params(json!({
            "chatId":"chat", "captureSnapshot":false,
            "operations":[
                {"type":"update","inputPath":"first.txt","resolvedPath":first,"hunks":[{"lines":[{"type":"delete","content":"one","ending":"\n"},{"type":"add","content":"first","ending":"\n"}]}]},
                {"type":"update","inputPath":"second.txt","resolvedPath":second,"hunks":[{"lines":[{"type":"delete","content":"two","ending":"\n"},{"type":"add","content":"second","ending":"\n"}]}]}
            ]
        }));
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        fs::write(&second, "external\n").unwrap();

        let error =
            commit_revalidated(&service, &parameters, &planned, &revalidated, &cancel).unwrap_err();

        assert_eq!(error.details.as_ref().unwrap()["kind"], "path_access");
        assert!(error.message.contains("file changed after revalidation"));
        assert_no_paths_left_changed(&error);
        assert_eq!(fs::read_to_string(&first).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "external\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_a_read_only_file_before_the_first_write() {
        use std::os::unix::fs::PermissionsExt;

        let (home, service) = fixture();
        let first = home.join("first.txt");
        let second = home.join("second.txt");
        fs::write(&first, "one\n").unwrap();
        fs::write(&second, "two\n").unwrap();
        mark_read(&service, &first);
        mark_read(&service, &second);
        fs::set_permissions(&second, fs::Permissions::from_mode(0o444)).unwrap();
        let error = apply(
            Arc::clone(&service),
            params(json!({"chatId":"chat","captureSnapshot":false,"operations":[
                {"type":"update","inputPath":"first.txt","resolvedPath":first,"hunks":[{"lines":[{"type":"delete","content":"one","ending":"\n"},{"type":"add","content":"first","ending":"\n"}]}]},
                {"type":"update","inputPath":"second.txt","resolvedPath":second,"hunks":[{"lines":[{"type":"delete","content":"two","ending":"\n"},{"type":"add","content":"second","ending":"\n"}]}]}
            ]})),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.message,
            format!(
                "Patch could not be applied:\n- Update \"second.txt\": Cannot write \"{}\": the file is not writable.",
                second.display()
            )
        );
        assert_eq!(error.details.as_ref().unwrap()["kind"], "path_access");
        assert_eq!(fs::read_to_string(&first).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(&second).unwrap(), "two\n");
    }

    #[tokio::test]
    async fn cancellation_while_queued_for_the_patch_lock_has_no_effect() {
        let (home, service) = fixture();
        let file = home.join("queued.txt");
        fs::write(&file, "old\n").unwrap();
        mark_read(&service, &file);
        let held = service
            .state
            .locks
            .acquire(vec![file.clone()], &CancellationToken::new())
            .await
            .unwrap();
        let cancel = CancellationToken::new();
        let task = tokio::spawn(apply(
            Arc::clone(&service),
            params(
                json!({"chatId":"chat","captureSnapshot":false,"operations":[{"type":"update","inputPath":"queued.txt","resolvedPath":file,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]}]}),
            ),
            cancel.clone(),
        ));
        tokio::task::yield_now().await;
        cancel.cancel();
        drop(held);
        assert_eq!(task.await.unwrap().unwrap_err().code, codes::CANCELLED);
        assert_eq!(fs::read_to_string(&file).unwrap(), "old\n");
        assert_eq!(service.state.locks.active_paths(), 0);
    }

    /// A pre-cancelled patch is refused as CANCELLED before planning reads
    /// or writes anything: every target keeps its bytes, the added file is
    /// never created, and no path lock is left behind.
    #[tokio::test]
    async fn a_pre_cancelled_patch_is_refused_before_any_operation() {
        let (home, service) = fixture();
        let update = home.join("update.txt");
        let added = home.join("added.txt");
        fs::write(&update, "old\n").unwrap();
        mark_read(&service, &update);
        let cancel = CancellationToken::new();
        cancel.cancel();

        let refused = apply(
            Arc::clone(&service),
            params(json!({"chatId":"chat","captureSnapshot":true,"operations":[
                {"type":"update","inputPath":"update.txt","resolvedPath":update,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]},
                {"type":"add","inputPath":"added.txt","resolvedPath":added,"content":"added\n"}
            ]})),
            cancel,
        )
        .await;
        let code = refused.as_ref().err().map(|error| error.code.clone());
        assert_eq!(
            code.as_deref(),
            Some(codes::CANCELLED),
            "expected a pre-cancelled apply-patch refused as {} | received: {refused:?}",
            codes::CANCELLED
        );
        let state = (
            fs::read_to_string(&update).unwrap(),
            added.exists(),
            service.state.locks.active_paths(),
        );
        assert_eq!(
            state,
            ("old\n".to_owned(), false, 0),
            "expected (update content, added exists, active locks) = (old, false, 0) | received: {state:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn revalidation_refuses_a_path_that_a_symlink_switches_outside_policy() {
        use std::os::unix::fs::symlink;

        let (home, service) = fixture();
        let safe = home.join("safe");
        let outside = home.join("outside");
        fs::create_dir_all(&safe).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(safe.join("file.txt"), "old\n").unwrap();
        fs::write(outside.join("file.txt"), "outside\n").unwrap();
        let link = home.join("link");
        symlink(&safe, &link).unwrap();
        let path = link.join("file.txt");
        mark_read(&service, &path);
        let parameters = params(json!({
            "chatId":"chat", "captureSnapshot":false,
            "pathPolicy":{"allowedRoots":[],"deniedRoots":[],"containmentRoot":safe},
            "operations":[{"type":"update","inputPath":"link/file.txt","resolvedPath":path,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]}]
        }));
        let planned = plan_operations(&service, &parameters, &CancellationToken::new()).unwrap();
        fs::remove_file(&link).unwrap();
        symlink(&outside, &link).unwrap();
        let error =
            revalidate_operations(&service, &parameters, &planned, &CancellationToken::new())
                .unwrap_err();
        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert_eq!(fs::read_to_string(safe.join("file.txt")).unwrap(), "old\n");
    }

    #[cfg(unix)]
    #[test]
    fn final_policy_check_cannot_be_raced_into_an_outside_patch_write() {
        use std::os::unix::fs::symlink;

        let (home, service) = fixture();
        let root = home.join("root");
        let safe = root.join("safe");
        let outside = home.join("outside");
        fs::create_dir_all(&safe).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(safe.join("file.txt"), "old\n").unwrap();
        fs::write(outside.join("file.txt"), "outside\n").unwrap();
        let link = root.join("link");
        symlink(&safe, &link).unwrap();
        let path = link.join("file.txt");
        mark_read(&service, &path);
        let parameters = params(json!({
            "chatId":"chat", "captureSnapshot":false,
            "pathPolicy":{"allowedRoots":[],"deniedRoots":[],"containmentRoot":root},
            "operations":[{"type":"update","inputPath":"link/file.txt","resolvedPath":path,"hunks":[{"lines":[{"type":"delete","content":"old","ending":"\n"},{"type":"add","content":"new","ending":"\n"}]}]}]
        }));
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        let swap_link = || {
            fs::remove_file(&link).unwrap();
            std::os::unix::fs::symlink(&outside, &link).unwrap();
        };

        let error = commit_revalidated_with_hook(
            &service,
            &parameters,
            &planned,
            &revalidated,
            &cancel,
            swap_link,
        )
        .unwrap_err();

        assert_eq!(error.details.unwrap()["kind"], "path_access");
        assert_eq!(fs::read_to_string(safe.join("file.txt")).unwrap(), "old\n");
        assert_eq!(
            fs::read_to_string(outside.join("file.txt")).unwrap(),
            "outside\n"
        );
    }

    #[test]
    fn consent_revoked_during_revalidation_refuses_before_the_first_write() {
        let (home, service) = fixture();
        let path = home.join("new.txt");
        let parameters = params(
            json!({"chatId":"chat","captureSnapshot":false,"operations":[{"type":"add","inputPath":"new.txt","resolvedPath":path,"content":"new"}]}),
        );
        let cancel = CancellationToken::new();
        let planned = plan_operations(&service, &parameters, &cancel).unwrap();
        let revalidated = revalidate_operations(&service, &parameters, &planned, &cancel).unwrap();
        crate::runtime_home::write_runtime_slot_config(
            RuntimeSlot::Host,
            &home,
            &[("allow", Some(json!({"fsWrite":false})))],
        )
        .unwrap();
        let error =
            commit_revalidated(&service, &parameters, &planned, &revalidated, &cancel).unwrap_err();
        assert_eq!(error.code, codes::DENIED);
        assert!(!path.exists());
    }

    /// A patch move proves the destination holds the bytes it just
    /// revalidated (or wrote), so the destination is fresh for the next patch
    /// and the vacated source is not, as the TypeScript runtime's rekey did.
    #[tokio::test]
    async fn a_patch_move_leaves_the_destination_fresh_and_the_source_forgotten() {
        for hunks in [
            json!([]),
            json!([{"lines":[{"type":"delete","content":"before","ending":"\n"},{"type":"add","content":"after","ending":"\n"}]}]),
        ] {
            let (home, service) = fixture();
            let source = home.join("source.txt");
            let destination = home.join("moved").join("destination.txt");
            fs::write(&source, "before\n").unwrap();
            mark_read(&service, &source);
            apply(
                Arc::clone(&service),
                params(json!({
                    "chatId":"chat", "captureSnapshot":false,
                    "operations":[{"type":"update","inputPath":"source.txt","resolvedPath":source,
                        "moveTo":"moved/destination.txt","resolvedMoveTo":destination,"hunks":hunks}]
                })),
                CancellationToken::new(),
            )
            .await
            .unwrap();
            let current = fs::read_to_string(&destination).unwrap();
            let follow_up = apply(
                Arc::clone(&service),
                params(json!({
                    "chatId":"chat", "captureSnapshot":false,
                    "operations":[{"type":"update","inputPath":"moved/destination.txt","resolvedPath":destination,
                        "hunks":[{"lines":[{"type":"delete","content":current.trim_end(),"ending":"\n"},{"type":"add","content":"edited","ending":"\n"}]}]}]
                })),
                CancellationToken::new(),
            )
            .await;
            assert!(
                follow_up.is_ok(),
                "expected the moved destination editable without a re-read (hunks {hunks}) | received: {follow_up:?}"
            );
            assert_eq!(fs::read_to_string(&destination).unwrap(), "edited\n");
            let source_entry = lock(&service.state.ledger).complete_entry("chat", &source);
            assert!(
                source_entry.is_err(),
                "expected no freshness left for the vacated source | received: {source_entry:?}"
            );
        }
    }
}
