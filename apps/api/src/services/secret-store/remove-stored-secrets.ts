import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';

import { bunSecretStore, type SecretDescriptor, type SecretStore, secretStorePlace } from './store';

export interface RemovableSecret extends SecretDescriptor {
  /**
   * What the hub's records say about a value here. It decides what an unanswered question means:
   * `stored` counts as "still there", `unknown` as "maybe, if there ever was one" and `none` as
   * nothing to report.
   */
  readonly recorded: 'stored' | 'unknown' | 'none';
}

/**
 * Removes credentials whose owner is being deleted, and names the ones that may still be
 * there. Never rejects: a hub without a keychain, or with a locked one, can still remove an
 * entry, and whoever removed it has to be told what is left.
 *
 * @example
 * const left = await removeStoredSecrets([{ ...descriptor, recorded: 'stored' }]);
 */
export async function removeStoredSecrets(
  secrets: readonly RemovableSecret[],
  store: SecretStore = bunSecretStore
): Promise<StoredSecretsLeft | undefined> {
  const entries: string[] = [];
  let unconfirmed = false;
  // One after the other: the file store rewrites one file for every removal.
  for (const { recorded, ...secret } of secrets) {
    try {
      await store.deleteSecret(secret);
    } catch (error) {
      // `null` is the store's word that it has nothing here, `undefined` no word at all.
      const value = await store.getSecret(secret).catch(() => undefined);
      if (value === null && recorded !== 'stored') continue;
      if (value === undefined && recorded === 'none') continue;
      unconfirmed ||= value === undefined && recorded === 'unknown';
      entries.push(secret.name);
      console.warn(`[secret-store] "${secret.name}" could not be removed:`, error);
    }
  }
  if (entries.length === 0) return undefined;
  return { place: secretStorePlace(), entries, ...(unconfirmed && { unconfirmed }) };
}
