import {
  UNCHECKPOINTED_WRITE_SOURCES,
  type UncheckpointedWriteSource,
} from '@mangostudio/shared/file-checkpoints';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { generateId } from '../../../utils/id';

/**
 * Marks a message as having run a class of tool whose writes no checkpoint
 * describes. Repeating a source is the normal case — a turn runs many shell
 * commands — so the insert is a no-op on conflict rather than a read followed
 * by a write, which the concurrent tool calls of one turn would race.
 */
export async function recordUncheckpointedSource(
  db: Kysely<Database>,
  input: { chatId: string; messageId: string; source: UncheckpointedWriteSource }
): Promise<void> {
  await db
    .insertInto('message_uncheckpointed_sources')
    .values({ ...input, createdAt: Date.now() })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

/**
 * Puts a runtime write on record before the request leaves, so a hub that dies
 * during it still knows that files may have changed. Returns the id to settle.
 *
 * @example
 * const id = await openPendingWrite(db, { chatId, messageId, source: 'file', paths });
 */
export async function openPendingWrite(
  db: Kysely<Database>,
  input: { chatId: string; messageId: string; source: 'file' | 'shell'; paths: readonly string[] }
): Promise<string> {
  const id = generateId();
  await db
    .insertInto('message_pending_writes')
    .values({ ...input, id, paths: JSON.stringify(input.paths), createdAt: Date.now() })
    .execute();
  return id;
}

/** Takes a write off the record once its outcome is known and stored. */
export async function settlePendingWrite(db: Kysely<Database>, id: string): Promise<void> {
  await db.deleteFrom('message_pending_writes').where('id', '=', id).execute();
}

/**
 * The paths that the unsettled file writes of the given messages could have
 * changed. A message without one has no entry.
 */
export async function listUnrecordedPathsByMessage(
  db: Kysely<Database>,
  chatId: string,
  messageIds: readonly string[]
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('message_pending_writes')
    .select(['messageId', 'paths'])
    .where('chatId', '=', chatId)
    .where('messageId', 'in', messageIds)
    .where('source', '=', 'file')
    .execute();

  const byMessage = new Map<string, Set<string>>();
  for (const row of rows) {
    const known = byMessage.get(row.messageId) ?? new Set<string>();
    // Only `openPendingWrite` writes the column.
    for (const path of JSON.parse(row.paths) as string[]) known.add(path);
    byMessage.set(row.messageId, known);
  }
  return new Map([...byMessage].map(([messageId, paths]) => [messageId, [...paths].sort()]));
}

/**
 * Messages whose only trace is an unsettled file write: no checkpoint row, not
 * even a reverted one. Their file tools changed something or nothing, and the
 * preview is where the user learns that no copy was kept.
 */
export async function listUnrecordedOnlyMessages(
  db: Kysely<Database>,
  chatId: string
): Promise<ReadonlyArray<{ readonly messageId: string; readonly createdAt: number }>> {
  return await db
    .selectFrom('message_pending_writes')
    .select((eb) => ['messageId', eb.fn.min('createdAt').as('createdAt')])
    .where('chatId', '=', chatId)
    .where('source', '=', 'file')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('file_checkpoints')
            .select('file_checkpoints.id')
            .where('file_checkpoints.chatId', '=', chatId)
            .whereRef('file_checkpoints.messageId', '=', 'message_pending_writes.messageId')
        )
      )
    )
    .groupBy('messageId')
    .execute();
}

export async function listUncheckpointedSourcesForMessage(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<ReadonlyArray<UncheckpointedWriteSource>> {
  const byMessage = await listUncheckpointedSourcesByMessage(db, chatId, [messageId]);
  return byMessage.get(messageId) ?? [];
}

/**
 * The uncheckpointed sources of the given messages, keyed by message.
 *
 * Scoped to the ids the caller will actually read rather than the whole chat:
 * rows survive for turns that never produced a manifest, and the manifest list
 * itself is capped, so a long-lived chat accumulates sources that no response
 * can ever mention.
 */
export async function listUncheckpointedSourcesByMessage(
  db: Kysely<Database>,
  chatId: string,
  messageIds: readonly string[]
): Promise<ReadonlyMap<string, ReadonlyArray<UncheckpointedWriteSource>>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('message_uncheckpointed_sources')
    .select(['messageId', 'source'])
    .where('chatId', '=', chatId)
    .where('messageId', 'in', messageIds)
    .union(
      db
        .selectFrom('message_pending_writes')
        .select(['messageId', 'source'])
        .where('chatId', '=', chatId)
        .where('messageId', 'in', messageIds)
    )
    .execute();

  const byMessage = new Map<string, Set<string>>();
  for (const row of rows) {
    const existing = byMessage.get(row.messageId);
    if (existing) existing.add(row.source);
    else byMessage.set(row.messageId, new Set([row.source]));
  }
  return new Map(
    [...byMessage].map(([messageId, sources]) => [messageId, orderSources(sources)] as const)
  );
}

export async function deleteMessageUncheckpointedSources(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<void> {
  await db
    .deleteFrom('message_uncheckpointed_sources')
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .execute();
  await db
    .deleteFrom('message_pending_writes')
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .execute();
}

/**
 * Stable declared order, and the boundary where a stored value that is no
 * longer a source this build knows about is dropped. The column is free text in
 * SQLite, so this is the only place the union is actually enforced.
 */
function orderSources(sources: Iterable<string>): ReadonlyArray<UncheckpointedWriteSource> {
  const present = sources instanceof Set ? sources : new Set(sources);
  return UNCHECKPOINTED_WRITE_SOURCES.filter((source) => present.has(source));
}
