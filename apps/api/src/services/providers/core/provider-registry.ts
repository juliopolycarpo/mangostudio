/**
 * In-memory provider registry.
 * Providers register themselves at startup; routes resolve them by type or model.
 */

import type { ProviderType } from '@mangostudio/shared/types';
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import { getDb } from '../../../db/database';
import { createDiagnosticLogger } from '../../../lib/logger';
import { parseStringArray } from '../../../utils/json';
import type { AIProvider } from '../types';
import { recordProviderCacheHit, recordProviderCacheMiss } from './provider-observability';

const PROVIDER_ROUTE_CACHE_TTL_MS = 60_000;
const MAX_PROVIDER_ROUTE_CACHE_ENTRIES = 1_000;
const registryLogger = createDiagnosticLogger('provider-registry');

interface CachedProviderRoute {
  readonly providerType: ProviderType;
  readonly expiresAt: number;
}

interface ProviderRegistry {
  invalidateProviderRoutingCache(userId?: string): void;
  setProviderRegistryDbForTests(nextDbAccessor?: typeof getDb): void;
  registerProvider(provider: AIProvider): void;
  getProvider(type: ProviderType): AIProvider;
  listRegisteredProviderTypes(): ProviderType[];
  invalidateProviderModelCache(type: ProviderType, userId?: string): void;
  invalidateProviderRuntimeCache(type: ProviderType, userId?: string): void;
  clearRegistry(): void;
  listProvidersEnablingModel(modelName: string, userId: string): Promise<ProviderType[]>;
  resolveProviderTypeForModel(modelName: string, userId: string): Promise<ProviderType | undefined>;
  getProviderForModel(modelName: string, userId: string): Promise<AIProvider>;
}

function createProviderRouteCacheKey(userId: string, modelName: string): string {
  return `${userId}\u0000${modelName}`;
}

function getCachedProviderRoute(
  providerRouteCache: Map<string, CachedProviderRoute>,
  userId: string,
  modelName: string
): ProviderType | undefined {
  const cacheKey = createProviderRouteCacheKey(userId, modelName);
  const cachedRoute = providerRouteCache.get(cacheKey);
  if (!cachedRoute) {
    return undefined;
  }

  if (cachedRoute.expiresAt <= Date.now()) {
    providerRouteCache.delete(cacheKey);
    return undefined;
  }

  return cachedRoute.providerType;
}

function setCachedProviderRoute(
  providerRouteCache: Map<string, CachedProviderRoute>,
  userId: string,
  modelName: string,
  providerType: ProviderType
): void {
  setBounded(
    providerRouteCache,
    createProviderRouteCacheKey(userId, modelName),
    { providerType, expiresAt: Date.now() + PROVIDER_ROUTE_CACHE_TTL_MS },
    MAX_PROVIDER_ROUTE_CACHE_ENTRIES
  );
}

function createProviderRegistry(dbAccessor: typeof getDb = getDb): ProviderRegistry {
  const registry = new Map<ProviderType, AIProvider>();
  const providerRouteCache = new Map<string, CachedProviderRoute>();
  let getProviderRegistryDb = dbAccessor;

  return {
    invalidateProviderRoutingCache(userId?: string): void {
      if (!userId) {
        providerRouteCache.clear();
        return;
      }

      for (const cacheKey of providerRouteCache.keys()) {
        if (cacheKey.startsWith(`${userId}\u0000`)) {
          providerRouteCache.delete(cacheKey);
        }
      }
    },

    setProviderRegistryDbForTests(nextDbAccessor?: typeof getDb): void {
      getProviderRegistryDb = nextDbAccessor ?? getDb;
    },

    registerProvider(provider: AIProvider): void {
      registry.set(provider.providerType, provider);
    },

    getProvider(type: ProviderType): AIProvider {
      const provider = registry.get(type);
      if (!provider) {
        throw new Error(`AI provider '${type}' is not registered.`);
      }
      return provider;
    },

    listRegisteredProviderTypes(): ProviderType[] {
      return Array.from(registry.keys());
    },

    invalidateProviderModelCache(type: ProviderType, userId?: string): void {
      registry.get(type)?.invalidateModelCache?.(userId);
      this.invalidateProviderRoutingCache(userId);
    },

    invalidateProviderRuntimeCache(type: ProviderType, userId?: string): void {
      registry.get(type)?.invalidatePreparedRuntime?.(userId);
      this.invalidateProviderRoutingCache(userId);
    },

    clearRegistry(): void {
      registry.clear();
      providerRouteCache.clear();
    },

    async listProvidersEnablingModel(modelName: string, userId: string): Promise<ProviderType[]> {
      const rows = await getProviderRegistryDb()
        .selectFrom('secret_metadata')
        .select(['provider', 'enabledModels'])
        .where((eb) => eb.or([eb('userId', '=', userId), eb('userId', 'is', null)]))
        .execute();

      const providers = new Set<ProviderType>();
      for (const row of rows) {
        try {
          if (parseStringArray(row.enabledModels).includes(modelName)) {
            providers.add(row.provider as ProviderType);
          }
        } catch {
          registryLogger.warn('malformed_enabled_models', { provider: row.provider });
        }
      }
      return [...providers];
    },

    async resolveProviderTypeForModel(
      modelName: string,
      userId: string
    ): Promise<ProviderType | undefined> {
      const cachedProviderType = getCachedProviderRoute(providerRouteCache, userId, modelName);
      if (cachedProviderType) {
        recordProviderCacheHit(cachedProviderType, 'provider-route');
        return cachedProviderType;
      }

      const [providerType] = await this.listProvidersEnablingModel(modelName, userId);
      if (!providerType) return undefined;
      recordProviderCacheMiss(providerType, 'provider-route');
      setCachedProviderRoute(providerRouteCache, userId, modelName, providerType);
      return providerType;
    },

    async getProviderForModel(modelName: string, userId: string): Promise<AIProvider> {
      const providerType = await this.resolveProviderTypeForModel(modelName, userId);
      if (!providerType) {
        throw new Error(
          `[registry] No connector found for model "${modelName}". Configure a connector that includes this model.`
        );
      }
      return this.getProvider(providerType);
    },
  };
}

