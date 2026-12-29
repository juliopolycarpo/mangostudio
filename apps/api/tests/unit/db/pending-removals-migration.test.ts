/**
 * Migration 079 moves what an account deletion still had to remove into
 * `pending_removals`, which chat deletions write to as well.
 */

import { describe, expect, it } from 'bun:test';

import { useMigrationDatabase } from '../../support/migration-database';

const BEFORE = '078_mcp_server_secret_slot';
const TARGET = '079_pending_removals';

const LEFTOVERS = '{"attachments":["Notes_1/2/notes.txt"]}';

describe('079_pending_removals', () => {
  const replay = useMigrationDatabase({ from: BEFORE });

  const deletions = () => replay.db.selectFrom('account_deletions').selectAll().orderBy('id');

  async function seed(): Promise<void> {
    await replay.db
      .insertInto('account_deletions')
      .values([
        { id: 'finished', deletedAt: 1, leftoversJson: null },
        { id: 'unfinished', deletedAt: 2, leftoversJson: LEFTOVERS },
      ])
      .execute();
  }

  it('moves unfinished leftovers and keeps one row per deleted account', async () => {
    await seed();

    await replay.migrateTo(TARGET);

    expect(await deletions().execute()).toEqual([
      { id: 'finished', deletedAt: 1 },
      { id: 'unfinished', deletedAt: 2 },
    ]);
    expect(await replay.db.selectFrom('pending_removals').selectAll().execute()).toEqual([
      { id: 'unfinished', createdAt: 2, leftoversJson: LEFTOVERS },
    ]);
  });

  it('hands the leftovers of an account deletion back on the way down', async () => {
    await seed();
    await replay.migrateTo(TARGET);

    await replay.migrateTo(BEFORE);

    expect(await deletions().execute()).toEqual([
      { id: 'finished', deletedAt: 1, leftoversJson: null },
      { id: 'unfinished', deletedAt: 2, leftoversJson: LEFTOVERS },
    ]);
  });
});
