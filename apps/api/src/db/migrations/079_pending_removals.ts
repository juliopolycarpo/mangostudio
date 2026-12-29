import { type Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';

/**
 * What any deletion still has to remove outside the database moves to a table of its
 * own, so that a chat deletion records it as an account deletion does.
 * `account_deletions` keeps one row per deleted account and nothing else.
 *
 * An unfinished account deletion keeps its id and is finished from the new table.
 * Going back drops the names that chat deletions recorded: `account_deletions` has
 * no place for them.
 */
export const pendingRemovals: Migration = {
  async up(db: Kysely<unknown>): Promise<void> {
    await db.schema
      .createTable('pending_removals')
      .addColumn('id', 'text', (column) => column.primaryKey())
      .addColumn('createdAt', 'integer', (column) => column.notNull())
      .addColumn('leftoversJson', 'text', (column) => column.notNull())
      .execute();
    await sql`INSERT INTO pending_removals (id, createdAt, leftoversJson)
      SELECT id, deletedAt, leftoversJson FROM account_deletions
      WHERE leftoversJson IS NOT NULL`.execute(db);
    await db.schema.alterTable('account_deletions').dropColumn('leftoversJson').execute();
  },

  async down(db: Kysely<unknown>): Promise<void> {
    await db.schema.alterTable('account_deletions').addColumn('leftoversJson', 'text').execute();
    await sql`UPDATE account_deletions SET leftoversJson =
      (SELECT leftoversJson FROM pending_removals WHERE pending_removals.id = account_deletions.id)`.execute(
      db
    );
    await db.schema.dropTable('pending_removals').execute();
  },
};
