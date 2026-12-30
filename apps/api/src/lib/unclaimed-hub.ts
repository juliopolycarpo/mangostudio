import type { Kysely } from 'kysely';

import { hadAccounts, hasAnyAccount } from '../db/accounts';
import type { Database } from '../db/types';
import { getConfig, type MangoConfig } from './config';
import { isLoopback } from './ip-address';
import { hasProxyHeader } from './proxy-headers';

function isLoopbackUrl(url: string): boolean {
  return URL.canParse(url) && isLoopback(new URL(url).hostname);
}

/**
 * Whether only this machine reaches the hub, as far as can be told: every address in
 * the configuration is loopback, and the request at hand neither passed a proxy nor
 * asked for another host. Any sign of the outside, or an address that cannot be read,
 * answers false. A proxy that is configured nowhere and adds no header cannot be seen.
 */
export function isOnlyReachableLocally(
  { server, security, auth }: MangoConfig,
  headers: Headers
): boolean {
  const host = headers.get('host');
  return (
    isLoopback(server.host) &&
    !security.trustProxy &&
    // Where browsers sign in; behind a proxy it is the one address that has to be set.
    isLoopbackUrl(auth.url) &&
    (server.publicUrl === '' || isLoopbackUrl(server.publicUrl)) &&
    server.allowedOrigins.every(isLoopbackUrl) &&
    !hasProxyHeader(headers) &&
    (host === null || isLoopbackUrl(`http://${host}`))
  );
}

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
  if (await hasAnyAccount(db)) return null;
  const config = getConfig();
  // `serve -d 0.0.0.0` prints this in the parent, whose configuration does not know that host.
  const bound = { ...config, server: { ...config.server, host } };
  if (
    !config.security.allowSignUp &&
    !isOnlyReachableLocally(bound, new Headers()) &&
    (await hadAccounts(db))
  ) {
    return (
      'The last account of this hub was deleted. Other machines may reach it, so sign-up stays ' +
      'closed. Set ALLOW_SIGN_UP=true and restart it to create an account.'
    );
  }
  if (isLoopback(host)) return null;
  return (
    `This hub has no account yet and listens on ${host}, so whoever opens it first gets the ` +
    'first account and can run commands on this machine. Create your account now.'
  );
}
