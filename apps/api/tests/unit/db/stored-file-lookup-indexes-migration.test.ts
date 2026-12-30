/**
 * Migration 075 indexes the columns that the stored-file routes look an owner up by. The
 * plans are those of the statements the two repository functions really send, so a change
 * to either query that loses its index fails here.
 */

import { describe, expect, it } from 'bun:test';

import type { Kysely } from 'kysely';

import type { Database } from '../../../src/db/types';
import { findAttachmentFileOwner } from '../../../src/modules/attachments/infrastructure/attachment-repository';
import { belongsToAnotherAccount } from '../../../src/modules/generated-images/infrastructure/generated-image-repository';
import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '074_account_deletions';
const TARGET = '075_stored_file_lookup_indexes';

const replay = useMigrationDatabase({ from: BEFORE });

interface Lookup {
  readonly table: string;
  readonly column: string;
  readonly run: (db: Kysely<Database>) => Promise<unknown>;
}

const LOOKUPS: readonly Lookup[] = [
  {
    table: 'chat_attachments',
    column: 'relativePath',
    run: (db) => findAttachmentFileOwner(db, 'chat-1/1/photo.png'),
  },
  {
    table: 'generated_images',
    column: 'imageUrl',
    run: (db) => belongsToAnotherAccount('/images/a.png', 'user-1', db),
  },
];

/** How SQLite answers the one statement that `lookup` sends. */
async function planOf(lookup: Lookup): Promise<string[]> {
  const before = replay.executed.length;
  await lookup.run(replay.db as Kysely<Database>);
  const [query, ...others] = replay.executed.slice(before);
  if (query === undefined || others.length > 0) {
    throw new Error(
      `expected one statement on ${lookup.table} | received: ${JSON.stringify([query, ...others].map((sent) => sent?.sql))}`
    );
  }
  return replay.planOf(query);
}

describe(TARGET, () => {
  it.each([...LOOKUPS])('scans $table for each file before the migration', async (lookup) => {
    const plan = await planOf(lookup);

    expect(plan.some((line) => line.startsWith(`SCAN ${lookup.table}`))).toBe(true);
  });

  it.each([...LOOKUPS])('seeks $table by $column after it', async (lookup) => {
    await replay.migrateTo(TARGET);

    const plan = await planOf(lookup);

    if (plan.some((line) => line.startsWith('SCAN'))) {
      throw new Error(
        `expected a SEARCH on ${lookup.table}(${lookup.column}) | received: ${JSON.stringify(plan)}`
      );
    }
    expect(plan[0]).toContain(`SEARCH ${lookup.table} USING`);
    expect(plan[0]).toContain(`(${lookup.column}=?)`);
  });

  it('drops both indexes on the way down', async () => {
    await replay.migrateTo(TARGET);

    await replay.migrateTo(BEFORE);

    const names = replay.sqlite
      .query(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_chat_attachments_relative_path', 'idx_generated_images_image_url')`
      )
      .all();
    expect(names).toEqual([]);
  });
});
