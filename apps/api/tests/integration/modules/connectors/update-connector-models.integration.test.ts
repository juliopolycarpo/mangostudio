import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../../src/db/database';
import { removeConnector } from '../../../../src/modules/connectors/application/remove-connector';
import { updateConnectorModels } from '../../../../src/modules/connectors/application/update-connector-models';
import { getUnifiedModelCatalog } from '../../../../src/services/providers/catalog';
import { withModelCache } from '../../../../src/services/providers/core/model-cache';
import { createProviderLifecycle } from '../../../../src/services/providers/core/provider-lifecycle';
import { getProvider } from '../../../../src/services/providers/core/provider-registry';
import { createProviderSecretService } from '../../../../src/services/providers/core/secret-service';
import type { ModelInfo } from '../../../../src/services/providers/types';
import {
  getSecretMetadataById,
  listSecretMetadata,
  upsertSecretMetadata,
} from '../../../../src/services/secret-store/metadata';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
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

/** Syncs the OpenAI keys of a `config.toml` with this content, as listing connectors does. */
async function syncConfigFile(userId: string, toml: string): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'mango-config-key-'));
  const tomlFilePath = join(directory, 'config.toml');
  writeFileSync(tomlFilePath, toml);
  try {
    await createProviderSecretService(
      { provider: 'openai', tomlSection: 'openai_api_keys', envVarPrefix: 'OPENAI_API_KEY' },
      { tomlFilePath }
    ).syncConfigFileConnectors(userId);
  } finally {
    removeFixtureDirSync({ role: 'config file', path: directory });
  }
}

describe('updateConnectorModels', () => {
  const installProvider = useProviderOverride();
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
    installProvider({
      ...getProvider('openai'),
      ...lifecycle,
      listModels: () => Promise.resolve([LISTED_MODEL]),
    });
  });

  it('runs a model on the connector it was moved to, without listing models again', async () => {
    const user = await insertTestUser();
    const from = await insertTestConnector(user.id, { provider: 'openai', enabledModels: [MODEL] });
    const to = await insertTestConnector(user.id, { provider: 'openai' });
    expect(await lifecycle.prepareRuntime(user.id, MODEL)).toBe(from.id);

    await updateConnectorModels(user.id, from.id, { modelId: MODEL, enabled: false });
    await updateConnectorModels(user.id, to.id, { modelId: MODEL, enabled: true });

    expect(await lifecycle.prepareRuntime(user.id, MODEL)).toBe(to.id);
    expect(listingsCleared).toBe(0);
  });

  it('keeps every switch of two clients that change different models', async () => {
    const user = await insertTestUser();
    const connector = await insertTestConnector(user.id, {
      provider: 'openai',
      enabledModels: ['kept', 'dropped'],
    });

    // Neither one holds the list the other wrote, and both run at once.
    await Promise.all([
      updateConnectorModels(user.id, connector.id, { modelId: 'dropped', enabled: false }),
      updateConnectorModels(user.id, connector.id, { modelId: 'added', enabled: true }),
    ]);

    const stored = await getSecretMetadataById(connector.id, user.id);
    expect(JSON.parse(stored?.enabledModels ?? '[]')).toEqual(['kept', 'added']);
  });

  it('reaches every user of a shared connector', async () => {
    const editor = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-connector-${editor.id}`;
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);

    await updateConnectorModels(editor.id, sharedId, { modelId: MODEL, enabled: false });

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    await getDb().deleteFrom('secret_metadata').where('id', '=', sharedId).execute();
  });

  it("updates every user's catalog when a shared connector's models change", async () => {
    const editor = await insertTestUser();
    const otherUser = await insertTestUser();
    const sharedId = `shared-catalog-${editor.id}`;
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await offeredTextModels(otherUser.id)).toContain(MODEL);

    await updateConnectorModels(editor.id, sharedId, { modelId: MODEL, enabled: false });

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
    await insertSharedConnector(sharedId, [MODEL]);
    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBe(sharedId);
    expect(await offeredTextModels(otherUser.id)).toContain(MODEL);

    await syncConfigFile(reader.id, '[openai_api_keys]\n');

    expect(await lifecycle.prepareRuntime(otherUser.id, MODEL)).toBeUndefined();
    expect(await offeredTextModels(otherUser.id)).not.toContain(MODEL);
  });

  it('lists the models of a key added to config.toml, for every user', async () => {
    const reader = await insertTestUser();
    const otherUser = await insertTestUser();
    const listed = [LISTED_MODEL];
    installProvider({
      ...getProvider('openai'),
      ...lifecycle,
      listModels: () => Promise.resolve([...listed]),
    });
    await getUnifiedModelCatalog(otherUser.id);

    listed.push({ ...LISTED_MODEL, modelId: 'model-of-the-added-key' });
    await syncConfigFile(reader.id, '[openai_api_keys]\nadded-by-hand = "sk-live-added-by-hand"\n');

    try {
      const { discoveredTextModels } = await getUnifiedModelCatalog(otherUser.id);
      expect(discoveredTextModels.map((model) => model.modelId)).toContain(
        'model-of-the-added-key'
      );
    } finally {
      await getDb().deleteFrom('secret_metadata').where('name', '=', 'added-by-hand').execute();
    }
  });

  it('reads the model list again for a key added to config.toml', async () => {
    const reader = await insertTestUser();
    const listed = [LISTED_MODEL];
    const cachedList = withModelCache(() => Promise.resolve([...listed]), {
      ttl: 3_600_000,
      fallback: [],
    });
    installProvider({
      ...getProvider('openai'),
      ...lifecycle,
      listModels: cachedList,
      invalidateModelCache: cachedList.invalidate,
    });
    await getUnifiedModelCatalog(reader.id);

    listed.push({ ...LISTED_MODEL, modelId: 'model-of-the-new-key' });
    await syncConfigFile(reader.id, '[openai_api_keys]\nnew-by-hand = "sk-live-new-by-hand"\n');

    try {
      const { discoveredTextModels } = await getUnifiedModelCatalog(reader.id);
      expect(discoveredTextModels.map((model) => model.modelId)).toContain('model-of-the-new-key');
    } finally {
      await getDb().deleteFrom('secret_metadata').where('name', '=', 'new-by-hand').execute();
    }
  });

  it("leaves other users' catalogs alone when a user's own connector changes", async () => {
    const owner = await insertTestUser();
    const otherUser = await insertTestUser();
    const own = await insertTestConnector(owner.id, { provider: 'openai', enabledModels: [MODEL] });
    const otherCatalog = await getUnifiedModelCatalog(otherUser.id);

    await updateConnectorModels(owner.id, own.id, { modelId: MODEL, enabled: false });

    expect(await getUnifiedModelCatalog(otherUser.id)).toBe(otherCatalog);
  });
});
