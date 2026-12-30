/**
 * What each API key has running: its open event streams and the replies it started.
 *
 * A key is checked when a request arrives. Its streams and replies outlive that
 * check, so they end here when the key is revoked, when it expires and when its
 * owner turns external API access off. A reply is stopped even if it runs without a
 * stream (`operationId`): it can use every tool of the account, and somebody who
 * revokes a leaked key expects that to be over. Installs run to their end, because
 * a half-done one leaves the machine worse off.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Kysely } from 'kysely';

import { getDb } from '../db/database';
import type { Database } from '../db/types';
import { getSavedAppSettings } from '../modules/app-settings/infrastructure/app-settings-repository';
import { type BrowserSession, SessionConnections } from './session-connections';

export interface CallingApiKey {
  readonly id: string;
  readonly userId: string;
}

/** The latest moment a `Date` can hold, for a key that never expires. */
const NEVER = new Date(8.64e15);

/** Until when a key is accepted, or null when it no longer is. Asks what `apiKeyGuard` asks. */
async function readApiKeyExpiry(keyId: string): Promise<Date | null> {
  const db = getDb();
  const key = await db
    .selectFrom('apikey')
    .select(['referenceId', 'enabled', 'expiresAt'])
    .where('id', '=', keyId)
    .executeTakeFirst();
  if (!key?.enabled) return null;
  const { externalApiSettings } = await getSavedAppSettings(db, key.referenceId);
  if (!externalApiSettings.enabled) return null;
  return key.expiresAt === null ? NEVER : new Date(key.expiresAt);
}

export const apiKeyConnections = new SessionConnections(readApiKeyExpiry);

/**
 * A key as something to track. It is due for a check at once: the key may have
 * ended after this request was let in, before there was anything to end.
 */
export function apiKeyAsSession({ id, userId }: CallingApiKey): BrowserSession {
  return { id, userId, expiresAt: new Date() };
}

const requests = new AsyncLocalStorage<{ apiKey?: CallingApiKey }>();

/** Runs the handling of one request, so what it starts can ask which key is calling. */
export function runRequest<Result>(handle: () => Result): Result {
  return requests.run({}, handle);
}

/** Records the key that authenticated the current request. */
export function setCallingApiKey(apiKey: CallingApiKey): void {
  const request = requests.getStore();
  if (request) request.apiKey = apiKey;
}

/**
 * Calls `onEnd` when the key that started the current work ends. Does nothing for
 * work that no key started. The returned function forgets it again.
 *
 * @example
 * const release = whenCallingApiKeyEnds(() => controller.abort('user_cancelled'));
 */
export function whenCallingApiKeyEnds(onEnd: () => void): () => void {
  const apiKey = requests.getStore()?.apiKey;
  return apiKey ? apiKeyConnections.track(apiKeyAsSession(apiKey), onEnd) : () => undefined;
}

/** Ends what every key of a user has running. For when external API access is turned off. */
export async function closeApiKeysOf(db: Kysely<Database>, userId: string): Promise<void> {
  const keys = await db
    .selectFrom('apikey')
    .select('id')
    .where('referenceId', '=', userId)
    .execute();
  for (const { id } of keys) apiKeyConnections.close(id);
}
