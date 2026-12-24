import type { Migration } from 'kysely/migration';

/**
 * Records the POSIX permission bits a file had before a checkpointed mutation,
 * so an undo can recreate a deleted file as it was: a script stays executable
 * and a private file stays private.
 *
 * NULL means unknown: rows from before this column, files on Windows, and
 * captures by a runtime that does not report a mode.
 */
export const fileCheckpointMode: Migration = {
  async up(db): Promise<void> {
    await db.schema.alterTable('file_checkpoints').addColumn('beforeMode', 'integer').execute();
  },

  async down(db): Promise<void> {
    await db.schema.alterTable('file_checkpoints').dropColumn('beforeMode').execute();
  },
};
