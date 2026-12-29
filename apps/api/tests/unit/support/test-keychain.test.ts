import { describe, expect, it, spyOn } from 'bun:test';

import { bunSecretStore, createBunSecretStore } from '../../../src/services/secret-store/store';
import { testKeychain } from '../../support/mocks/app-secret-store';

const SECRET = { service: 'mangostudio', name: 'test-keychain-guard' };

/** Fails the call instead of letting it through, so a regression cannot reach the keychain. */
function blockOsKeychain() {
  const spies = (['get', 'set', 'delete'] as const).map((method) =>
    spyOn(Bun.secrets, method).mockImplementation(() => {
      throw new Error(
        `Bun.secrets.${method}: expected the preload's in-memory keychain | received: the OS keychain`
      );
    })
  );
  return {
    calls: () => spies.flatMap((spy) => spy.mock.calls),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

describe('the keychain of an API test', () => {
  it.each([
    ["the hub's store", () => bunSecretStore],
    ['a store built without a keychain', () => createBunSecretStore()],
  ])('is in memory for %s', async (_name, build) => {
    const os = blockOsKeychain();
    try {
      const store = build();

      await store.setSecret(SECRET, 'value');

      expect(await store.getSecret(SECRET)).toBe('value');
      expect([...testKeychain().store.keys()]).toEqual(['mangostudio:test-keychain-guard']);
      expect(await store.deleteSecret(SECRET)).toBe(true);
      expect(os.calls()).toEqual([]);
    } finally {
      os.restore();
    }
  });

  // Order matters: the first case leaves a secret for the second to not find.
  describe('between two tests', () => {
    it('holds what a test stores', async () => {
      await testKeychain().setSecret(SECRET, 'left behind');
      testKeychain().available = false;
    });

    it('starts empty and answering', () => {
      expect([...testKeychain().store.keys()]).toEqual([]);
      expect(testKeychain().available).toBe(true);
    });
  });
});
