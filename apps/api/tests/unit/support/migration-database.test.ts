import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const PREVIOUS = '064_chats_user_updated_index';
const TARGET = '065_message_checkpoint_deltas';

async function hasDeltaTable(replay: ReturnType<typeof useMigrationDatabase>): Promise<boolean> {
  const { rows } =
    await sql`SELECT 1 FROM sqlite_master WHERE name = 'message_checkpoint_deltas'`.execute(
      replay.db
    );
  return rows.length === 1;
}

const orphanMessage = sql`INSERT INTO messages (id, chatId, role, text, timestamp, isGenerating, interactionMode)
  VALUES ('m', 'no-such-chat', 'ai', '', 0, 0, 'agent')`;

describe('useMigrationDatabase from a migration', () => {
  const replay = useMigrationDatabase({ from: PREVIOUS, foreignKeys: true });

  it('starts at that migration and replays the next one up and down', async () => {
    expect(await hasDeltaTable(replay)).toBe(false);

    await replay.migrateTo(TARGET);
    expect(await hasDeltaTable(replay)).toBe(true);

    await replay.migrateTo(PREVIOUS);
    expect(await hasDeltaTable(replay)).toBe(false);
  });

  it('enforces foreign keys', async () => {
    await expect(orphanMessage.execute(replay.db)).rejects.toThrow('FOREIGN KEY constraint failed');
  });

  it('reads an index and plans a query it recorded', async () => {
    replay.executed.length = 0;
    await replay.db.selectFrom('chats').select('id').where('userId', '=', 'u').execute();

    expect(replay.executed).toHaveLength(1);
    const plan = replay.executed.flatMap(replay.planOf);
    expect(plan.join('\n')).toContain('idx_chats_user_id_updated_at');
    expect(await replay.indexSql('idx_chats_user_id_updated_at')).toContain('CREATE INDEX');
    expect(await replay.indexSql('no_such_index')).toBeNull();
  });

  it('throws the error of a migration it cannot find', async () => {
    await expect(replay.migrateTo('999_missing')).rejects.toThrow('999_missing');
  });
});

describe('useMigrationDatabase without options', () => {
  const replay = useMigrationDatabase();

  it('starts empty and lets a row reference a missing parent', async () => {
    const { rows } = await sql`SELECT name FROM sqlite_master`.execute(replay.db);
    expect(rows).toEqual([]);

    await replay.migrateTo(PREVIOUS);
    await orphanMessage.execute(replay.db);
  });
});

describe('useMigrationDatabase outside a test', () => {
  const replay = useMigrationDatabase();
  let failure: unknown;
  try {
    void replay.db;
  } catch (error) {
    failure = error;
  }

  it('says that no database is open', () => {
    expect(String(failure)).toContain('expected use inside a test or its hooks');
  });
});
