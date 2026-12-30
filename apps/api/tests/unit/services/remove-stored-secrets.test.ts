import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import {
  type RemovableSecret,
  removeStoredSecrets,
} from '../../../src/services/secret-store/remove-stored-secrets';
import { RefusableSecretStore } from '../../support/mocks/app-secret-store';

const secret = (name: string, recorded: RemovableSecret['recorded']) => ({
  service: 'mangostudio',
  name,
  recorded,
});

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
    await store.setSecret(secret('held', 'stored'), 'value');

    expect(
      await removeStoredSecrets([secret('held', 'stored'), secret('absent', 'stored')], store)
    ).toBeUndefined();
    expect(store.store.size).toBe(0);
    expect(warnings).not.toHaveBeenCalled();
  });

  it('names what a refusing store still holds and nothing it never held', async () => {
    const store = new RefusableSecretStore();
    await store.setSecret(secret('held', 'none'), 'value');
    await store.setSecret(secret('held-unknown', 'unknown'), 'value');
    store.refusesRemovals = true;

    expect(
      await removeStoredSecrets(
        [
          secret('held', 'none'),
          secret('absent', 'none'),
          secret('held-unknown', 'unknown'),
          secret('absent-unknown', 'unknown'),
        ],
        store
      )
    ).toEqual({ place: 'keychain', entries: ['held', 'held-unknown'] });
    expect(warnings).toHaveBeenCalledTimes(2);
  });

  it('trusts the records when the store does not answer', async () => {
    const store = new RefusableSecretStore();
    store.available = false;

    expect(
      await removeStoredSecrets([secret('recorded', 'stored'), secret('unlikely', 'none')], store)
    ).toEqual({ place: 'keychain', entries: ['recorded'] });
    expect(
      await removeStoredSecrets([secret('recorded', 'stored'), secret('unclear', 'unknown')], store)
    ).toEqual({ place: 'keychain', entries: ['recorded', 'unclear'], unconfirmed: true });
  });
});
