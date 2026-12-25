import type { StoredSecretsLeft } from '@mangostudio/shared/secrets';

import { bunSecretStore, type SecretDescriptor, type SecretStore, secretStorePlace } from './store';

export interface RemovableSecret extends SecretDescriptor {
  /** The hub's records say a value was stored here, so an unanswered question counts as "still there". */
  readonly expected: boolean;
}

/**
 * Removes credentials whose owner is being deleted, and names the ones that may still be
 * there. Never rejects: a hub without a keychain, or with a locked one, can still remove an
 * entry, and whoever removed it has to be told what is left.
 *
 * @example
 * const left = await removeStoredSecrets([{ ...descriptor, expected: true }]);
 */
export async function removeStoredSecrets(
  secrets: readonly RemovableSecret[],
  store: SecretStore = bunSecretStore
): Promise<StoredSecretsLeft | undefined> {
  const entries: string[] = [];
  // One after the other: the file store rewrites one file for every removal.
  for (const { expected, ...secret } of secrets) {
    try {
      await store.deleteSecret(secret);
    } catch (error) {
      const value = await store.getSecret(secret).catch(() => null);
      if (value === null && !expected) continue;
      entries.push(secret.name);
      console.warn(`[secret-store] "${secret.name}" could not be removed:`, error);
    }
  }
  return entries.length > 0 ? { place: secretStorePlace(), entries } : undefined;
}