const providerRegistry = createProviderRegistry();

export function createProviderRegistryForTests(dbAccessor?: typeof getDb): ProviderRegistry {
  return createProviderRegistry(dbAccessor);
}

export function invalidateProviderRoutingCache(userId?: string): void {
  providerRegistry.invalidateProviderRoutingCache(userId);
}

/**
 * Registers an AI provider. Calling this again with the same type replaces
 * the existing registration (useful in tests).
 */
export function registerProvider(provider: AIProvider): void {
  providerRegistry.registerProvider(provider);
}

/**
 * Returns the registered provider for the given type.
 * Throws if the provider has not been registered.
 */
export function getProvider(type: ProviderType): AIProvider {
  return providerRegistry.getProvider(type);
}

/**
 * Returns the list of all currently registered provider types.
 */
export function listRegisteredProviderTypes(): ProviderType[] {
  return providerRegistry.listRegisteredProviderTypes();
}

/**
 * Clears the cached model listing for a single provider.
 */
export function invalidateProviderModelCache(type: ProviderType, userId?: string): void {
  providerRegistry.invalidateProviderModelCache(type, userId);
}

/**
 * Clears which connector and key each model of a provider runs on, for one user
 * or for all. Unlike {@link invalidateProviderModelCache} it keeps the model
 * listing, so the vendor is not asked again.
 */
export function invalidateProviderRuntimeCache(type: ProviderType, userId?: string): void {
  providerRegistry.invalidateProviderRuntimeCache(type, userId);
}

/**
 * Removes all registered providers. Intended for test isolation only.
 */
export function clearRegistry(): void {
  providerRegistry.clearRegistry();
}

/**
 * The providers with a connector that has the model switched on, read from the
 * connectors every time: a switch counts from the next turn.
 *
 * // Usage: const providers = await listProvidersEnablingModel('gpt-5.2', userId)
 */
export async function listProvidersEnablingModel(
  modelName: string,
  userId: string
): Promise<ProviderType[]> {
  return providerRegistry.listProvidersEnablingModel(modelName, userId);
}

/**
 * Names the provider a model belongs to, without requiring it to be runnable.
 *
 * Separate from {@link getProviderForModel} for a caller that wants the name
 * without the provider object.
 * // Usage: const provider = await resolveProviderTypeForModel('cursor/auto', userId)
 */
// matches the registry's async surface
export async function resolveProviderTypeForModel(
  modelName: string,
  userId: string
): Promise<ProviderType | undefined> {
  return providerRegistry.resolveProviderTypeForModel(modelName, userId);
}

/**
 * Resolves the provider responsible for a given model by looking up the
 * connector that has the model enabled in secret_metadata.
 */
// Migrated from ESLint
export async function getProviderForModel(modelName: string, userId: string): Promise<AIProvider> {
  return providerRegistry.getProviderForModel(modelName, userId);
}
