/**
 * Migration 068 adds `file_checkpoints.source`. Rows written before it exist
 * only because a builtin mutator snapshotted a path, so they must read back as
 * `builtin`; reading them as anything else would make the revert dialog warn
 * about concurrent writers on turns that never had a shell capture.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { seedLegacyCheckpointRow } from '../../support/legacy-checkpoint-row';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '067_message_expanded_text';
const TARGET = '068_file_checkpoint_source';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { migrateTo } = replay;

describe('068_file_checkpoint_source', () => {
  it('reads rows that predate the column back as builtin', async () => {
    await seedLegacyCheckpointRow(replay.db);

    await migrateTo(TARGET);

    const rows = await sql<{ source: string }>`SELECT source FROM file_checkpoints`.execute(
      replay.db
    );
    expect(rows.rows).toEqual([{ source: 'builtin' }]);
  });

  it('drops the column on the way down and keeps the rows', async () => {
    await seedLegacyCheckpointRow(replay.db);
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
