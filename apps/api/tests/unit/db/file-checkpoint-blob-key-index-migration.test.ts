/**
 * Migration 070 indexes `file_checkpoints.blobKey`. `releaseCheckpointBlobs`
 * asks, once per blob key, whether any row still points at it; the plan is read
 * from the SQL that call actually sends, so a reshaped query that stops using
 * the index fails here.
 */

import { describe, expect, it } from 'bun:test';

import { type CompiledQuery, type Kysely, sql } from 'kysely';

import type { Database } from '../../../src/db/types';
import { releaseCheckpointBlobs } from '../../../src/modules/file-checkpoints/infrastructure/checkpoint-repository';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '069_message_cascade_lookup_indexes';
const TARGET = '070_file_checkpoint_blob_key_index';
const INDEX = 'idx_file_checkpoints_blob_key';

const replay = useMigrationDatabase({ from: BEFORE, foreignKeys: true });
const { executed, migrateTo, planOf } = replay;

/** The blob reference check `releaseCheckpointBlobs` sends for an unknown key, planned as sent. */
async function blobReferencePlan(): Promise<string[]> {
  executed.length = 0;
  await releaseCheckpointBlobs(replay.db as Kysely<Database>, ['not-a-stored-blob']);
  const checks = executed.filter((query) => /from "file_checkpoints"/.test(query.sql));
  if (checks.length !== 1) {
    throw new Error(
      `expected blob reference checks: 1 | received: ${checks.length} (${JSON.stringify(
        executed.map((query) => query.sql)
      )})`
    );
  }
  return planOf(checks[0] as CompiledQuery);
}

describe('070_file_checkpoint_blob_key_index', () => {
  it('scans file_checkpoints for the blob reference check before the migration', async () => {
    const plan = await blobReferencePlan();

    expect(plan).toEqual(['SCAN file_checkpoints']);
  });

  it('seeks the blob reference check through the blobKey index after the migration', async () => {
    await migrateTo(TARGET);

    const plan = await blobReferencePlan();

    if (plan.some((line) => line.startsWith('SCAN'))) {
      throw new Error(`expected a SEARCH on ${INDEX} | received: ${JSON.stringify(plan)}`);
    }
    expect(plan[0]).toContain(`SEARCH file_checkpoints USING COVERING INDEX ${INDEX} (blobKey=?)`);
  });

  it('drops the index on the way down', async () => {
    await migrateTo(TARGET);

    await migrateTo(BEFORE);

    const found = await sql<{
      name: string;
    }>`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${INDEX}`.execute(replay.db);
    expect(found.rows).toEqual([]);
  });
});
