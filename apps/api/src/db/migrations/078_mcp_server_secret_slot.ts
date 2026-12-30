import type { Migration } from 'kysely/migration';

/**
 * Names which of a server's two keychain entries holds its secret values, so one row write
 * switches the address and the credential together. Everything stored before this is in the
 * `primary` entry, whose name did not change.
 */
export const mcpServerSecretSlot: Migration = {
  async up(db): Promise<void> {
    await db.schema
      .alterTable('mcp_servers')
      .addColumn('secretSlot', 'text', (column) => column.notNull().defaultTo('primary'))
      .execute();
  },

  async down(db): Promise<void> {
    await db.schema.alterTable('mcp_servers').dropColumn('secretSlot').execute();
  },
};
