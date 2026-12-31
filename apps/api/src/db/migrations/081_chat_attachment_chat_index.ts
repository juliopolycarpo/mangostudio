import type { Migration } from 'kysely/migration';

/**
 * Indexes `chat_attachments.chatId`. Deleting a chat lists its attachments by that column alone,
 * and so does the cascade from `chats`: each scanned the attachments of every account, inside a
 * transaction on the hub's only connection.
 *
 * It takes the place of `(userId, chatId)`, which `idx_chat_attachments_unlinked` covers with its
 * first two columns, so a stored attachment still updates as many indexes as before.
 */
export const chatAttachmentChatIndex: Migration = {
  async up(db): Promise<void> {
    await db.schema
      .createIndex('idx_chat_attachments_chat')
      .ifNotExists()
      .on('chat_attachments')
      .column('chatId')
      .execute();
    await db.schema.dropIndex('idx_chat_attachments_user_chat').ifExists().execute();
  },

  async down(db): Promise<void> {
    await db.schema
      .createIndex('idx_chat_attachments_user_chat')
      .ifNotExists()
      .on('chat_attachments')
      .columns(['userId', 'chatId'])
      .execute();
    await db.schema.dropIndex('idx_chat_attachments_chat').ifExists().execute();
  },
};
