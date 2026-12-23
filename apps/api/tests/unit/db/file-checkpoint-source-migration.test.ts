/**
 * Migration 068 adds `file_checkpoints.source`. Rows written before it exist
 * only because a builtin mutator snapshotted a path, so they must read back as
 * `builtin`; reading them as anything else would make the revert dialog warn
 * about concurrent writers on turns that never had a shell capture.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '067_message_expanded_text';
const TARGET = '068_file_checkpoint_source';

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

describe('068_file_checkpoint_source', () => {
  it('reads rows that predate the column back as builtin', async () => {
    await seedCheckpointRow();

    await migrateTo(TARGET);

    const rows = await sql<{ source: string }>`SELECT source FROM file_checkpoints`.execute(
      replay.db
    );
    expect(rows.rows).toEqual([{ source: 'builtin' }]);
  });

  it('drops the column on the way down and keeps the rows', async () => {
    await seedCheckpointRow();
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    const columns = await sql<{ name: string }>`PRAGMA table_info(file_checkpoints)`.execute(
      replay.db
    );
    expect(columns.rows.map((column) => column.name)).not.toContain('source');
    const rows = await sql<{ path: string }>`SELECT path FROM file_checkpoints`.execute(replay.db);
    expect(rows.rows).toEqual([{ path: '/work/a.txt' }]);
  });
});
