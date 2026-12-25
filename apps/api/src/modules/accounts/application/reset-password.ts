/**
 * Sets an account's password without knowing the old one, for someone who has access
 * to the hub's machine. No browser route reaches this: only the CLI does, through
 * the running hub (`routes/hub-control.ts`) or on the database of a stopped one.
 */

import type { HubPasswordResetBody } from '@mangostudio/shared/auth';
import { hashPassword } from 'better-auth/crypto';
import type { Kysely } from 'kysely';

import { runDurably } from '../../../db/durability';
import { SYSTEM_OWNER_USER_ID } from '../../../db/system-owner';
import type { Database } from '../../../db/types';

/** `providerId` Better Auth gives the row that holds an email account's password. */
const CREDENTIAL_PROVIDER_ID = 'credential';

export interface PasswordResetResult {
  readonly endedSessionIds: readonly string[];
  /** API keys of the account, which stay valid. */
  readonly apiKeys: number;
}

/**
 * Stores the new password and deletes every session of the account in one durable
 * transaction. Null when there is no such account.
 *
 * The delete goes past Better Auth's hook that closes live connections, so a hub
 * that serves passes the returned ids to `sessionConnections.end`.
 *
 * @example
 * const reset = await resetAccountPassword(getDb(), { userId, password });
 */
export async function resetAccountPassword(
  db: Kysely<Database>,
  { userId, password }: HubPasswordResetBody
): Promise<PasswordResetResult | null> {
  if (userId === SYSTEM_OWNER_USER_ID) return null;
  // Before the transaction: hashing is slow on purpose, and the hub has one connection.
  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();

  return await runDurably(db, 'password_reset', (conn) =>
    conn.transaction().execute(async (trx) => {
      const user = await trx
        .selectFrom('user')
        .select('id')
        .where('id', '=', userId)
        .executeTakeFirst();
      if (!user) return null;

      const updated = await trx
        .updateTable('account')
        .set({ password: passwordHash, updatedAt: now })
        .where('userId', '=', userId)
        .where('providerId', '=', CREDENTIAL_PROVIDER_ID)
        .executeTakeFirst();
      // A sign-up that died between its two inserts left a user nobody can sign in as.
      if (updated.numUpdatedRows === 0n) {
        await trx
          .insertInto('account')
          .values({
            id: crypto.randomUUID(),
            accountId: userId,
            providerId: CREDENTIAL_PROVIDER_ID,
            userId,
            password: passwordHash,
            createdAt: now,
            updatedAt: now,
          })
          .execute();
      }

      const sessions = await trx
        .deleteFrom('session')
        .where('userId', '=', userId)
        .returning('id')
        .execute();
      const { apiKeys } = await trx
        .selectFrom('apikey')
        .select((eb) => eb.fn.countAll<number>().as('apiKeys'))
        .where('referenceId', '=', userId)
        .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', now)]))
        .executeTakeFirstOrThrow();
      return { endedSessionIds: sessions.map(({ id }) => id), apiKeys };
    })
  );
}
