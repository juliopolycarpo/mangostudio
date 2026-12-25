import type { Kysely } from 'kysely';

import type { Database } from './types';

/**
 * Deletes the sessions nobody can use any more. Better Auth deletes an expired one only when its
 * own cookie comes back, so each browser that never returns would leave a row for good.
 * // Usage: await deleteExpiredSessions(getDb());
 */
export async function deleteExpiredSessions(
  db: Kysely<Database>,
  now: Date = new Date()
): Promise<void> {
  await db.deleteFrom('session').where('expiresAt', '<=', now.toISOString()).execute();
}
