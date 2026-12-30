/** A connector key that stays in a file must never outlive its owner as a shared key. */

import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

import type { SecretSource } from '@mangostudio/shared/types';

import { getDb } from '../../../../src/db/database';
import { getConfig, getConfigEnvFilePath } from '../../../../src/lib/config';
import { readTomlStringSections } from '../../../../src/lib/toml';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { listConnectors } from '../../../../src/modules/connectors/application/list-connectors';
import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { markPrivateConfigFileKeys } from '../../../../src/modules/connectors/infrastructure/secret-persistence';
import { settingsRoutes } from '../../../../src/routes/settings';
import {
  runExclusiveConfigFileWork,
  runExclusiveEnvironmentKeyWork,
} from '../../../../src/services/providers/core/secret-service';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import { createAuthenticatedApiTestApp } from '../../../support/harness/create-api-test-app';

const NAME = 'removal-key';
const KEY = 'sk-live-private-key-9999';

const configPath = () => getConfig().configFilePath;
const envPath = () => getConfigEnvFilePath(configPath());

const addOwnedKey = (userId: string, source: SecretSource = 'config-file', apiKey = KEY) =>
  withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
    addConnector(userId, { name: NAME, apiKey, source, provider: 'openai' })
  );

const rowsNamedLikeTheKey = () =>
  getDb().selectFrom('secret_metadata').select(['id', 'userId']).where('name', '=', NAME).execute();

/** The connectors a user who never synced before sees under the key's name. */
async function connectorsOfNewUser() {
  const user = await insertTestUser();
  const { connectors } = await listConnectors(user.id);
  return connectors.filter(({ name }) => name === NAME);
}

afterEach(async () => {
  for (const path of [configPath(), envPath()]) if (existsSync(path)) chmodSync(path, 0o600);
  if (existsSync(envPath())) writeFileSync(envPath(), '');
  await getDb().deleteFrom('secret_metadata').where('name', '=', NAME).execute();
});

describe('deleting a connector whose key is in a file', () => {
  it.each([
    ['config-file', configPath, 'config.toml'],
    ['environment', envPath, '.env'],
  ] as const)(
    'refuses a %s connector when the file is read-only',
    async (source, path, fileName) => {
      const owner = await insertTestUser();
      const { id } = await addOwnedKey(owner.id, source);
      chmodSync(path(), 0o400);
      const { app, restore } = createAuthenticatedApiTestApp(owner, settingsRoutes);

      try {
        const response = await app.handle(
          new Request(`http://localhost/settings/connectors/${id}`, { method: 'DELETE' })
        );
        expect({ status: response.status, body: await response.json() }).toEqual({
          status: 500,
          body: {
            code: 'CONNECTOR_KEY_NOT_REMOVED',
            error: `The key could not be removed from ${fileName}, so the connector was not deleted. Check that the file is valid and writable, then try again.`,
          },
        });
      } finally {
        restore();
      }
      expect(await rowsNamedLikeTheKey()).toEqual([{ id, userId: owner.id }]);
      expect(readFileSync(path(), 'utf8')).toContain(KEY);

      chmodSync(path(), 0o600);
      await removeConnector(owner.id, id);
      expect(await rowsNamedLikeTheKey()).toEqual([]);
      expect(readFileSync(path(), 'utf8')).not.toContain(KEY);
    }
  );

  it('refuses while config.toml has a syntax error and shares nothing once it is repaired', async () => {
    const owner = await insertTestUser();
    const { id } = await addOwnedKey(owner.id);
    const valid = readFileSync(configPath(), 'utf8');
    writeFileSync(configPath(), `${valid}\nbroken = = 1\n`);

    await expect(removeConnector(owner.id, id)).rejects.toMatchObject({
      code: 'CONNECTOR_KEY_NOT_REMOVED',
    });
    writeFileSync(configPath(), valid);

    expect(await connectorsOfNewUser()).toEqual([]);
    expect(await rowsNamedLikeTheKey()).toEqual([{ id, userId: owner.id }]);
  });

  it.each([
    ['config-file', (work: () => Promise<void>) => runExclusiveConfigFileWork('openai', work)],
    ['environment', (work: () => Promise<void>) => runExclusiveEnvironmentKeyWork(work)],
  ] as const)('waits for %s work under way', async (source, runExclusive) => {
    const owner = await insertTestUser();
    const { id } = await addOwnedKey(owner.id, source);
    const events: string[] = [];
    const release = Promise.withResolvers<void>();
    const running = runExclusive(async () => {
      await release.promise;
      events.push('work done');
    });

    const removal = removeConnector(owner.id, id).then(() => events.push('removed'));
    // Longer than an unlocked removal takes.
    await Bun.sleep(50);
    release.resolve();
    await Promise.all([running, removal]);

    expect(events).toEqual(['work done', 'removed']);
  });

  it('keeps the key of a connector that took the name while a second deletion waited', async () => {
    const owner = await insertTestUser();
    const { id } = await addOwnedKey(owner.id);
    const release = Promise.withResolvers<void>();
    const running = runExclusiveConfigFileWork('openai', () => release.promise);

    // Each one gets into the queue behind the lock before the next starts.
    const queued: Promise<unknown>[] = [];
    for (const start of [
      () => removeConnector(owner.id, id),
      () => addOwnedKey(owner.id, 'config-file', 'sk-live-second-key'),
      () => removeConnector(owner.id, id),
    ]) {
      queued.push(start());
      await Bun.sleep(30);
    }
    release.resolve();
    await Promise.all([running, ...queued]);

    expect(readTomlStringSections(configPath()).openai_api_keys?.[NAME]).toBe('sk-live-second-key');
  });
});

