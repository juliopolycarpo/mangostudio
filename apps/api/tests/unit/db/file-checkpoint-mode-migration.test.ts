/**
 * Migration 073 adds `file_checkpoints.beforeMode`. A row written before it has
 * no recorded permissions, and an undo must read that as "unknown", never as
 * mode 0.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '072_carry_app_turn_settings_to_providers';
const TARGET = '073_file_checkpoint_mode';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

async function seedCheckpointRow(): Promise<void> {
  await sql`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES ('user-1', 'user-1', 'user-1@example.test', 0, 0, 0)
  `.execute(replay.db);
  await sql`
    INSERT INTO chats (id, title, createdAt, updatedAt, userId)
    VALUES ('chat-1', 'Chat', 0, 0, 'user-1')
  `.execute(replay.db);
  await sql`
    INSERT INTO messages (id, chatId, role, text, timestamp, isGenerating, interactionMode)
    VALUES ('message-1', 'chat-1', 'ai', '', 0, 0, 'chat')
  `.execute(replay.db);
  await sql`
    INSERT INTO file_checkpoints (chatId, messageId, path, op, afterHash, createdAt)
    VALUES ('chat-1', 'message-1', '/work/a.txt', 'edit', 'hash', 0)
  `.execute(replay.db);
}

describe('073_file_checkpoint_mode', () => {
  it('leaves the mode of an earlier row unknown', async () => {
    await seedCheckpointRow();

    await migrateTo(TARGET);

    const rows = await sql<{
      beforeMode: number | null;
    }>`SELECT beforeMode FROM file_checkpoints`.execute(replay.db);
    expect(rows.rows).toEqual([{ beforeMode: null }]);
  });

  it('drops the column on the way down and keeps the rows', async () => {
    await seedCheckpointRow();
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    const columns = await sql<{ name: string }>`PRAGMA table_info(file_checkpoints)`.execute(
      replay.db
    );
    expect(columns.rows.map((column) => column.name)).not.toContain('beforeMode');
    const rows = await sql<{ path: string }>`SELECT path FROM file_checkpoints`.execute(replay.db);
    expect(rows.rows).toEqual([{ path: '/work/a.txt' }]);
  });
});
