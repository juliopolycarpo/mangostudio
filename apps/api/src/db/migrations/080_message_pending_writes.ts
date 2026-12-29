import type { Migration } from 'kysely/migration';

/**
 * File writes the hub sent to a runtime and has no outcome for yet.
 *
 * The runtime changes files first and the hub stores their old contents after,
 * so a hub that dies or loses the runtime in between has no checkpoint of a
 * change that may be on disk. A row is inserted before the request and removed
 * once the outcome is known and recorded. A row that stays makes the revert
 * preview and result say that the undo is not complete.
 *
 * One row per call, not one per message like `message_uncheckpointed_sources`:
 * parallel calls of a turn settle one by one.
 */
export const messagePendingWrites: Migration = {
  async up(db): Promise<void> {
    await db.schema
      .createTable('message_pending_writes')
      .ifNotExists()
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('chatId', 'text', (col) =>
        col.notNull().references('chats.id').onDelete('cascade')
      )
      .addColumn('messageId', 'text', (col) =>
        col.notNull().references('messages.id').onDelete('cascade')
      )
      /** `file` | `shell`, read as an `UncheckpointedWriteSource`. */
      .addColumn('source', 'text', (col) => col.notNull())
      /** JSON array of the paths the call could write; empty when unknown. */
      .addColumn('paths', 'text', (col) => col.notNull())
      .addColumn('createdAt', 'integer', (col) => col.notNull())
      .execute();
    await db.schema
      .createIndex('idx_message_pending_writes_chat_message')
      .ifNotExists()
      .on('message_pending_writes')
      .columns(['chatId', 'messageId'])
      .execute();
    // The cascade from `messages` looks rows up by `messageId` alone.
    await db.schema
      .createIndex('idx_message_pending_writes_message')
      .ifNotExists()
      .on('message_pending_writes')
      .column('messageId')
      .execute();
  },

  async down(db): Promise<void> {
    await db.schema.dropTable('message_pending_writes').ifExists().execute();
  },
};
