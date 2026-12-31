import { type Kysely, sql } from 'kysely';

/** Seeds a user, chat, message and one checkpoint using only columns that predate every checkpoint migration. */
export async function seedLegacyCheckpointRow<Schema>(db: Kysely<Schema>): Promise<void> {
  await sql`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES ('user-1', 'user-1', 'user-1@example.test', 0, 0, 0)
  `.execute(db);
  await sql`
    INSERT INTO chats (id, title, createdAt, updatedAt, userId)
    VALUES ('chat-1', 'Chat', 0, 0, 'user-1')
  `.execute(db);
  await sql`
    INSERT INTO messages (id, chatId, role, text, timestamp, isGenerating, interactionMode)
    VALUES ('message-1', 'chat-1', 'ai', '', 0, 0, 'chat')
  `.execute(db);
  await sql`
    INSERT INTO file_checkpoints (chatId, messageId, path, op, afterHash, createdAt)
    VALUES ('chat-1', 'message-1', '/work/a.txt', 'edit', 'hash', 0)
  `.execute(db);
}
