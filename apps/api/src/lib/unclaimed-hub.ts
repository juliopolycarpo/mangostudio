import type { Kysely } from 'kysely';

import { hasAnyAccount } from '../db/accounts';
import type { Database } from '../db/types';
import { isLoopback } from './ip-address';

/**
 * What to tell the person starting a hub that other machines can reach and that
 * has no account yet, or null when there is nothing to warn about. The first
 * account can always be created, so until the owner creates it, anyone who
 * reaches the hub can.
 * // Usage: const warning = await unclaimedHubWarning('0.0.0.0', getDb());
 */
export async function unclaimedHubWarning(
  host: string,
  db: Kysely<Database>
): Promise<string | null> {
  if (isLoopback(host) || (await hasAnyAccount(db))) return null;
  return (
    `This hub has no account yet and listens on ${host}, so whoever opens it first gets the ` +
    'first account and can run commands on this machine. Create your account now.'
  );
}
