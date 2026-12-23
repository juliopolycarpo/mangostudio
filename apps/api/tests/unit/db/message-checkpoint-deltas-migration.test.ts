/**
 * Migration 065 adds the table that holds a streaming turn's checkpoint deltas,
 * and the trigger that removes them when the turn stops generating.
 */
import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';

import { allMigrations } from '../../../src/db/migrations';
import { useMigrationDatabase } from '../../support/migration-database';

const TARGET = '065_message_checkpoint_deltas';
const PREVIOUS = '064_chats_user_updated_index';
const TABLE = 'message_checkpoint_deltas';
const TRIGGER = 'trg_message_checkpoint_deltas_cleanup';

const replay = useMigrationDatabase();
const { migrateTo } = replay;

async function schemaObject(type: 'table' | 'trigger', name: string): Promise<string | null> {
  const result = await sql<{
    sql: string;
  }>`SELECT sql FROM sqlite_master WHERE type = ${type} AND name = ${name}`.execute(replay.db);
  return result.rows[0]?.sql ?? null;
}

describe('065_message_checkpoint_deltas', () => {
  it('creates a WITHOUT ROWID table keyed by message and sequence, and the cleanup trigger', async () => {
    await migrateTo(PREVIOUS);
    expect(await schemaObject('table', TABLE)).toBeNull();

    await migrateTo(TARGET);

    const table = await schemaObject('table', TABLE);
    expect(table).toContain('primary key ("messageId", "seq")');
    expect(table).toMatch(/without rowid$/i);
    expect(await schemaObject('trigger', TRIGGER)).toContain('AFTER UPDATE OF isGenerating');
  });

  it('has the cleanup trigger on a fully migrated database', async () => {
    const migrator = new Migrator({
      db: replay.db,
      provider: { getMigrations: () => Promise.resolve(allMigrations) },
    });
    const { error } = await migrator.migrateToLatest();
    if (error) throw new Error('expected every migration to apply', { cause: error });

    // A later migration that rebuilds `messages` drops the trigger with the old table.
    expect(await schemaObject('trigger', TRIGGER)).toContain('AFTER UPDATE OF isGenerating');
    expect(await schemaObject('table', TABLE)).not.toBeNull();
  });

  it('removes the table and the trigger on the way down', async () => {
    await migrateTo(TARGET);

    await migrateTo(PREVIOUS);

    expect({
      table: await schemaObject('table', TABLE),
      trigger: await schemaObject('trigger', TRIGGER),
    }).toEqual({ table: null, trigger: null });
  });
});
