/**
 * Migration 080 adds `message_pending_writes`. A row must leave with its message,
 * and going down must take only this table.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '078_mcp_server_secret_slot';
const TARGET = '080_message_pending_writes';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

async function tables(): Promise<string[]> {
  const rows = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `.execute(replay.db);
  return rows.rows.map(({ name }) => name);
}

async function seedPendingWrite(): Promise<void> {
  await sql`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES ('user-1', 'user-1', 'user-1@example.test', 0, 0, 0)
  `.execute(replay.db);
  await sql`
    INSERT INTO chats (id, userId, title, createdAt, updatedAt)
    VALUES ('chat-1', 'user-1', 'Chat', 0, 0)
  `.execute(replay.db);
  await sql`
    INSERT INTO messages (id, chatId, role, text, timestamp)
    VALUES ('message-1', 'chat-1', 'ai', '', 0)
  `.execute(replay.db);
  await sql`
    INSERT INTO message_pending_writes (id, chatId, messageId, source, paths, createdAt)
    VALUES ('write-1', 'chat-1', 'message-1', 'file', '["/a"]', 0)
  `.execute(replay.db);
}

describe('080_message_pending_writes', () => {
  it('drops a write with the message it belongs to', async () => {
    await migrateTo(TARGET);
    await seedPendingWrite();

    await sql`DELETE FROM messages WHERE id = 'message-1'`.execute(replay.db);

    const rows = await sql`SELECT id FROM message_pending_writes`.execute(replay.db);
    expect(rows.rows).toEqual([]);
  });

  it('removes only its table on the way down', async () => {
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    expect(await tables()).not.toContain('message_pending_writes');
    expect(await tables()).toContain('message_uncheckpointed_sources');
  });
});
