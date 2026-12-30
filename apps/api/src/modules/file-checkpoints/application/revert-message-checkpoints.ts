import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type {
  RevertChatFileCheckpointsResponse,
  RevertConflictReason,
} from '@mangostudio/shared/file-checkpoints';
import {
  RUNTIME_ABSENT_HASH,
  RuntimeSnapshotConflictError,
  type RuntimeSnapshotRevertParams,
  SNAPSHOT_CHUNK_MAX_BYTES,
  SNAPSHOT_INLINE_MAX_BYTES,
  SNAPSHOT_LEGACY_INLINE_MAX_BYTES,
} from '@mangostudio/shared/runtime-contract';
import type { Kysely } from 'kysely';

import type { Database, FileCheckpointSelect } from '../../../db/types';
import { publishChatListInvalidation } from '../../../services/realtime/chat-list-invalidation';
import { getRuntimeClient, runtimeStagesSnapshots } from '../../../services/runtime-client';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import { scheduleGitFileMutationInvalidation } from '../../git/application/git-realtime-service';
import {
  buildWorkdirPolicy,
  resolveEffectiveRestrictToolsToWorkdir,
} from '../../workspaces/application/workdir-policy';
import {
  checkpointBlobExists,
  checkpointBlobSize,
  hashCheckpointBytes,
  readCheckpointBlob,
  readCheckpointBlobChunks,
} from '../infrastructure/checkpoint-blob-store';
import {
  listActiveCheckpointsForMessage,
  markCheckpointsReverted,
} from '../infrastructure/checkpoint-repository';
import {
  listUncheckpointedSourcesForMessage,
  listUnrecordedPathsByMessage,
} from '../infrastructure/uncheckpointed-source-repository';
import { stateLeftBefore } from './outside-changes';

export class FileCheckpointConflictError extends Error {
  constructor(
    readonly resolvedPath: string,
    readonly reason: RevertConflictReason,
    message: string
  ) {
    super(message);
    this.name = 'FileCheckpointConflictError';
  }
}

/**
 * Undoes one assistant message's checkpointed file mutations, and reports what
 * it could not undo.
 *
 * `revertedFiles` alone reads as "the turn was undone", which is false for any
 * turn that also wrote through a shell command or an MCP server: those writes
 * were never snapshotted, so nothing here restores them. `uncheckpointedSources`
 * is the count's qualifier and is reported even when there was nothing to
 * revert. `unrecordedPaths` names what a file tool without a known outcome could
 * have changed.
 */
