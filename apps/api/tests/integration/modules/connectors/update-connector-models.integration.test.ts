import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { updateConnectorModels } from '../../../../src/modules/connectors/application/update-connector-models';
import { createProviderLifecycle } from '../../../../src/services/providers/core/provider-lifecycle';
import {
  getProvider,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type { AIProvider } from '../../../../src/services/providers/types';
import {
  listSecretMetadata,
  upsertSecretMetadata,
} from '../../../../src/services/secret-store/metadata';
import { insertTestConnector, insertTestUser } from '../../../support/factories';

const MODEL = 'model-moved-between-keys';

describe('updateConnectorModels', () => {
  let realOpenAIProvider: AIProvider;
  let listingsCleared: number;

  /** Resolves the connector a model runs on, through the cache the real adapters use. */
  const lifecycle = createProviderLifecycle<string | undefined>({
    provider: 'openai',
    loadPreparedRuntime: async (userId, modelName) =>
      (await listSecretMetadata('openai', userId)).find((row) =>
        row.enabledModels.includes(`"${modelName}"`)
      )?.id,
    invalidateCachedModels: () => {
      listingsCleared++;
    },
  });

  beforeEach(() => {
    listingsCleared = 0;
    realOpenAIProvider = getProvider('openai');
    registerProvider({ ...realOpenAIProvider, ...lifecycle });
  });

  afterEach(() => {
    registerProvider(realOpenAIProvider);
  });

  it('runs a model on the connector it was moved to, without listing models again', async () => {
    const user = await insertTestUser();
    const from = await insertTestConnector(user.id, { provider: 'openai', enabledModels: [MODEL] });
    const to = await insertTestConnector(user.id, { provider: 'openai' });
    expect(await lifecycle.prepareRuntime(user.id, MODEL)).toBe(from.id);

    await updateConnectorModels(user.id, from.id, []);
    await updateConnectorModels(user.id, to.id, [MODEL]);

    expect(await lifecycle.prepareRuntime(user.id, MODEL)).toBe(to.id);
    expect(listingsCleared).toBe(0);
  });

  it('reaches every user of a shared connector', async () => {
    const editor = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-connector-${editor.id}`;
    await upsertSecretMetadata({
      id: sharedId,
      name: 'shared',
      provider: 'openai',
      configured: true,
      source: 'config-file',
      updatedAt: 1,
      enabledModels: [MODEL],
      userId: null,
    });
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);

    await updateConnectorModels(editor.id, sharedId, []);

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    await getDb().deleteFrom('secret_metadata').where('id', '=', sharedId).execute();
  });
});
