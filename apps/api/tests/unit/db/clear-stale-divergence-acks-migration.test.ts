/**
 * Migration 052 clears `library_divergence_acks` because the manifest-injectivity fix (#704)
 * bumped `DIRECTORY_HASH_DOMAIN`: every stored directory content hash changes, so an ack row's
 * `contentHashesJson` can never match a freshly computed hash again. Replayed against a real
 * (in-memory) SQLite engine so a future migration cannot quietly narrow the delete and leave
 * stale rows behind.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { useMigrationDatabase } from '../../support/migration-database';

const TARGET = '052_clear_stale_divergence_acks';

const replay = useMigrationDatabase();
const { migrateTo } = replay;

describe('052_clear_stale_divergence_acks', () => {
  it('deletes every stored acknowledgement, stale under the new manifest format', async () => {
    await migrateTo('033_profile_scoped_app_settings');
    await sql`
      INSERT INTO library_divergence_acks
        (id, userId, profileId, resourceKey, divergenceKey, contentHashesJson, acknowledgedAt)
      VALUES
        ('ack-1', 'user-1', 'default', 'skill:gh', 'digest-1', '["hash-a","hash-b"]', 1000),
        ('ack-2', 'user-1', 'default', 'instruction:global', 'digest-2', '["hash-c"]', 2000)
    `.execute(replay.db);

    const before = await sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM library_divergence_acks`.execute(replay.db);
    expect(before.rows[0]?.count).toBe(2);

    await migrateTo(TARGET);

    const after = await sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM library_divergence_acks`.execute(replay.db);
    expect(after.rows[0]?.count).toBe(0);
  });
});
