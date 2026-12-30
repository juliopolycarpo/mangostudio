/** A table that keeps rows of a deleted account fails here, not in a review. */
import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { TABLES_WITHOUT_ACCOUNT_CASCADE } from '../../../../src/modules/accounts/infrastructure/owned-rows';

interface OwnerColumn {
  readonly table: string;
  /** The table its rows are deleted with, or null when `column` cascades from nothing. */
  readonly cascadesFrom: string | null;
  readonly column: string;
}

async function listColumns(): Promise<OwnerColumn[]> {
  const { rows } = await sql<OwnerColumn>`
    SELECT m.name AS "table", c.name AS "column", f."table" AS "cascadesFrom"
    FROM sqlite_master m
    JOIN pragma_table_info(m.name) c
    LEFT JOIN pragma_foreign_key_list(m.name) f
      ON f."from" = c.name AND f.on_delete = 'CASCADE'
    WHERE m.type = 'table'`.execute(getDb());
  return rows;
}

describe('the rows an account owns', () => {
  it('either go with the account by a cascade or are deleted by name', async () => {
    const columns = await listColumns();
    const deleted = new Set<string>(['user', ...TABLES_WITHOUT_ACCOUNT_CASCADE]);
    for (let size = 0; size !== deleted.size;) {
      size = deleted.size;
      for (const { table, cascadesFrom } of columns) {
        if (cascadesFrom && deleted.has(cascadesFrom)) deleted.add(table);
      }
    }
    // `referenceId` is what Better Auth calls the owner of an API key.
    const kept = columns
      .filter(({ column }) => column === 'userId' || column === 'referenceId')
      .map(({ table }) => table)
      .filter((table) => !deleted.has(table));

    expect(
      kept,
      `(account deletion): tables that keep rows of a deleted account | received: ${kept.join(', ')} | expected: none; add them to TABLES_WITHOUT_ACCOUNT_CASCADE`
    ).toEqual([]);
  });
});
