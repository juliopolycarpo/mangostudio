import { afterEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { listConnectors } from '../../../../src/modules/connectors/application/list-connectors';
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
});
