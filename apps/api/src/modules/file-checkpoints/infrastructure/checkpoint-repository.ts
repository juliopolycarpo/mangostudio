import type { Kysely } from 'kysely';

import type {
  Database,
  FileCheckpointInsert,
  FileCheckpointRowSource,
  FileCheckpointSelect,
} from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { pathWithAbove, separatorOf } from '../domain/nested-paths';
import { checkpointBlobSize, deleteCheckpointBlobIfUnreferenced } from './checkpoint-blob-store';
import { deleteMessageUncheckpointedSources } from './uncheckpointed-source-repository';

const MAX_CHECKPOINT_MESSAGES_PER_CHAT = 50;
const MAX_CHECKPOINT_BYTES_PER_CHAT = 256 * 1024 * 1024;

const logger = createDiagnosticLogger('checkpoint-repository');

/**
 * The message's snapshot of what currently sits at `path`, or undefined when
 * nothing does. The last mutation to touch it wins. A move carried content away
 * from the path or put another file there, so the next mutation on it needs a
 * snapshot of its own. So does one after a mutation above or below the path: the
 * path was a directory then, or its parent was a file, and an undo in the wrong
 * order finds the name taken. And so does one after a revert, when a retried call
 * writes for the message again: a reverted row is never listed, whatever is added
 * to it.
 */
export async function findCheckpointRow(
  db: Kysely<Database>,
  chatId: string,
  messageId: string,
  path: string
): Promise<FileCheckpointSelect | undefined> {
  const separator = separatorOf(path);
  // Every path below this one sorts between these two.
  const belowFrom = path + separator;
  const belowUntil = path + String.fromCharCode(separator.charCodeAt(0) + 1);
  const latest = await db
    .selectFrom('file_checkpoints')
    .selectAll()
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .where('revertedAt', 'is', null)
    .where((eb) =>
      eb.or(
        (['path', 'movedTo'] as const).flatMap((column) => [
          eb(column, 'in', pathWithAbove(path)),
          eb.and([eb(column, '>=', belowFrom), eb(column, '<', belowUntil)]),
        ])
      )
    )
    .orderBy('id', 'desc')
    .executeTakeFirst();
  return latest?.path === path && latest.movedTo === null ? latest : undefined;
}

/** Opens a manifest row, returning the id its after-hash will be recorded against. */
export async function insertCheckpointRow(
  db: Kysely<Database>,
  row: Omit<FileCheckpointInsert, 'id' | 'createdAt' | 'revertedAt'>
): Promise<number> {
  const { id } = await db
    .insertInto('file_checkpoints')
    .values({ createdAt: Date.now(), revertedAt: null, ...row })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

export async function updateCheckpointAfterHash(
  db: Kysely<Database>,
  id: number,
  afterHash: string | null,
  options: { source?: FileCheckpointRowSource } = {}
): Promise<void> {
  await db
    .updateTable('file_checkpoints')
    .set({ afterHash, ...(options.source ? { source: options.source } : {}) })
    .where('id', '=', id)
    .execute();
}

/**
 * Revertable rows only: a NULL `afterHash` marks a tool that threw before it
 * finished, so the row records no completed mutation to undo.
 */
export async function listActiveCheckpointsForChat(
  db: Kysely<Database>,
  chatId: string
): Promise<FileCheckpointSelect[]> {
  return await db
    .selectFrom('file_checkpoints')
    .selectAll()
    .where('chatId', '=', chatId)
    .where('revertedAt', 'is', null)
    .where('afterHash', 'is not', null)
    .orderBy('id', 'asc')
    .execute();
}

/** Ascending id, i.e. the order the mutations happened; revert replays it backwards. */
export async function listActiveCheckpointsForMessage(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<FileCheckpointSelect[]> {
  return await db
    .selectFrom('file_checkpoints')
    .selectAll()
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .where('revertedAt', 'is', null)
    .where('afterHash', 'is not', null)
    .orderBy('id', 'asc')
    .execute();
}

/**
 * Marks the rows a revert undid. A retried call can write while the revert runs:
 * a row it added, or one it moved on to another `afterHash`, was not undone and
 * stays revertable.
 */
export async function markCheckpointsReverted(
  db: Kysely<Database>,
  undoneRows: readonly Pick<FileCheckpointSelect, 'id' | 'afterHash'>[],
  revertedAt: number
): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    for (const { id, afterHash } of undoneRows) {
      await transaction
        .updateTable('file_checkpoints')
        .set({ revertedAt })
        .where('id', '=', id)
        .where('afterHash', 'is', afterHash)
        .execute();
    }
  });
}

