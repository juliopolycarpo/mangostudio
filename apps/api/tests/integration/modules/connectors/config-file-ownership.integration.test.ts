import { afterEach, describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';

import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { getConfig } from '../../../../src/lib/config';
import { readTomlStringSections } from '../../../../src/lib/toml';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { listConnectors } from '../../../../src/modules/connectors/application/list-connectors';
import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { persistSecret } from '../../../../src/modules/connectors/infrastructure/secret-persistence';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import { insertTestUser } from '../../../support/factories';

const CONNECTOR_NAME = 'owned-config-key';

describe('config-file connector ownership', () => {
  afterEach(async () => {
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

  it.each(['sk-test-51Hq', 'sk-fake-key-1234', 'gw-demo-7f3a'])(
    'keeps a connector whose accepted key looks like an example (%s)',
    async (apiKey) => {
      const owner = await insertTestUser();
      const otherUser = await insertTestUser();

      const { id } = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
        addOwnedKey(owner.id, apiKey)
      );
      const listed = async (userId: string) =>
        (await listConnectors(userId)).connectors.filter(({ name }) => name === CONNECTOR_NAME);

      expect((await listed(owner.id)).map((connector) => connector.id)).toEqual([id]);
      expect(await listed(otherUser.id)).toEqual([]);

      await removeConnector(owner.id, id);
      expect(storedKey()).toBeUndefined();
    }
  );

  it('takes back a name whose connector an earlier hub dropped for its key', async () => {
    const owner = await insertTestUser();
    writeFileSync(
      getConfig().configFilePath,
      `[openai_api_keys]\n${CONNECTOR_NAME} = "sk-test-51Hq"\n[openai_api_keys_private]\n${CONNECTOR_NAME} = "gone"\n`
    );

    const { id } = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
      addOwnedKey(owner.id, 'sk-test-51Hq')
    );
    await removeConnector(owner.id, id);

    expect(storedKey()).toBeUndefined();
  });

  // `persistSecret` alone is what a hub killed before it saved the row leaves behind.
  it.each(['another user', 'the same user'])(
    'gives %s the name of a key whose connector was never saved',
    async (who) => {
      const killed = await insertTestUser();
      const adder = who === 'the same user' ? killed : await insertTestUser();
      await persistSecret('unsaved', CONNECTOR_NAME, 'openai', 'config-file', 'sk-live-left-over');

      const { id } = await withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
        addOwnedKey(adder.id, 'sk-live-second-key')
      );

      expect(storedKey()).toBe('sk-live-second-key');
      expect(
        readTomlStringSections(getConfig().configFilePath).openai_api_keys_private?.[CONNECTOR_NAME]
      ).toBe(id);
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
    writeFileSync(
      getConfig().configFilePath,
      `[openai_api_keys]\n${CONNECTOR_NAME} = "sk-live-by-hand"\n`
    );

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
