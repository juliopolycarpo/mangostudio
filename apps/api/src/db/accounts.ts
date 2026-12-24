import type { Kysely } from 'kysely';

import { SYSTEM_OWNER_USER_ID } from './system-owner';
import type { Database } from './types';

/** Whether anyone has an account on this hub; the reserved system owner does not count. */
export async function hasAnyAccount(db: Kysely<Database>): Promise<boolean> {
  const account = await db
    .selectFrom('user')
    .select('id')
    .where('id', '!=', SYSTEM_OWNER_USER_ID)
    .limit(1)
    .executeTakeFirst();
  return account !== undefined;
}
