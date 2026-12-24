import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../../src/db/database';
import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { updateConnectorModels } from '../../../../src/modules/connectors/application/update-connector-models';
import { getUnifiedModelCatalog } from '../../../../src/services/providers/catalog';
import { createProviderLifecycle } from '../../../../src/services/providers/core/provider-lifecycle';
import {
  getProvider,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import { createProviderSecretService } from '../../../../src/services/providers/core/secret-service';
import type { AIProvider, ModelInfo } from '../../../../src/services/providers/types';
import {
  listSecretMetadata,
  upsertSecretMetadata,
} from '../../../../src/services/secret-store/metadata';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const MODEL = 'model-moved-between-keys';
const LISTED_MODEL: ModelInfo = {
  modelId: MODEL,
  displayName: MODEL,
  provider: 'openai',
  capabilities: { text: true, image: false, streaming: true },
};

/** Every connector row no user owns is visible to all of them, as a `config.toml` key is. */
async function insertSharedConnector(id: string, enabledModels: string[]): Promise<void> {
  await upsertSecretMetadata({
    id,
    name: id,
    provider: 'openai',
    configured: true,
    source: 'config-file',
    updatedAt: 1,
    enabledModels,
    userId: null,
  });
}

async function offeredTextModels(userId: string): Promise<string[]> {
  return (await getUnifiedModelCatalog(userId)).textModels.map((model) => model.modelId);
}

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
    registerProvider({
      ...realOpenAIProvider,
      ...lifecycle,
      listModels: () => Promise.resolve([LISTED_MODEL]),
    });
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
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);

    await updateConnectorModels(editor.id, sharedId, []);

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    await getDb().deleteFrom('secret_metadata').where('id', '=', sharedId).execute();
  });

  it("updates every user's catalog when a shared connector's models change", async () => {
    const editor = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-catalog-${editor.id}`;
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await offeredTextModels(otherUser.id)).toContain(MODEL);

    await updateConnectorModels(editor.id, sharedId, []);

    expect(await offeredTextModels(editor.id)).not.toContain(MODEL);
    expect(await offeredTextModels(otherUser.id)).not.toContain(MODEL);
    await getDb().deleteFrom('secret_metadata').where('id', '=', sharedId).execute();
  });

  it('drops a removed shared connector from every user', async () => {
    const remover = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-removed-${remover.id}`;
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);
    expect(await offeredTextModels(otherUser.id)).toContain(MODEL);

    await removeConnector(remover.id, sharedId);

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    expect(await offeredTextModels(otherUser.id)).not.toContain(MODEL);
  });

  it('drops a key deleted from config.toml from every user', async () => {
    const reader = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-deleted-by-hand-${reader.id}`;
    const directory = mkdtempSync(join(tmpdir(), 'mango-config-key-'));
    const tomlFilePath = join(directory, 'config.toml');
    writeFileSync(tomlFilePath, '[openai_api_keys]\n');
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);
    expect(await offeredTextModels(otherUser.id)).toContain(MODEL);

    try {
      await createProviderSecretService(
        { provider: 'openai', tomlSection: 'openai_api_keys', envVarPrefix: 'OPENAI_API_KEY' },
        { tomlFilePath }
      ).syncConfigFileConnectors(reader.id);
    } finally {
      removeFixtureDirSync({ role: 'config file', path: directory });
    }

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    expect(await offeredTextModels(otherUser.id)).not.toContain(MODEL);
  });

  it("leaves other users' catalogs alone when a user's own connector changes", async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();
    const own = await insertTestConnector(owner.id, { provider: 'openai', enabledModels: [MODEL] });
    const otherCatalog = await getUnifiedModelCatalog(otherUser.id);

    await updateConnectorModels(owner.id, own.id, []);

    expect(await getUnifiedModelCatalog(otherUser.id)).toBe(otherCatalog);
  });
});
