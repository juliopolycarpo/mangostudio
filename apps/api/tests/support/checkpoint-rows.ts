import { getDb } from '../../src/db/database';

/** The file checkpoints of one chat, oldest first. */
export async function readCheckpointRows(chatId: string) {
  return await getDb()
    .selectFrom('file_checkpoints')
    .selectAll()
    .where('chatId', '=', chatId)
    .orderBy('id', 'asc')
    .execute();
}

/** The sources recorded as changed by a message without a checkpoint. */
export async function readUncheckpointedSources(
  chatId: string,
  messageId: string
): Promise<string[]> {
  const rows = await getDb()
    .selectFrom('message_uncheckpointed_sources')
    .select('source')
    .where('chatId', '=', chatId)
    .where('messageId', '=', messageId)
    .execute();
  return rows.map((row) => row.source);
}
