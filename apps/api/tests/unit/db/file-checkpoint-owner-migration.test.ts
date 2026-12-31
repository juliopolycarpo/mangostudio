/**
 * Migration 076 adds `file_checkpoints.beforeOwner`. A row written before it has
 * no recorded owner, and an undo must read that as "unknown".
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { seedLegacyCheckpointRow } from '../../support/legacy-checkpoint-row';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '075_stored_file_lookup_indexes';
const TARGET = '076_file_checkpoint_owner';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

describe('076_file_checkpoint_owner', () => {
  it('leaves the owner of an earlier row unknown', async () => {
    await seedLegacyCheckpointRow(replay.db);

    await migrateTo(TARGET);

    const rows = await sql<{
      beforeOwner: string | null;
    }>`SELECT beforeOwner FROM file_checkpoints`.execute(replay.db);
    expect(rows.rows).toEqual([{ beforeOwner: null }]);
  });

  it('drops the column on the way down and keeps the rows', async () => {
    await seedLegacyCheckpointRow(replay.db);
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    const columns = await sql<{ name: string }>`PRAGMA table_info(file_checkpoints)`.execute(
      replay.db
    );
    expect(columns.rows.map((column) => column.name)).not.toContain('beforeOwner');
    const rows = await sql<{ path: string }>`SELECT path FROM file_checkpoints`.execute(replay.db);
    expect(rows.rows).toEqual([{ path: '/work/a.txt' }]);
  });
});
