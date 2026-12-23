/**
 * Migration 067 adds `messages.expandedText`. Rows written before it must read
 * back as NULL, which history treats as "replay `text` as typed".
 */
import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const TARGET = '067_message_expanded_text';
const PREVIOUS = '066_chat_search_text';

const replay = useMigrationDatabase();
const { migrateTo } = replay;

async function messageColumns(): Promise<Array<{ name: string; notnull: number }>> {
  const result = await sql<{ name: string; notnull: number }>`PRAGMA table_info(messages)`.execute(
    replay.db
  );
  return result.rows;
}

describe('067_message_expanded_text', () => {
  it('adds a nullable expandedText column', async () => {
    await migrateTo(PREVIOUS);
    expect((await messageColumns()).map((column) => column.name)).not.toContain('expandedText');

    await migrateTo(TARGET);

    const column = (await messageColumns()).find(({ name }) => name === 'expandedText');
    expect(column, '(messages.expandedText): expected a column after the migration').toBeDefined();
    expect(column?.notnull).toBe(0);
  });

  it('leaves a pre-existing message with a NULL expansion', async () => {
    await migrateTo(PREVIOUS);
    await sql`INSERT INTO messages (id, chatId, role, text, timestamp, isGenerating, interactionMode)
      VALUES ('m1', 'c1', 'user', '/review a.ts', 1, 0, 'chat')`.execute(replay.db);

    await migrateTo(TARGET);

    const row = await sql<{
      expandedText: string | null;
    }>`SELECT expandedText FROM messages WHERE id = 'm1'`.execute(replay.db);
    expect(row.rows[0]?.expandedText).toBeNull();
  });
});
