/**
 * The browser sessions of one account. Reads and deletes the rows directly: Better
 * Auth's list answers the session tokens, refuses a session older than a day, and
 * reads at most a hundred rows.
 */

import type { AccountSession } from '@mangostudio/shared/auth';
import type { Kysely } from 'kysely';

import { runDurably } from '../../../db/durability';
import type { Database } from '../../../db/types';

/** The session that asks, which these functions tell apart from the others. */
export interface SessionOwner {
  readonly userId: string;
  readonly sessionId: string;
}

/** The sessions that still work, the asking one first, then the last used. */
export async function listAccountSessions(
  db: Kysely<Database>,
  { userId, sessionId }: SessionOwner,
  now: Date = new Date()
): Promise<AccountSession[]> {
  const rows = await db
    .selectFrom('session')
    .select(['id', 'userAgent', 'createdAt', 'updatedAt'])
    .where('userId', '=', userId)
    .where('expiresAt', '>', now.toISOString())
    .orderBy('updatedAt', 'desc')
    .execute();
  const sessions = rows.map(({ id, userAgent, createdAt, updatedAt }) => ({
    id,
    current: id === sessionId,
    userAgent: userAgent || null,
    createdAt,
    lastUsedAt: updatedAt,
  }));
  return [
    ...sessions.filter(({ current }) => current),
    ...sessions.filter(({ current }) => !current),
  ];
}

/**
 * Deletes one session of the account, or with `target: 'others'` every one but the
 * asking. Returns the deleted ids; the caller closes their live connections with
 * `sessionConnections.end`, since this goes past Better Auth's hook.
 *
 * @example
 * const ended = await deleteAccountSessions(getDb(), owner, 'others');
 */
export async function deleteAccountSessions(
  db: Kysely<Database>,
  { userId, sessionId }: SessionOwner,
  target: 'others' | { readonly id: string }
): Promise<string[]> {
  const deleted = await runDurably(db, 'account_sessions_end', (conn) =>
    conn
      .deleteFrom('session')
      .where('userId', '=', userId)
      .where((eb) => (target === 'others' ? eb('id', '!=', sessionId) : eb('id', '=', target.id)))
      .returning('id')
      .execute()
  );
  return deleted.map(({ id }) => id);
}
