import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { removeStoredSecrets } from '../../../src/services/secret-store/remove-stored-secrets';
import { RefusableSecretStore } from '../../support/mocks/app-secret-store';

const secret = (name: string, expected: boolean) => ({ service: 'mangostudio', name, expected });

describe('removeStoredSecrets', () => {
  let warnings: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warnings.mockRestore();
  });

  it('says nothing about secrets that are gone or never were', async () => {
    const store = new RefusableSecretStore();
    await store.setSecret(secret('held', true), 'value');

    expect(
      await removeStoredSecrets([secret('held', true), secret('absent', true)], store)
    ).toBeUndefined();
    expect(store.store.size).toBe(0);
    expect(warnings).not.toHaveBeenCalled();
  });

  it('names what a refusing store still holds and nothing it never held', async () => {
    const store = new RefusableSecretStore();
    await store.setSecret(secret('held', false), 'value');
    store.refusesRemovals = true;

    expect(
      await removeStoredSecrets([secret('held', false), secret('absent', false)], store)
    ).toEqual({ place: 'keychain', entries: ['held'] });
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it('trusts the records when the store does not answer', async () => {
    const store = new RefusableSecretStore();
    store.available = false;

    expect(
      await removeStoredSecrets([secret('recorded', true), secret('unlikely', false)], store)
    ).toEqual({ place: 'keychain', entries: ['recorded'] });
  });
});