describe('a config.toml key whose row is gone', () => {
  it('is not shared after its owner account is deleted', async () => {
    const owner = await insertTestUser();
    await addOwnedKey(owner.id);

    await getDb().deleteFrom('user').where('id', '=', owner.id).execute();
    expect(await rowsNamedLikeTheKey()).toEqual([]);

    expect(await connectorsOfNewUser()).toEqual([]);
    expect(await rowsNamedLikeTheKey()).toEqual([]);
  });

  it('is not served through an older shared row a database restore brought back', async () => {
    const owner = await insertTestUser();
    await addOwnedKey(owner.id);
    await getDb().deleteFrom('secret_metadata').where('name', '=', NAME).execute();
    const older = await insertTestConnector(owner.id, { name: NAME, provider: 'openai' });
    await getDb()
      .updateTable('secret_metadata')
      .set({ userId: null })
      .where('id', '=', older.id)
      .execute();

    expect(await connectorsOfNewUser()).toEqual([]);
  });

  it('is not shared when an earlier hub stored it without the mark', async () => {
    const owner = await insertTestUser();
    const { id } = await addOwnedKey(owner.id);
    writeFileSync(
      configPath(),
      `[openai_api_keys]\n${NAME} = "${KEY}"\nby-hand = "sk-live-by-hand-key"\n`
    );

    await markPrivateConfigFileKeys();
    expect(readTomlStringSections(configPath()).openai_api_keys_private).toEqual({ [NAME]: id });
    await getDb().deleteFrom('user').where('id', '=', owner.id).execute();

    const user = await insertTestUser();
    const { connectors } = await listConnectors(user.id);
    expect(connectors.map(({ name, userId }) => ({ name, userId }))).toEqual([
      { name: 'by-hand', userId: null },
    ]);
    await getDb().deleteFrom('secret_metadata').where('name', '=', 'by-hand').execute();
  });

  it('leaves the file alone when no key needs the mark', async () => {
    const byHand = `# mine\n[openai_api_keys]\n${NAME} = "${KEY}"\n`;
    writeFileSync(configPath(), byHand);

    await markPrivateConfigFileKeys();

    expect(readFileSync(configPath(), 'utf8')).toBe(byHand);
    expect(await connectorsOfNewUser()).toMatchObject([{ name: NAME, userId: null }]);
  });
});
