import type { Migration } from 'kysely/migration';

/**
 * One row per deleted account, written in the transaction that deletes it.
 *
 * `leftoversJson` names what the rows of the account named and has to be removed after
 * them: files, and keychain entries that could not be reached. A hub that stops in
 * between finishes at its next start. The row stays afterwards, because a hub whose last account was deleted has to be told
 * from one that never had any (`isSignUpOpen`). It says nothing about who it was.
 */
export const accountDeletions: Migration = {
  async up(db): Promise<void> {
    await db.schema
      .createTable('account_deletions')
      .addColumn('id', 'text', (column) => column.primaryKey())
      .addColumn('deletedAt', 'integer', (column) => column.notNull())
      .addColumn('leftoversJson', 'text')
      .execute();
  },

  async down(db): Promise<void> {
    await db.schema.dropTable('account_deletions').execute();
  },
};