async function isBlobKeyReferenced(db: Kysely<Database>, blobKey: string): Promise<boolean> {
  const row = await db
    .selectFrom('file_checkpoints')
    .select('id')
    .where('blobKey', '=', blobKey)
    .executeTakeFirst();
  return row !== undefined;
}

/** Every distinct blob a chat's checkpoints reference, captured before deletion. */
export async function listChatCheckpointBlobKeys(
  db: Kysely<Database>,
  chatId: string
): Promise<string[]> {
  const rows = await db
    .selectFrom('file_checkpoints')
    .select('blobKey')
    .where('chatId', '=', chatId)
    .where('blobKey', 'is not', null)
    .execute();
  return [...new Set(rows.map((row) => row.blobKey).filter((key): key is string => !!key))];
}

/**
 * Drops blobs no surviving row points at. Callers must delete the rows first:
 * a blob is only unreferenced once its last manifest row is gone.
 *
 * @returns the keys whose blob could not be removed
 */
export async function releaseCheckpointBlobs(
  db: Kysely<Database>,
  blobKeys: readonly string[]
): Promise<string[]> {
  const left: string[] = [];
  for (const blobKey of blobKeys) {
    try {
      await deleteCheckpointBlobIfUnreferenced(blobKey, (key) => isBlobKeyReferenced(db, key));
    } catch (error) {
      // One stuck blob must not keep the rest on disk.
      logger.warn('release_failed', {
        blobKey,
        error: error instanceof Error ? error.message : String(error),
      });
      left.push(blobKey);
    }
  }
  return left;
}

/**
 * Drops a chat's oldest checkpointed messages until it is within the message
 * and byte limits. It checks the size of every blob the chat has, so call it
 * once after a batch of rows, not after each one.
 *
 * A message `isBeingWritten` accepts is never dropped, even when it alone passes
 * a limit: its later mutations would open new rows, and a revert would then
 * restore only those files. The first write of a later turn can drop it.
 */
export async function enforceChatRetention(
  db: Kysely<Database>,
  chatId: string,
  isBeingWritten: (messageId: string) => boolean
): Promise<void> {
  // Every message, reverted or not: reverted rows still pin blobs on disk, so
  // leaving them out would make the byte budget unreclaimable.
  const messages = await db
    .selectFrom('file_checkpoints')
    .select('messageId')
    .where('chatId', '=', chatId)
    .groupBy('messageId')
    .orderBy((eb) => eb.fn.min('createdAt'))
    .orderBy((eb) => eb.fn.min('id'))
    .execute();
  const excess = Math.max(0, messages.length - MAX_CHECKPOINT_MESSAGES_PER_CHAT);
  const evictable = messages.filter(({ messageId }) => !isBeingWritten(messageId));

  for (const { messageId } of evictable.slice(0, excess)) {
    await deleteMessageCheckpoints(db, chatId, messageId);
  }
  for (const { messageId } of evictable.slice(excess)) {
    if ((await sumChatBlobBytes(db, chatId)) <= MAX_CHECKPOINT_BYTES_PER_CHAT) break;
    await deleteMessageCheckpoints(db, chatId, messageId);
  }
}

async function sumChatBlobBytes(db: Kysely<Database>, chatId: string): Promise<number> {
  const keys = await listChatCheckpointBlobKeys(db, chatId);
  let totalBytes = 0;
  for (const blobKey of keys) totalBytes += checkpointBlobSize(blobKey);
  return totalBytes;
}

async function deleteMessageCheckpoints(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<void> {
  // Every row for the message, not just the revertable ones: the delete below is
  // unfiltered, so any blob left out here would be orphaned on disk forever.
  const rows = await db
    .selectFrom('file_checkpoints')
    .select('blobKey')
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .where('blobKey', 'is not', null)
    .execute();
  const blobKeys = [...new Set(rows.map((r) => r.blobKey).filter((k): k is string => !!k))];
  await db
    .deleteFrom('file_checkpoints')
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .execute();
  // The uncheckpointed sources exist to qualify this manifest. Once it is gone
  // there is no revert left for them to qualify, so they go with it.
  await deleteMessageUncheckpointedSources(db, chatId, messageId);
  await releaseCheckpointBlobs(db, blobKeys);
}
