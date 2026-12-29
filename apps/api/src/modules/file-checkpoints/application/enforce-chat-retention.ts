import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { finishPendingRemovals, recordRemoval } from '../../removals/application/pending-removals';
import { checkpointBlobSize } from '../infrastructure/checkpoint-blob-store';
import { listChatCheckpointBlobKeys } from '../infrastructure/checkpoint-repository';
import { deleteMessageUncheckpointedSources } from '../infrastructure/uncheckpointed-source-repository';

const MAX_CHECKPOINT_MESSAGES_PER_CHAT = 50;
const MAX_CHECKPOINT_BYTES_PER_CHAT = 256 * 1024 * 1024;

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
    // Row order, not `createdAt`: a clock set back would evict the newest turns first.
    .orderBy((eb) => eb.fn.min('id'))
    .execute();
  const excess = Math.max(0, messages.length - MAX_CHECKPOINT_MESSAGES_PER_CHAT);
  const evictable = messages.filter(({ messageId }) => !isBeingWritten(messageId));

  let evicted = 0;
  for (const { messageId } of evictable) {
    const isWithinLimits =
      evicted >= excess && (await sumChatBlobBytes(db, chatId)) <= MAX_CHECKPOINT_BYTES_PER_CHAT;
    if (isWithinLimits) break;
    await deleteMessageCheckpoints(db, chatId, messageId);
    evicted += 1;
  }
  if (evicted > 0) await finishPendingRemovals(db);
}

async function sumChatBlobBytes(db: Kysely<Database>, chatId: string): Promise<number> {
  const keys = await listChatCheckpointBlobKeys(db, chatId);
  return keys.reduce((total, blobKey) => total + checkpointBlobSize(blobKey), 0);
}

/** Deletes the rows and records their blobs, so a hub that stops here still removes them. */
async function deleteMessageCheckpoints(
  db: Kysely<Database>,
  chatId: string,
  messageId: string
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // Every row for the message, not just the revertable ones: a blob left out here
    // would stay on disk forever.
    const rows = await trx
      .deleteFrom('file_checkpoints')
      .where('chatId', '=', chatId)
      .where('messageId', '=', messageId)
      .returning('blobKey')
      .execute();
    // The uncheckpointed sources exist to qualify this manifest. Once it is gone
    // there is no revert left for them to qualify, so they go with it.
    await deleteMessageUncheckpointedSources(trx, chatId, messageId);
    const checkpointBlobs = [...new Set(rows.flatMap(({ blobKey }) => blobKey ?? []))];
    await recordRemoval(trx, { checkpointBlobs });
  });
}
