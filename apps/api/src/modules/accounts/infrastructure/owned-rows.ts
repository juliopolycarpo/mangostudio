import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';

/**
 * Tables with a `userId` that no foreign key ties to the account, so its deletion
 * leaves their rows behind. Every other owned table cascades from `user`.
 * `owned-rows.test.ts` walks the live schema and fails for a table that does neither.
 */
export const TABLES_WITHOUT_ACCOUNT_CASCADE = [
  // Before the environments they run on.
  'mcp_servers',
  // Their pairing tokens cascade, and a token authenticates a machine on its own.
  'environments',
  'environment_toolchains',
  'external_agent_disclosures',
  'external_account_limits_cache',
  'library_backups',
  'library_divergence_acks',
  'user_agent_settings',
  'user_app_settings',
  'user_provider_settings',
  'user_skill_settings',
  'user_tool_identities',
  'user_tool_settings',
  'activity_events',
] as const satisfies ReadonlyArray<keyof Database>;

/** Deletes what the account owns in {@link TABLES_WITHOUT_ACCOUNT_CASCADE}. */
export async function deleteRowsWithoutCascade(
  db: Kysely<Database>,
  userId: string
): Promise<void> {
  for (const table of TABLES_WITHOUT_ACCOUNT_CASCADE) {
    // Kysely cannot type a `where` over a union of tables; each one has the column.
    await db
      .deleteFrom(table as 'activity_events')
      .where('userId', '=', userId)
      .execute();
  }
}