export async function revertMessageFileCheckpoints(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<RevertChatFileCheckpointsResponse> {
  const uncheckpointedSources = await listUncheckpointedSourcesForMessage(db, chatId, messageId);
  const unrecorded = await listUnrecordedPathsByMessage(db, chatId, [messageId]);
  const unrecordedPaths = unrecorded.get(messageId);
  const notReverted = { uncheckpointedSources, ...(unrecordedPaths ? { unrecordedPaths } : {}) };
  const rows = await listActiveCheckpointsForMessage(db, chatId, messageId);
  if (rows.length === 0) return { revertedFiles: 0, ...notReverted };

  const reverted = revertedStateByPath(rows);
  const expected = [...finalStateByPath(rows)].map(([path, afterHash]) => {
    const revertedHash = reverted.get(path);
    return { path, afterHash, ...(revertedHash === undefined ? {} : { revertedHash }) };
  });
  const runtimeContext = await resolveRevertRuntimeContext(
    db,
    chatId,
    checkpointEnvironmentId(rows)
  );
  const runtime = await getRuntimeClient(runtimeContext.userId, runtimeContext.environmentId);
  const target: RevertTarget = {
    runtime,
    stagesSnapshots: await runtimeStagesSnapshots(
      runtimeContext.userId,
      runtimeContext.environmentId
    ),
  };
  // Blobs too large for one frame are uploaded to the runtime first and named in
  // the operation; the finally below frees those uploads however the revert ends.
  const uploadedIds: string[] = [];
  let result: { revertedFiles: number };
  let askedToRevert = false;
  try {
    const operations = await buildRevertOperations(target, rows, uploadedIds);
    askedToRevert = true;
    result = await runtime.snapshot.revert({
      chatId,
      expected,
      operations,
      ...(runtimeContext.containmentRoot
        ? { containmentRoot: runtimeContext.containmentRoot }
        : {}),
    });
  } catch (error) {
    if (error instanceof RuntimeSnapshotConflictError) {
      throw diskConflictError(error.resolvedPath, expected);
    }
    throw error;
  } finally {
    // Also after a failure: a revert that stops at a file somebody saved has already restored
    // the ones before it, and a lost connection hides how far it got.
    if (askedToRevert) scheduleGitFileMutationInvalidation({ ...runtimeContext, chatId });
    await Promise.all(
      uploadedIds.map((stagedId) => runtime.snapshot.release({ stagedId }).catch(() => undefined))
    );
  }

  await markCheckpointsReverted(db, rows, Date.now());
  // Every tab still offers this revert until it reads the chat again.
  publishChatListInvalidation(runtimeContext.userId);
  return { ...result, ...notReverted };
}

/**
 * Where the turn left a file, that file is no longer the one it left. Anywhere
 * else, whatever stands there keeps the revert from using the name.
 */
function diskConflictError(
  path: string,
  expected: RuntimeSnapshotRevertParams['expected']
): FileCheckpointConflictError {
  const left = expected.find((entry) => entry.path === path)?.afterHash ?? RUNTIME_ABSENT_HASH;
  if (left !== RUNTIME_ABSENT_HASH) {
    return new FileCheckpointConflictError(
      path,
      'changed',
      `Cannot revert "${path}": the file changed on disk since this assistant message completed.`
    );
  }
  return new FileCheckpointConflictError(
    path,
    'in-the-way',
    `Cannot revert: "${path}" is in the way. Move it somewhere else, then revert again.`
  );
}

/**
 * Every row a message wrote was captured against one environment. Reverting
 * elsewhere would replay that host's absolute paths on another, so a mixed set
 * is a corrupt manifest rather than something to pick a winner from.
 */
function checkpointEnvironmentId(rows: readonly FileCheckpointSelect[]): string {
  const environmentIds = new Set(rows.map((row) => row.environmentId));
  if (environmentIds.size > 1) {
    throw new Error(
      `Checkpoints for this message span multiple environments: ${[...environmentIds].join(', ')}.`
    );
  }
  return rows[0]?.environmentId ?? LOCAL_ENVIRONMENT_ID;
}

/**
 * When tools are restricted to the chat workdir, revert uses the same runtime
 * containment root so checkpoint paths cannot escape after the fact.
 */
async function resolveRevertRuntimeContext(
  db: Kysely<Database>,
  chatId: string,
  environmentId: string
): Promise<{
  userId: string;
  environmentId: string;
  containmentRoot?: string;
}> {
  const chat = await db
    .selectFrom('chats')
    .select(['userId', 'environmentId', 'workdir', 'restrictToolsToWorkdir'])
    .where('id', '=', chatId)
    .executeTakeFirst();
  if (!chat?.userId) {
    throw new Error(`Cannot resolve runtime for missing chat "${chatId}".`);
  }

  const base = { userId: chat.userId, environmentId };
  // The workdir policy describes wherever the chat points now. Once that is a
  // different environment it says nothing about the host these paths came from,
  // so it is not a boundary those checkpoints can be checked against.
  if (chat.environmentId !== environmentId || !chat.workdir) return base;

  const appSettings = await getAppSettings(db, chat.userId);
  const chatOverride =
    chat.restrictToolsToWorkdir === null ? null : chat.restrictToolsToWorkdir !== 0;
  const restricted = resolveEffectiveRestrictToolsToWorkdir(
    appSettings.workspaceSettings?.restrictToolsToWorkdir ??
      DEFAULT_WORKSPACE_SETTINGS.restrictToolsToWorkdir,
    chatOverride
  );
  const policy = buildWorkdirPolicy(chat.workdir, restricted);
  return policy?.restricted ? { ...base, containmentRoot: policy.root } : base;
}

/** The runtime a revert replays on, and whether it can take staged uploads. */
interface RevertTarget {
  readonly runtime: Awaited<ReturnType<typeof getRuntimeClient>>;
  /** False for a runtime that predates the staging methods: restores must ride inline. */
  readonly stagesSnapshots: boolean;
}

/** Where a restore's bytes come from: inline in the operation, or an upload the runtime holds. */
type RestoreContent =
  { readonly contentBase64: string } | { readonly stagedId: string; readonly hash: string };

/**
 * `uploadedIds` receives every upload as soon as it is created, so the caller can
 * release them even when a later row fails to build.
 */
async function buildRevertOperations(
  target: RevertTarget,
  rows: readonly FileCheckpointSelect[],
  uploadedIds: string[]
): Promise<RuntimeSnapshotRevertParams['operations']> {
  const operations: RuntimeSnapshotRevertParams['operations'][number][] = [];
  const leftBefore = stateLeftBefore(rows);
  for (const row of [...rows].reverse()) {
    // The turn had left nothing here and somebody else made the file. It has to
    // go before the step that emptied the name can be undone.
    const madeByOthers = row.beforeHash !== null && leftBefore.get(row.id) === RUNTIME_ABSENT_HASH;
    switch (madeByOthers && row.op !== 'move' ? 'create' : row.op) {
      case 'create':
        operations.push({ type: 'create', path: row.path });
        break;
      case 'delete':
      case 'edit':
        operations.push({
          type: 'restore',
          path: row.path,
          ...(await restoreContent(target, row, uploadedIds)),
          ...restoreAccess(row),
        });
        break;
      case 'move':
        if (!row.movedTo) throw blobUnavailableError(row);
        operations.push({
          type: 'move',
          path: row.path,
          movedTo: row.movedTo,
          ...(await restoreContent(target, row, uploadedIds)),
          ...restoreAccess(row),
        });
        if (madeByOthers) operations.push({ type: 'create', path: row.path });
        break;
      default:
        throw new Error(`Unknown checkpoint op: ${row.op}`);
    }
  }
  return operations;
}

/** The permissions and the owner to restore; none recorded leaves them to the runtime. */
function restoreAccess({ beforeMode, beforeOwner }: FileCheckpointSelect): {
  readonly mode?: number;
  readonly owner?: string;
} {
  return {
    ...(beforeMode === null ? {} : { mode: beforeMode }),
    ...(beforeOwner === null ? {} : { owner: beforeOwner }),
  };
}

/**
 * A blob up to {@link SNAPSHOT_INLINE_MAX_BYTES} rides in the operation, after
 * its hash is checked here. A bigger one is streamed to the runtime in bounded chunks and named by id and
 * hash; the runtime verifies the hash before it changes any file, so a corrupt
 * or truncated upload refuses the whole revert instead of half applying it.
 *
 * A runtime without the staging methods takes every blob inline, as before,
 * up to what such a runtime could ever have captured
 * ({@link SNAPSHOT_LEGACY_INLINE_MAX_BYTES}). A bigger blob was captured by a
 * newer runtime and has no way onto this one, so the revert is refused up front
 * instead of failing on an unknown method or parameter mid-upload.
 */
async function restoreContent(
  { runtime, stagesSnapshots }: RevertTarget,
  row: FileCheckpointSelect,
  uploadedIds: string[]
): Promise<RestoreContent> {
  if (!row.blobKey) {
    throw new FileCheckpointConflictError(
      row.path,
      'no-copy',
      `Cannot revert "${row.path}": its content before this assistant message was not captured, ` +
        'so there is nothing to restore.'
    );
  }
  if (!(await checkpointBlobExists(row.blobKey))) throw blobUnavailableError(row);

  const size = checkpointBlobSize(row.blobKey);
  const inlineMaxBytes = stagesSnapshots
    ? SNAPSHOT_INLINE_MAX_BYTES
    : SNAPSHOT_LEGACY_INLINE_MAX_BYTES;
  if (size <= inlineMaxBytes) {
    const bytes = await readCheckpointBlob(row.blobKey);
    if (!bytes) throw blobUnavailableError(row);
    // An inline operation carries no hash for the runtime to check.
    if (hashCheckpointBytes(bytes) !== row.blobKey) {
      throw new FileCheckpointConflictError(
        row.path,
        'no-copy',
        `Cannot revert "${row.path}": its stored content from before this assistant message is ` +
          'damaged, so the file was left as it is.'
      );
    }
    return { contentBase64: Buffer.from(bytes).toString('base64') };
  }
  if (!stagesSnapshots) {
    throw new FileCheckpointConflictError(
      row.path,
      'runtime-too-old',
      `Cannot revert "${row.path}": its stored content is ${size} bytes, and the runtime on this ` +
        `environment accepts at most ${SNAPSHOT_LEGACY_INLINE_MAX_BYTES} bytes per file. ` +
        'Update that runtime to revert it.'
    );
  }

  const stagedId = crypto.randomUUID();
  uploadedIds.push(stagedId);
  let offset = 0;
  try {
    for await (const chunk of readCheckpointBlobChunks(row.blobKey, SNAPSHOT_CHUNK_MAX_BYTES)) {
      await runtime.snapshot.stageChunk({
        stagedId,
        offset,
        contentBase64: Buffer.from(chunk).toString('base64'),
      });
      offset += chunk.byteLength;
    }
  } catch (error) {
    // The blob vanishing mid-read is the same condition as it being gone up front.
    if (!(await checkpointBlobExists(row.blobKey))) throw blobUnavailableError(row);
    throw error;
  }
  return { stagedId, hash: row.blobKey };
}

function blobUnavailableError(row: FileCheckpointSelect): FileCheckpointConflictError {
  return new FileCheckpointConflictError(
    row.path,
    'no-copy',
    `Cannot revert "${row.path}": its stored content from before this assistant message is no ` +
      'longer available.'
  );
}

/**
 * Replays the message's rows to derive what it left on disk, path by path. Only
 * these final states are safe to compare before reverting.
 */
function finalStateByPath(rows: readonly FileCheckpointSelect[]): Map<string, string> {
  const expected = new Map<string, string>();
  for (const row of rows) {
    const afterHash = row.afterHash ?? RUNTIME_ABSENT_HASH;
    if (row.movedTo) {
      expected.set(row.path, RUNTIME_ABSENT_HASH);
      expected.set(row.movedTo, afterHash);
    } else {
      expected.set(row.path, afterHash);
    }
  }
  return expected;
}

/**
 * The mirror image of {@link finalStateByPath}: what a completed revert leaves
 * on disk. Undoing a row hands its path back its captured `beforeHash` and
 * empties whatever it had moved content to, so replaying the rows backwards —
 * the order revert itself uses — lands on the earliest state of every path.
 *
 * A revert whose bookkeeping write failed leaves exactly this, and it is what
 * lets the retry tell its own finished work apart from an outside edit.
 */
function revertedStateByPath(rows: readonly FileCheckpointSelect[]): Map<string, string> {
  const reverted = new Map<string, string>();
  for (const row of [...rows].reverse()) {
    if (row.movedTo) reverted.set(row.movedTo, RUNTIME_ABSENT_HASH);
    reverted.set(
      row.path,
      row.op === 'create' ? RUNTIME_ABSENT_HASH : (row.beforeHash ?? RUNTIME_ABSENT_HASH)
    );
  }
  return reverted;
}
