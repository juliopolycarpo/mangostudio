import { afterEach, beforeEach, spyOn } from 'bun:test';

import { bunSecretStore } from '../../../src/services/secret-store/store';
import { InMemorySecretStore } from './mock-secret-store';

/** A keychain that keeps what it holds but can refuse to store or to remove. */
export class RefusableSecretStore extends InMemorySecretStore {
  refusesWrites = false;
  refusesRemovals = false;

  override setSecret(...args: Parameters<InMemorySecretStore['setSecret']>): Promise<void> {
    if (this.refusesWrites) return Promise.reject(new Error('the keychain is read-only'));
    return super.setSecret(...args);
  }

  override deleteSecret(...args: Parameters<InMemorySecretStore['deleteSecret']>) {
    if (this.refusesRemovals) return Promise.reject(new Error('the keychain is read-only'));
    return super.deleteSecret(...args);
  }
}

/**
 * Puts a fake behind the hub's shared secret store for every test in the file.
 *
 * @example
 * const keychain = useAppSecretStore();
 * keychain().refusesWrites = true;
 */
export function useAppSecretStore(): () => RefusableSecretStore {
  let fake: RefusableSecretStore;
  let restores: Array<() => void> = [];

  beforeEach(() => {
    const keychain = new RefusableSecretStore();
    fake = keychain;
    const spies = [
      spyOn(bunSecretStore, 'isAvailable').mockImplementation(() => keychain.isAvailable()),
      spyOn(bunSecretStore, 'getSecret').mockImplementation((s) => keychain.getSecret(s)),
      spyOn(bunSecretStore, 'setSecret').mockImplementation((s, v) => keychain.setSecret(s, v)),
      spyOn(bunSecretStore, 'deleteSecret').mockImplementation((s) => keychain.deleteSecret(s)),
    ];
    restores = spies.map((spy) => () => spy.mockRestore());
  });
  afterEach(() => {
    for (const restore of restores) restore();
  });
  return () => fake;
}
