import { describe, expect, it } from 'bun:test';

import type { SecretMetadataRow } from '@mangostudio/shared/types';

import { createUnifiedModelCatalogService } from '../../../../src/services/providers/catalog';
import { ProviderApiKeyMissingError } from '../../../../src/services/providers/core/secret-service';
import type { AIProvider, ModelInfo } from '../../../../src/services/providers/types';

const MOCK_MODEL = {
  modelId: 'gemini-2.0-flash',
  displayName: 'Gemini 2.0 Flash',
  provider: 'gemini' as const,
  capabilities: { text: true, image: false, streaming: true },
};

/** Builds a service instance with injected test doubles — no module mocking needed. */
function makeService(
  modelList: (typeof MOCK_MODEL)[] = [MOCK_MODEL],
  enabledIds: string[] = [MOCK_MODEL.modelId]
) {
  return createUnifiedModelCatalogService({
    listProviders: () => ['gemini'],
    getProviderFn: () =>
      ({ listModels: () => Promise.resolve(modelList) }) as unknown as AIProvider,
    listAllSecretMetadataFn: () =>
      Promise.resolve([
        { enabledModels: JSON.stringify(enabledIds) },
      ] as unknown as SecretMetadataRow[]),
  });
}

describe('createUnifiedModelCatalogService.getUnifiedModelCatalog', () => {
  it('awaits refresh on cold cache and returns ready status', async () => {
    const service = makeService();
    const result = await service.getUnifiedModelCatalog('user-cold');

    expect(result.status).toBe('ready');
    expect(result.configured).toBe(true);
    expect(result.allModels.length).toBeGreaterThan(0);
  });

  it('does not trigger an extra refresh call on warm cache', async () => {
    let callCount = 0;

    const service = createUnifiedModelCatalogService({
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => {
            callCount++;
            return Promise.resolve([MOCK_MODEL]);
          },
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () =>
        Promise.resolve([
          { enabledModels: JSON.stringify([MOCK_MODEL.modelId]) },
        ] as unknown as SecretMetadataRow[]),
    });

    // First call — cold cache, triggers refresh (listModels called once)
    await service.getUnifiedModelCatalog('user-warm');
    const countAfterFirst = callCount;

    // Second call — warm cache, must NOT trigger another refresh
    const result = await service.getUnifiedModelCatalog('user-warm');

    expect(result.status).toBe('ready');
    expect(callCount).toBe(countAfterFirst);
  });

  it('reuses the warm snapshot without re-reading enabled models', async () => {
    let providerCallCount = 0;
    let metadataCallCount = 0;

    const service = createUnifiedModelCatalogService({
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => {
            providerCallCount++;
            return Promise.resolve([MOCK_MODEL]);
          },
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () => {
        metadataCallCount++;
        return Promise.resolve([
          { enabledModels: JSON.stringify([MOCK_MODEL.modelId]) },
        ] as unknown as SecretMetadataRow[]);
      },
    });

    await service.getUnifiedModelCatalog('user-snapshot-cache');
    await service.getUnifiedModelCatalog('user-snapshot-cache');

    expect(providerCallCount).toBe(1);
    expect(metadataCallCount).toBe(1);
  });

  it('recalculates a dirty snapshot without re-fetching provider models', async () => {
    let providerCallCount = 0;
    let metadataCallCount = 0;
    let enabledModels = [MOCK_MODEL.modelId];

    const service = createUnifiedModelCatalogService({
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => {
            providerCallCount++;
            return Promise.resolve([MOCK_MODEL]);
          },
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () => {
        metadataCallCount++;
        return Promise.resolve([
          { enabledModels: JSON.stringify(enabledModels) },
        ] as unknown as SecretMetadataRow[]);
      },
    });

    await service.getUnifiedModelCatalog('user-dirty-snapshot');
    enabledModels = [];
    service.recalculate('user-dirty-snapshot');

    const result = await service.getUnifiedModelCatalog('user-dirty-snapshot');

    expect(providerCallCount).toBe(1);
    expect(metadataCallCount).toBe(2);
    expect(result.textModels).toEqual([]);
  });

  it('refreshes stale provider discovery in the background', async () => {
    let currentTime = 0;
    let providerCallCount = 0;

    const service = createUnifiedModelCatalogService({
      now: () => currentTime,
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => {
            providerCallCount++;
            return Promise.resolve([MOCK_MODEL]);
          },
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () =>
        Promise.resolve([
          { enabledModels: JSON.stringify([MOCK_MODEL.modelId]) },
        ] as unknown as SecretMetadataRow[]),
    });

    await service.getUnifiedModelCatalog('user-stale-refresh');
    currentTime = 60 * 60 * 1000 + 1;

    const result = await service.getUnifiedModelCatalog('user-stale-refresh');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result.status).toBe('ready');
    expect(providerCallCount).toBe(2);
  });

  it('returns cached capabilities without refreshing a cold cache', async () => {
    let callCount = 0;

    const service = createUnifiedModelCatalogService({
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => {
            callCount++;
            return Promise.resolve([MOCK_MODEL]);
          },
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () =>
        Promise.resolve([
          { enabledModels: JSON.stringify([MOCK_MODEL.modelId]) },
        ] as unknown as SecretMetadataRow[]),
    });

    const coldCapabilities = service.getCachedModelCapabilities(
      'user-cache-only',
      MOCK_MODEL.modelId
    );

    expect(coldCapabilities).toBeUndefined();
    expect(callCount).toBe(0);

    await service.getUnifiedModelCatalog('user-cache-only');

    const warmCapabilities = service.getCachedModelCapabilities(
      'user-cache-only',
      MOCK_MODEL.modelId
    );

    expect(warmCapabilities).toEqual(MOCK_MODEL.capabilities);
    expect(callCount).toBe(1);
  });

  it('returns cached provider metadata after the catalog is warm', async () => {
    const service = makeService();

    expect(service.getCachedModelMetadata('user-metadata', MOCK_MODEL.modelId)).toBeUndefined();

    await service.getUnifiedModelCatalog('user-metadata');

    expect(service.getCachedModelMetadata('user-metadata', MOCK_MODEL.modelId)).toEqual({
      providerType: 'gemini',
      capabilities: MOCK_MODEL.capabilities,
    });
  });

  it('resolves even when all providers fail', async () => {
    const service = createUnifiedModelCatalogService({
      listProviders: () => ['gemini'],
      getProviderFn: () =>
        ({
          listModels: () => Promise.reject(new Error('provider unavailable')),
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () => Promise.resolve([] as SecretMetadataRow[]),
    });

    const result = await service.getUnifiedModelCatalog('user-error');

    // allSettled swallows individual provider errors; snapshot should still resolve
    expect(['ready', 'error']).toContain(result.status);
  });
});

describe('an enabled model its provider no longer lists', () => {
  const USER = 'user-retired-model';

  function modelOf(provider: ModelInfo['provider'], modelId: string): ModelInfo {
    return {
      modelId,
      displayName: modelId,
      provider,
      capabilities: { text: true, image: false, streaming: true },
    };
  }

  /** Named fake: each provider lists `listed`, and each connector enables `enabled`. */
  function createCatalog(
    providers: Partial<Record<ModelInfo['provider'], { listed: string[]; enabled: string[] }>>
  ) {
    const types = Object.keys(providers) as ModelInfo['provider'][];
    return createUnifiedModelCatalogService({
      listProviders: () => types,
      getProviderFn: (type) =>
        ({
          listModels: () =>
            Promise.resolve((providers[type]?.listed ?? []).map((id) => modelOf(type, id))),
          describeUnlistedModel: (id: string) => modelOf(type, id),
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () =>
        Promise.resolve(
          types.map((provider) => ({
            provider,
            enabledModels: JSON.stringify(providers[provider]?.enabled ?? []),
          })) as unknown as SecretMetadataRow[]
        ),
    });
  }

  it('stays selectable, after the listed ones, and out of the discovered models', async () => {
    const service = createCatalog({
      deepseek: {
        listed: ['deepseek-flash', 'deepseek-v4-pro'],
        enabled: ['deepseek-chat', 'deepseek-flash'],
      },
    });

    const catalog = await service.getUnifiedModelCatalog(USER);

    expect(catalog.textModels.map((m) => m.modelId)).toEqual(['deepseek-flash', 'deepseek-chat']);
    expect(catalog.discoveredTextModels.map((m) => m.modelId)).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
    ]);
    expect(service.getCachedModelMetadata(USER, 'deepseek-chat')?.providerType).toBe('deepseek');
  });

  it('keeps running on the provider it is enabled for when another one lists its name', async () => {
    const service = createCatalog({
      chatgpt: { listed: ['gpt-6.2-sol'], enabled: ['gpt-5.5'] },
      openai: { listed: ['gpt-5.5', 'gpt-6.2-sol'], enabled: ['gpt-6.2-sol'] },
    });

    const catalog = await service.getUnifiedModelCatalog(USER);

    const owners = catalog.textModels.filter((m) => m.modelId === 'gpt-5.5');
    expect(owners.map((m) => m.provider)).toEqual(['chatgpt']);
    expect(service.getCachedModelMetadata(USER, 'gpt-5.5')?.providerType).toBe('chatgpt');
  });

  it('is offered only by the provider it is enabled for when two list it', async () => {
    const service = createCatalog({
      chatgpt: { listed: ['gpt-6.2-sol', 'gpt-6.2-luna'], enabled: ['gpt-6.2-luna'] },
      openai: { listed: ['gpt-6.2-sol'], enabled: ['gpt-6.2-sol'] },
    });

    const catalog = await service.getUnifiedModelCatalog(USER);

    expect(catalog.textModels.map((m) => `${m.provider}: ${m.modelId}`)).toEqual([
      'chatgpt: gpt-6.2-luna',
      'openai: gpt-6.2-sol',
    ]);
  });

  it('is not offered when its provider lists nothing, as after a rejected sign-in', async () => {
    const service = createCatalog({
      chatgpt: { listed: [], enabled: ['gpt-6.2-sol'] },
      gemini: { listed: ['gemini-4-carbon'], enabled: ['gemini-4-carbon'] },
    });

    const catalog = await service.getUnifiedModelCatalog(USER);

    expect(catalog.textModels.map((m) => m.modelId)).toEqual(['gemini-4-carbon']);
  });
});

describe('a provider whose list could not be read', () => {
  const USER = 'user-offline-start';
  const ENABLED = 'gpt-4o';

  /** Named fake: one OpenAI connector with `ENABLED`, listing whatever `openai` says. */
  function createOfflineStartCatalog() {
    // Not 0, which the catalog reads as "never synced".
    let clock = 1;
    const listed: ModelInfo = { ...MOCK_MODEL, modelId: ENABLED, provider: 'openai' };
    const openai = { offline: true, rejects: false };
    const service = createUnifiedModelCatalogService({
      now: () => clock,
      listProviders: () => ['gemini', 'openai'],
      getProviderFn: (type) =>
        ({
          // Like `withModelCache`: an empty stand-in, or a call that rejects.
          listModels: () => {
            // Gemini answers, so that the catalog has a cached list to recalculate from.
            if (type === 'gemini') return Promise.resolve([MOCK_MODEL]);
            if (!openai.offline) return Promise.resolve([listed]);
            return openai.rejects ? Promise.reject(new Error('timed out')) : Promise.resolve([]);
          },
          isModelListIncomplete: () => type === 'openai' && openai.offline && !openai.rejects,
          describeUnlistedModel: (modelId: string) => ({ ...listed, modelId }),
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () =>
        Promise.resolve([
          { provider: 'openai', enabledModels: JSON.stringify([ENABLED]) },
        ] as unknown as SecretMetadataRow[]),
    });
    return {
      openai,
      service,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it.each([
    ['answers with an incomplete list', false],
    ['rejects the call', true],
  ])('keeps its enabled models and says so when it %s', async (_name, rejects) => {
    const { service, openai } = createOfflineStartCatalog();
    openai.rejects = rejects;

    const catalog = await service.getUnifiedModelCatalog(USER);

    expect(catalog.textModels.map((m) => m.modelId)).toEqual([ENABLED]);
    expect(catalog.incomplete).toBe(true);
  });

  it('still says so after the enabled models change', async () => {
    const { service } = createOfflineStartCatalog();
    await service.refresh(USER);
    service.recalculate(USER);

    const catalog = await service.getUnifiedModelCatalog(USER);

    expect(catalog.textModels.map((m) => m.modelId)).toEqual([ENABLED]);
    expect(catalog.incomplete).toBe(true);
  });

  it('is whole again once the provider answers', async () => {
    const { service, openai, advance } = createOfflineStartCatalog();
    await service.getUnifiedModelCatalog(USER);

    openai.offline = false;
    advance(30_000);
    const catalog = await service.refresh(USER);

    expect(catalog.textModels.map((m) => m.modelId)).toEqual([ENABLED]);
    expect(catalog.incomplete).toBe(false);
  });
});

describe('unified catalog after a provider fails', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const RETRY_MS = 30_000;
  const OPENAI_MODEL: ModelInfo = { ...MOCK_MODEL, modelId: 'gpt-4o', provider: 'openai' };

  /** Named fake: Gemini always answers, OpenAI does whatever `openai.list` says. */
  function createTwoProviderCatalog() {
    // Not 0, which the catalog reads as "never synced".
    let clock = 1;
    const openai = {
      calls: 0,
      incomplete: false,
      list: (): Promise<ModelInfo[]> => Promise.resolve([OPENAI_MODEL]),
    };
    const service = createUnifiedModelCatalogService({
      now: () => clock,
      listProviders: () => ['gemini', 'openai'],
      getProviderFn: (type) =>
        ({
          listModels: () => {
            if (type === 'gemini') return Promise.resolve([MOCK_MODEL]);
            openai.calls += 1;
            return openai.list();
          },
          isModelListIncomplete: () => type === 'openai' && openai.incomplete,
        }) as unknown as AIProvider,
      listAllSecretMetadataFn: () => Promise.resolve([] as SecretMetadataRow[]),
    });
    return {
      openai,
      advance: (ms: number) => {
        clock += ms;
      },
      /** Reads the catalog and lets a background refresh it started finish. */
      async modelIds(): Promise<string[]> {
        const catalog = await service.getUnifiedModelCatalog('user-1');
        await new Promise((resolve) => setTimeout(resolve, 0));
        return catalog.allModels.map((model) => model.modelId);
      },
    };
  }

  it('lists again after 30 seconds and picks up the recovered provider', async () => {
    const catalog = createTwoProviderCatalog();
    const recovered = catalog.openai.list;
    catalog.openai.list = () => Promise.reject(new Error('offline'));
    expect(await catalog.modelIds()).toEqual(['gemini-2.0-flash']);

    catalog.openai.list = recovered;
    catalog.advance(RETRY_MS - 1);
    await catalog.modelIds();
    expect(catalog.openai.calls).toBe(1);

    catalog.advance(1);
    await catalog.modelIds();
    expect(await catalog.modelIds()).toEqual(['gemini-2.0-flash', 'gpt-4o']);
    expect(catalog.openai.calls).toBe(2);
  });

  it('keeps the models a provider had when a later refresh fails', async () => {
    const catalog = createTwoProviderCatalog();
    await catalog.modelIds();

    catalog.openai.list = () => Promise.reject(new Error('offline'));
    catalog.advance(HOUR_MS + 1);
    await catalog.modelIds();

    expect(catalog.openai.calls).toBe(2);
    expect(await catalog.modelIds()).toEqual(['gemini-2.0-flash', 'gpt-4o']);
  });

  it('lists again after 30 seconds when a provider reports a partial list', async () => {
    const catalog = createTwoProviderCatalog();
    catalog.openai.incomplete = true;
    await catalog.modelIds();

    catalog.openai.incomplete = false;
    catalog.advance(RETRY_MS);
    await catalog.modelIds();
    catalog.advance(RETRY_MS);
    await catalog.modelIds();

    expect(catalog.openai.calls).toBe(2);
  });

  it('keeps the full hour for a provider that has no key', async () => {
    const catalog = createTwoProviderCatalog();
    catalog.openai.list = () => Promise.reject(new ProviderApiKeyMissingError('openai'));
    await catalog.modelIds();

    catalog.advance(HOUR_MS);
    await catalog.modelIds();

    expect(catalog.openai.calls).toBe(1);
  });
});
