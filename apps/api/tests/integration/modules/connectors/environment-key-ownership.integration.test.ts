import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';

import type { AddConnectorBody } from '@mangostudio/shared/connectors';
import { parseRuntimeEnvFile } from '@mangostudio/shared/runtime-env';
import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { getConfig, getConfigEnvFilePath, reloadSecretEnv } from '../../../../src/lib/config';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { upsertSecretMetadata } from '../../../../src/services/secret-store/metadata';
import { maskSecret } from '../../../../src/utils/secrets';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import { insertTestUser } from '../../../support/factories';

const VARIABLE = 'OPENAI_API_KEY_OWNED_ENV_KEY';

describe('environment connector key ownership', () => {
  let ownerId: string;
  let otherUserId: string;

  beforeEach(async () => {
    ownerId = (await insertTestUser()).id;
    otherUserId = (await insertTestUser()).id;
  });

  afterEach(async () => {
    writeEnvFile('');
    await getDb().deleteFrom('secret_metadata').where('source', '=', 'environment').execute();
  });

  function writeEnvFile(content: string): void {
    writeFileSync(getConfigEnvFilePath(getConfig().configFilePath), content);
    reloadSecretEnv();
  }

  const storedKey = () =>
    parseRuntimeEnvFile(getConfigEnvFilePath(getConfig().configFilePath))[VARIABLE];

  const addKey = (userId: string, apiKey: string, overrides: Partial<AddConnectorBody> = {}) =>
    withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
      addConnector(userId, {
        name: 'owned env-key',
        apiKey,
        source: 'environment',
        provider: 'openai',
        ...overrides,
      })
    );

  const refusalOf = (name: string) =>
    expect.objectContaining({
      status: 409,
      code: 'CONFLICT',
      message: `The name "${name}" stores its key as ${VARIABLE}, which is already in use. Choose another name.`,
    });

  it.each(['another user', 'the same user'])(
    'refuses a name of %s that gives the same variable and keeps the first key',
    async (who) => {
      await addKey(ownerId, 'sk-live-first-key');
      const adderId = who === 'the same user' ? ownerId : otherUserId;

      await expect(
        addKey(adderId, 'sk-live-second-key', { name: 'Owned Env Key' })
      ).rejects.toEqual(refusalOf('Owned Env Key'));

      expect(storedKey()).toBe('sk-live-first-key');
      expect(process.env[VARIABLE]).toBe('sk-live-first-key');
    }
  );

  it('refuses the name of a connector of another provider with the same prefix', async () => {
    await addKey(ownerId, 'sk-live-first-key', {
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
    });

    await expect(addKey(ownerId, 'sk-live-second-key')).rejects.toEqual(refusalOf('owned env-key'));
    expect(storedKey()).toBe('sk-live-first-key');
  });

  it('accepts one of two adds that arrive together', async () => {
    const results = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
      Promise.allSettled(
        [ownerId, otherUserId].map((userId) =>
          addConnector(userId, {
            name: 'owned env-key',
            apiKey: `sk-live-of-${userId}`,
            source: 'environment',
            provider: 'openai',
          })
        )
      )
    );

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('refuses the name of a key written into the .env file by hand', async () => {
    writeEnvFile(`${VARIABLE}=sk-live-by-hand\n`);

    await expect(addKey(ownerId, 'sk-live-second-key')).rejects.toEqual(refusalOf('owned env-key'));
    expect(storedKey()).toBe('sk-live-by-hand');
  });

  it('frees the name when the connector is removed', async () => {
    const first = await addKey(ownerId, 'sk-live-first-key');
    await removeConnector(ownerId, first.id);

    await addKey(otherUserId, 'sk-live-second-key');
    expect(storedKey()).toBe('sk-live-second-key');
  });

  it('takes the key out again when its row cannot be saved, so a retry works', async () => {
    const trigger = sql.id('refuse_owned_env_key');
    await sql`create temp trigger ${trigger} before insert on main.secret_metadata
      when new.source = 'environment'
      begin select raise(abort, 'row refused'); end`.execute(getDb());
    try {
      await expect(addKey(ownerId, 'sk-live-first-key')).rejects.toThrow('row refused');
    } finally {
      await sql`drop trigger ${trigger}`.execute(getDb());
    }
    expect(storedKey()).toBeUndefined();

    await addKey(ownerId, 'sk-live-second-key');
    expect(storedKey()).toBe('sk-live-second-key');
  });

  describe('two connectors that already share a variable', () => {
    async function connectorWithKey(userId: string, name: string, apiKey: string) {
      const id = crypto.randomUUID();
      await upsertSecretMetadata({
        id,
        name,
        provider: 'openai',
        configured: true,
        source: 'environment',
        maskedSuffix: maskSecret(apiKey),
        updatedAt: Date.now(),
        enabledModels: [],
        userId,
      });
      return { id };
    }

    it('keeps the stored key until the connector it belongs to is removed', async () => {
      const overwritten = await connectorWithKey(ownerId, 'owned env key', 'sk-live-aaaa');
      const stored = await connectorWithKey(otherUserId, 'owned-env-key', 'sk-live-bbbb');
      writeEnvFile(`${VARIABLE}="sk-live-bbbb"\n`);

      await removeConnector(ownerId, overwritten.id);
      expect(storedKey()).toBe('sk-live-bbbb');

      await removeConnector(otherUserId, stored.id);
      expect(storedKey()).toBeUndefined();
    });

    it('deletes a key with its own connector even if another one shares it', async () => {
      await connectorWithKey(ownerId, 'owned env key', 'sk-live-aaaa');
      const stored = await connectorWithKey(otherUserId, 'owned-env-key', 'sk-live-bbbb');
      writeEnvFile(`${VARIABLE}="sk-live-bbbb"\n`);

      await removeConnector(otherUserId, stored.id);
      expect(storedKey()).toBeUndefined();
    });
  });
});
