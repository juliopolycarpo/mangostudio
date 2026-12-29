import { replaceOsKeychainForTest } from '../../../src/services/secret-store/store';
import { InMemorySecretStore } from './mock-secret-store';

/** A keychain that keeps what it holds but can refuse to read, store or remove. */
export class RefusableSecretStore extends InMemorySecretStore {
  /** Every read fails, as on a locked keychain. */
  locked = false;
  refusesWrites = false;
  refusesRemovals = false;

  override getSecret(...args: Parameters<InMemorySecretStore['getSecret']>) {
    if (this.locked) return Promise.reject(new Error('the keychain is locked'));
    return super.getSecret(...args);
  }

  override setSecret(...args: Parameters<InMemorySecretStore['setSecret']>): Promise<void> {
    if (this.refusesWrites) return Promise.reject(new Error('the keychain is read-only'));
    return super.setSecret(...args);
  }

  override deleteSecret(...args: Parameters<InMemorySecretStore['deleteSecret']>) {
    if (this.refusesRemovals) return Promise.reject(new Error('the keychain is read-only'));
    return super.deleteSecret(...args);
  }
}

let keychain = new RefusableSecretStore();

/**
 * The keychain of the running test, in memory. It starts empty and answering.
 *
 * @example
 * testKeychain().refusesWrites = true;
 */
export function testKeychain(): RefusableSecretStore {
  return keychain;
}

/** Replaces the OS keychain with an empty one. The preload does this; a test need not. */
export function installEmptyTestKeychain(): void {
  keychain = new RefusableSecretStore();
  replaceOsKeychainForTest({
    get: (secret) => keychain.getSecret(secret),
    set: ({ value, ...secret }) => keychain.setSecret(secret, value),
    delete: (secret) => keychain.deleteSecret(secret),
  });
}
