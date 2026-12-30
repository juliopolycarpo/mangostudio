import type { Migration } from 'kysely/migration';

/**
 * Records the owner, the group and the access list a file had before a
 * checkpointed mutation, so an undo can recreate a deleted file for the same
 * people: a web server that reads it through its group still can.
 *
 * NULL means unknown: rows from before this column, files on Windows, and
 * captures by a runtime that does not report them.
 */
export const fileCheckpointOwner: Migration = {
  async up(db): Promise<void> {
    await db.schema.alterTable('file_checkpoints').addColumn('beforeOwner', 'text').execute();
  },

  async down(db): Promise<void> {
    await db.schema.alterTable('file_checkpoints').dropColumn('beforeOwner').execute();
  },
};
