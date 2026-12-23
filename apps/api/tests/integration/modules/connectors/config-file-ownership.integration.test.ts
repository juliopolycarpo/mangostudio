import { afterEach, describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { getConfig } from '../../../../src/lib/config';
import { readTomlStringSections } from '../../../../src/lib/toml';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { listConnectors } from '../../../../src/modules/connectors/application/list-connectors';
import {
  persistSecret,
  removeSecret,
} from '../../../../src/modules/connectors/infrastructure/secret-persistence';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import { insertTestUser } from '../../../support/factories';

const CONNECTOR_NAME = 'owned-config-key';

describe('config-file connector ownership', () => {
  afterEach(async () => {
    await removeSecret('unused', CONNECTOR_NAME, 'openai', 'config-file');
    await getDb().deleteFrom('secret_metadata').where('name', '=', CONNECTOR_NAME).execute();
  });

  it("keeps one row, visible to its owner only, after another user's sync", async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();

    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      await addConnector(owner.id, {
        name: CONNECTOR_NAME,
        apiKey: 'sk-live-owned-config-key',
        source: 'config-file',
        provider: 'openai',
      });
    });
    // Listing syncs config.toml for the user who lists.
    const otherUserList = await listConnectors(otherUser.id);
    const ownerList = await listConnectors(owner.id);

    const rows = await getDb()
      .selectFrom('secret_metadata')
      .select(['name', 'userId'])
      .where('name', '=', CONNECTOR_NAME)
      .execute();
    expect(rows).toEqual([{ name: CONNECTOR_NAME, userId: owner.id }]);
    expect(otherUserList.connectors.map(({ name }) => name)).not.toContain(CONNECTOR_NAME);
    expect(ownerList.connectors.filter(({ name }) => name === CONNECTOR_NAME)).toHaveLength(1);
  });

  const addOwnedKey = (userId: string, apiKey: string) =>
    addConnector(userId, {
      name: CONNECTOR_NAME,
      apiKey,
      source: 'config-file',
      provider: 'openai',
    });

  const storedKey = () =>
    readTomlStringSections(getConfig().configFilePath).openai_api_keys?.[CONNECTOR_NAME];

  const refusal = expect.objectContaining({
    status: 409,
    code: 'CONFLICT',
    message: `The config file already has a key named "${CONNECTOR_NAME}" for openai. Choose another name.`,
  });

  it.each(['another user', 'the same user'])(
    'refuses a second key with the same name from %s and keeps the first',
    async (who) => {
      const owner = await insertTestUser();
      const adder = who === 'the same user' ? owner : await insertTestUser();

      await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
        await addOwnedKey(owner.id, 'sk-live-first-key');
        await expect(addOwnedKey(adder.id, 'sk-live-second-key')).rejects.toEqual(refusal);
      });

      expect(storedKey()).toBe('sk-live-first-key');
      const rows = await getDb()
        .selectFrom('secret_metadata')
        .select('userId')
        .where('name', '=', CONNECTOR_NAME)
        .execute();
      expect(rows).toEqual([{ userId: owner.id }]);
    }
  );

  it('accepts one of two adds that arrive together', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();

    const results = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
      Promise.allSettled([
        addOwnedKey(first.id, 'sk-live-first-key'),
        addOwnedKey(second.id, 'sk-live-second-key'),
      ])
    );

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('refuses the name of a key written into the config file by hand', async () => {
    const user = await insertTestUser();
    await persistSecret('unused', CONNECTOR_NAME, 'openai', 'config-file', 'sk-live-by-hand');

    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      await expect(addOwnedKey(user.id, 'sk-live-second-key')).rejects.toEqual(refusal);
    });

    expect(storedKey()).toBe('sk-live-by-hand');
  });

  it('takes the key out again when its row cannot be saved, so a retry works', async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();
    const trigger = sql.id('refuse_owned_config_key');
    await sql`create temp trigger ${trigger} before insert on main.secret_metadata
      when new.name = ${sql.lit(CONNECTOR_NAME)}
      begin select raise(abort, 'row refused'); end`.execute(getDb());

    await withFetch(makeOpenAISuccessFetch(globalThis.fetch), async () => {
      try {
        await expect(addOwnedKey(owner.id, 'sk-live-first-key')).rejects.toThrow('row refused');
      } finally {
        await sql`drop trigger ${trigger}`.execute(getDb());
      }
      expect(storedKey()).toBeUndefined();

      // Left in the file, the key would become a connector every user shares.
      const { connectors } = await listConnectors(otherUser.id);
      expect(connectors.map(({ name }) => name)).not.toContain(CONNECTOR_NAME);

      await addOwnedKey(owner.id, 'sk-live-second-key');
    });

    expect(storedKey()).toBe('sk-live-second-key');
  });
});
