import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { ProviderType } from '@mangostudio/shared/types';

import type { getDb } from '../../../../src/db/database';
import {
  getProviderObservabilityMetrics,
  resetProviderObservability,
} from '../../../../src/services/providers/core/provider-observability';
import { createProviderRegistryForTests } from '../../../../src/services/providers/core/provider-registry';
import type { AIProvider } from '../../../../src/services/providers/types';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

let providerTypeCounter = 0;

function createTestProviderType(label: string): ProviderType {
  providerTypeCounter += 1;
  return `test-${label}-${providerTypeCounter}` as ProviderType;
}

function createProviderRegistryDbStub(execute: () => Promise<unknown[]>) {
  return () => ({
    selectFrom: () => ({
      select: () => ({
        where: () => ({ execute }),
      }),
    }),
  });
}

function makeStubProvider(type: ProviderType): AIProvider {
  return {
    providerType: type,
    generateText() {
      return Promise.resolve({ text: 'stub' });
    },
    listModels() {
      return Promise.resolve([]);
    },
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck() {
      return Promise.resolve();
    },
  };
}

describe('provider registry', () => {
  beforeEach(() => {
    resetProviderObservability();
  });

  afterEach(() => {
    resetProviderObservability();
  });

  it('registers and retrieves a provider by type', () => {
    const providerType = createTestProviderType('lookup');
    const stub = makeStubProvider(providerType);
    const registry = createProviderRegistryForTests();
    registry.registerProvider(stub);
    expect(registry.getProvider(providerType)).toBe(stub);
  });

  it('throws when a provider has not been registered', () => {
    const providerType = createTestProviderType('missing');
    const registry = createProviderRegistryForTests();
    expect(() => registry.getProvider(providerType)).toThrow(
      `AI provider '${providerType}' is not registered.`
    );
  });

  it('replaces an existing registration when the same type is re-registered', () => {
    const providerType = createTestProviderType('replace');
    const first = makeStubProvider(providerType);
    const second = makeStubProvider(providerType);
    const registry = createProviderRegistryForTests();
    registry.registerProvider(first);
    registry.registerProvider(second);
    expect(registry.getProvider(providerType)).toBe(second);
  });

  it('caches provider routing for repeated model lookups', async () => {
    const providerType = createTestProviderType('cache');
    const modelName = `model-${providerType}`;
    const userId = `user-${providerType}`;
    let executeCount = 0;
    const registry = createProviderRegistryForTests(
      createProviderRegistryDbStub(() => {
        executeCount++;
        return Promise.resolve([
          {
            provider: providerType,
            enabledModels: JSON.stringify([modelName]),
          },
        ]);
      }) as unknown as typeof getDb
    );

    const stub = makeStubProvider(providerType);
    registry.registerProvider(stub);

    const first = await registry.getProviderForModel(modelName, userId);
    const second = await registry.getProviderForModel(modelName, userId);

    expect(first).toBe(stub);
    expect(second).toBe(stub);
    expect(executeCount).toBe(1);
    expect(
      getProviderObservabilityMetrics('any-user')
        .providers.find((entry) => entry.provider === providerType)
        ?.caches.find((entry) => entry.cacheName === 'provider-route')
    ).toMatchObject({ hits: 1, misses: 1 });
  });

  it('clears cached routes when provider routing cache is invalidated', async () => {
    const providerType = createTestProviderType('invalidate');
    const modelName = `model-${providerType}`;
    const userId = `user-${providerType}`;
    let executeCount = 0;
    const registry = createProviderRegistryForTests(
      createProviderRegistryDbStub(() => {
        executeCount++;
        return Promise.resolve([
          {
            provider: providerType,
            enabledModels: JSON.stringify([modelName]),
          },
        ]);
      }) as unknown as typeof getDb
    );

    registry.registerProvider(makeStubProvider(providerType));

    await registry.getProviderForModel(modelName, userId);
    registry.invalidateProviderRoutingCache(userId);
    await registry.getProviderForModel(modelName, userId);

    expect(executeCount).toBe(2);
  });

  it('keeps every other route when a full cache stores a route it already holds', async () => {
    const routeCacheCapacity = 1_000;
    const providerType = createTestProviderType('refresh');
    const userId = `user-${providerType}`;
    const models = Array.from({ length: routeCacheCapacity }, (_, index) => `model-${index}`);
    let executeCount = 0;
    const registry = createProviderRegistryForTests(
      createProviderRegistryDbStub(() => {
        executeCount++;
        return Promise.resolve([{ provider: providerType, enabledModels: JSON.stringify(models) }]);
      }) as unknown as typeof getDb
    );
    const [oldestModel] = models;
    const lastModel = models[routeCacheCapacity - 1];
    for (const model of models.slice(0, -1)) {
      await registry.resolveProviderTypeForModel(model, userId);
    }

    // Both lookups miss before either stores: the first fills the cache, the second refreshes it.
    await Promise.all([
      registry.resolveProviderTypeForModel(lastModel, userId),
      registry.resolveProviderTypeForModel(lastModel, userId),
    ]);
    const lookupsBefore = executeCount;
    await registry.resolveProviderTypeForModel(oldestModel, userId);

    expect({ lookupsBefore, lookupsForOldest: executeCount - lookupsBefore }).toEqual({
      lookupsBefore: routeCacheCapacity + 1,
      lookupsForOldest: 0,
    });
  });
});
