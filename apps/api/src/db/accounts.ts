import type { HubAccount } from '@mangostudio/shared/auth';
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

/** Whether the account still exists. */
export async function accountExists(db: Kysely<Database>, userId: string): Promise<boolean> {
  const account = await db
    .selectFrom('user')
    .select('id')
    .where('id', '=', userId)
    .executeTakeFirst();
  return account !== undefined;
}

/** Whether an account of this hub was ever deleted. */
export async function hadAccounts(db: Kysely<Database>): Promise<boolean> {
  const deletion = await db
    .selectFrom('account_deletions')
    .select('id')
    .limit(1)
    .executeTakeFirst();
  return deletion !== undefined;
}

/** Every account of this hub, oldest first; the reserved system owner is not one. */
export async function listAccounts(db: Kysely<Database>): Promise<HubAccount[]> {
  return await db
    .selectFrom('user')
    .select(['id', 'name', 'email'])
    .where('id', '!=', SYSTEM_OWNER_USER_ID)
    .orderBy('createdAt')
    .orderBy('id')
    .execute();
}
