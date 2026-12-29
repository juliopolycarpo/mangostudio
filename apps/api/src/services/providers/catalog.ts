/**
 * Unified model catalog service.
 * Aggregates models from all registered providers into a single catalog
 * with per-user caching and TTL-based refresh.
 */

import type { ModelCatalogResponse, ModelOption } from '@mangostudio/shared/catalog';
import { isDeprecatedProvider } from '@mangostudio/shared/provider-settings';
import type { ProviderType } from '@mangostudio/shared/types';
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import { parseStringArray } from '../../utils/json';
import { publishModelCatalogInvalidation } from '../realtime/settings-invalidation';
import { listAllSecretMetadata } from '../secret-store/metadata';
import { MODEL_LIST_RETRY_MS } from './core/model-cache';
import { PROVIDER_PROBE_TIMEOUT_MS, withPromiseTimeout } from './core/probe-timeout';
import {
  getProvider,
  invalidateProviderModelCache,
  invalidateProviderRuntimeCache,
  listRegisteredProviderTypes,
} from './core/provider-registry';
import { onConfigFileConnectorsChanged, ProviderApiKeyMissingError } from './core/secret-service';
import type { AIProvider, ModelInfo } from './types';

const TTL_MS = 60 * 60 * 1000; // 1 hour
// Longer than one endpoint's own probe timeout, so a provider with a hanging
// endpoint still gets to answer with the models of its other endpoints.
const PROVIDER_TIMEOUT_MS = PROVIDER_PROBE_TIMEOUT_MS + 1_000;
const MAX_CATALOG_ENTRIES = 1000;

interface UnifiedModelCatalogDeps {
  now?: () => number;
  /** Overrides listRegisteredProviderTypes (useful in tests). */
  listProviders?: () => ProviderType[];
  /** Overrides getProvider (useful in tests). */
  getProviderFn?: (type: ProviderType) => AIProvider;
  /**
   * Overrides listAllSecretMetadata (useful in tests).
   * Returns all connector rows across every provider for a user — used to
   * build the set of enabled model IDs in a single round-trip.
   */
  listAllSecretMetadataFn?: typeof listAllSecretMetadata;
  /**
   * Backing store for per-user snapshots (useful in tests that assert the
   * entry bound). Defaults to a private map.
   */
  snapshotStore?: Map<string, ModelCatalogResponse>;
}

function modelInfoToOption(m: ModelInfo): ModelOption {
  return {
    modelId: m.modelId,
    resourceName: m.modelId,
    displayName: m.displayName,
    description: m.description,
    supportedActions: [],
    provider: m.provider,
    capabilities: m.capabilities,
    inputTokenLimit: m.inputTokenLimit,
    connectorIds: m.connectorIds,
  };
}

function createEmptySnapshot(): ModelCatalogResponse {
  return {
    configured: false,
    status: 'idle',
    allModels: [],
    textModels: [],
    imageModels: [],
    discoveredTextModels: [],
    discoveredImageModels: [],
  };
}

interface UnifiedModelCatalogService {
  refresh(userId: string): Promise<ModelCatalogResponse>;
  getUnifiedModelCatalog(userId: string): Promise<ModelCatalogResponse>;
  /** With `providers`, the entry of one of them, though another lists the same id first. */
  getCachedModelMetadata(
    userId: string,
    modelId: string,
    providers?: readonly ProviderType[]
  ):
    { providerType: ProviderType; capabilities: ModelInfo['capabilities'] | undefined } | undefined;
  getCachedModelCapabilities(
    userId: string,
    modelId: string
  ): ModelInfo['capabilities'] | undefined;
  invalidate(userId?: string): void;
  recalculate(userId?: string): void;
}

/**
 * Creates a unified model catalog service that aggregates models from all
 * registered AI providers.
 */
export function createUnifiedModelCatalogService(
  deps: UnifiedModelCatalogDeps = {}
): UnifiedModelCatalogService {
  const now = deps.now ?? (() => Date.now());
  const listProviders = deps.listProviders ?? listRegisteredProviderTypes;
  const getProviderFn = deps.getProviderFn ?? getProvider;
  const listAllSecretMetadataFn = deps.listAllSecretMetadataFn ?? listAllSecretMetadata;

  // Per-user cache: full discovered models (before filtering by enabled)
  const fullCatalogs = new Map<string, ModelOption[]>();
  const snapshots = deps.snapshotStore ?? new Map<string, ModelCatalogResponse>();
  const refreshPromises = new Map<string, Promise<ModelCatalogResponse>>();
  const dirtySnapshots = new Set<string>();
  // Users whose last refresh could not read a provider's whole list: which
  // providers, and the time to try again.
  const missed = new Map<string, { providers: ReadonlySet<ProviderType>; retryAt: number }>();

  // Invalidation generations. An operation captures `epoch` when it starts and
  // may only write cache state while no invalidation of its user happened since.
  // `invalidatedAt` is capped like the other maps; `evictedFloor` remembers the
  // newest evicted entry so a forgotten invalidation can only discard a write.
  let epoch = 0;
  let evictedFloor = 0;
  const invalidatedAt = new Map<string, number>();

  /** Without a user, marks everyone: the floor rejects every operation started so far. */
  function markInvalidated(userId?: string): void {
    if (userId === undefined) {
      evictedFloor = ++epoch;
      invalidatedAt.clear();
      return;
    }
    invalidatedAt.delete(userId);
    invalidatedAt.set(userId, ++epoch);
    if (invalidatedAt.size <= MAX_CATALOG_ENTRIES) return;
    const oldest = invalidatedAt.entries().next().value;
    if (!oldest) return;
    invalidatedAt.delete(oldest[0]);
    evictedFloor = Math.max(evictedFloor, oldest[1]);
  }

  function isCurrent(userId: string, startedAt: number): boolean {
    return startedAt >= evictedFloor && startedAt >= (invalidatedAt.get(userId) ?? 0);
  }

  /**
   * Single insertion point for snapshots so every path respects the entry cap.
   * Eviction follows the last write, so a user refreshed regularly outlives
   * users seen once. Reads do not reorder: an active user is rewritten at
   * least once per TTL by the stale refresh, which keeps it recent enough.
   */
  function storeSnapshot(userId: string, snapshot: ModelCatalogResponse): void {
    setBounded(snapshots, userId, snapshot, MAX_CATALOG_ENTRIES);
  }

  function getSnapshot(userId: string): ModelCatalogResponse {
    const existing = snapshots.get(userId);
    if (existing) return existing;
    const fresh = createEmptySnapshot();
    storeSnapshot(userId, fresh);
    return fresh;
  }

  function isStale(userId: string): boolean {
    const snap = getSnapshot(userId);
    const full = fullCatalogs.get(userId);
    if (!full || full.length === 0) return true;
    if (!snap.lastSyncedAt) return true;
    if (now() >= (missed.get(userId)?.retryAt ?? Number.POSITIVE_INFINITY)) return true;
    return now() - snap.lastSyncedAt > TTL_MS;
  }

  /**
   * Collects the model IDs enabled across all connectors for a user, each with
   * the providers whose connectors enable it.
   * Uses a single DB round-trip across all providers so that image-only
   * providers (e.g. DALL-E via OpenAI) are included alongside text providers.
   */
  async function getEnabledModels(userId: string): Promise<Map<string, Set<ProviderType>>> {
    const enabled = new Map<string, Set<ProviderType>>();
    const connectors = await listAllSecretMetadataFn(userId);
    for (const c of connectors) {
      try {
        for (const modelId of parseStringArray(c.enabledModels)) {
          const providers = enabled.get(modelId) ?? new Set();
          enabled.set(modelId, providers.add(c.provider as ProviderType));
        }
      } catch {
        // Ignore parse errors
      }
    }
    return enabled;
  }

  /**
   * Enabled models their own provider no longer lists. Without them a chat on a
   * retired model would move to another one, maybe of another provider, with
   * nothing said; kept, the vendor either still serves it or says why not.
   * A provider whose list could not be read keeps them too: it may well answer
   * the send. One that lists nothing otherwise, as after a rejected sign-in,
   * has no working connector and keeps nothing.
   */
  function describeUnlistedModels(
    enabled: ReadonlyMap<string, ReadonlySet<ProviderType>>,
    fullCatalog: readonly ModelOption[],
    unreadProviders: ReadonlySet<ProviderType>
  ): ModelOption[] {
    const listedBy = new Map<ProviderType, Set<string>>();
    for (const { provider, modelId } of fullCatalog) {
      if (!provider) continue;
      listedBy.set(provider, (listedBy.get(provider) ?? new Set()).add(modelId));
    }

    const unlisted: ModelOption[] = [];
    for (const [modelId, providers] of enabled) {
      if ([...providers].some((provider) => listedBy.get(provider)?.has(modelId))) continue;
      const owner = [...providers].find(
        (provider) => listedBy.has(provider) || unreadProviders.has(provider)
      );
      const info = owner && getProviderFn(owner).describeUnlistedModel?.(modelId);
      if (info) unlisted.push(modelInfoToOption(info));
    }
    return unlisted;
  }

  interface RecalculateOptions {
    /**
     * A refresh's own result. Without it, the user's cached one is read after the
     * metadata await.
     */
    listing?: { catalog: ModelOption[]; unreadProviders: ReadonlySet<ProviderType> };
    /** Stamp the snapshot as freshly synced, after the metadata read completes. */
    markSynced?: boolean;
  }

  /**
   * Rebuilds a user's snapshot from the enabled-model metadata and returns it.
   * The result is cached only when no invalidation of the user happened since
   * `startedAt`; a superseded operation still returns its own result.
   */
  async function recalculateSnapshot(
    userId: string,
    startedAt: number,
    options: RecalculateOptions = {}
  ): Promise<ModelCatalogResponse> {
    const enabled = await getEnabledModels(userId);
    const fullCatalog = options.listing?.catalog ?? fullCatalogs.get(userId) ?? [];
    const unreadProviders =
      options.listing?.unreadProviders ?? missed.get(userId)?.providers ?? new Set<ProviderType>();
    const snap = snapshots.get(userId) ?? createEmptySnapshot();

    // Last, so that a turn without a chosen model does not start on one. An
    // unlisted model replaces its namesake of a provider it is not enabled for.
    const unlisted = describeUnlistedModels(enabled, fullCatalog, unreadProviders);
    const unlistedIds = new Set(unlisted.map((m) => m.modelId));
    const allModels = [...fullCatalog.filter((m) => !unlistedIds.has(m.modelId)), ...unlisted];
    // By provider too: another one can list the same id with the model switched off.
    const enabledModels = allModels.filter(
      (m) => m.provider !== undefined && enabled.get(m.modelId)?.has(m.provider)
    );

    const next: ModelCatalogResponse = {
      ...snap,
      configured: true,
      status: 'ready',
      lastSyncedAt: options.markSynced ? now() : snap.lastSyncedAt,
      incomplete: unreadProviders.size > 0,
      allModels,
      discoveredTextModels: fullCatalog.filter((m) => m.capabilities?.text),
      discoveredImageModels: fullCatalog.filter((m) => m.capabilities?.image),
      textModels: enabledModels.filter((m) => m.capabilities?.text),
      imageModels: enabledModels.filter((m) => m.capabilities?.image),
    };
    if (!isCurrent(userId, startedAt)) return next;

    storeSnapshot(userId, next);
    dirtySnapshots.delete(userId);
    return next;
  }

  function getCachedModel(
    userId: string,
    modelId: string,
    providers?: readonly ProviderType[]
  ): ModelOption | undefined {
    const matches = (model: ModelOption) =>
      model.modelId === modelId &&
      (!providers || (model.provider !== undefined && providers.includes(model.provider)));
    // The snapshot first: it alone knows the models a provider no longer lists.
    return (
      snapshots.get(userId)?.allModels.find(matches) ?? fullCatalogs.get(userId)?.find(matches)
    );
  }

  // Migrated from ESLint
  async function refreshCatalog(userId: string): Promise<ModelCatalogResponse> {
    const inflight = refreshPromises.get(userId);
    if (inflight) return inflight;

    const startedAt = epoch;
    const run = async (): Promise<ModelCatalogResponse> => {
      try {
        // Deprecated providers stay registered but advertise nothing: a chat
        // still carrying one of their model ids must resolve to a named
        // refusal, and a model selector that still offered them would keep
        // producing chats that can only be refused.
        const providerTypes = listProviders().filter((pt) => !isDeprecatedProvider(pt));

        const unreadProviders = new Set<ProviderType>();
        const results = await Promise.allSettled(
          // Migrated from ESLint
          providerTypes.map(async (pt) => {
            const provider = getProviderFn(pt);
            const models = await withPromiseTimeout(
              () => provider.listModels(userId),
              `Provider ${pt} timed out`,
              PROVIDER_TIMEOUT_MS
            );
            if (provider.isModelListIncomplete?.(userId)) unreadProviders.add(pt);
            return models;
          })
        );

        const previousModels = fullCatalogs.get(userId) ?? [];
        const allModels = results.flatMap((result, index) => {
          if (result.status === 'fulfilled') return result.value.map(modelInfoToOption);
          // No connector: the provider has nothing to offer and nothing to retry.
          if (result.reason instanceof ProviderApiKeyMissingError) return [];
          const providerType = providerTypes[index] as ProviderType;
          unreadProviders.add(providerType);
          return previousModels.filter((model) => model.provider === providerType);
        });

        if (isCurrent(userId, startedAt)) {
          setBounded(fullCatalogs, userId, allModels, MAX_CATALOG_ENTRIES);
          if (unreadProviders.size > 0) {
            const retryAt = now() + MODEL_LIST_RETRY_MS;
            setBounded(
              missed,
              userId,
              { providers: unreadProviders, retryAt },
              MAX_CATALOG_ENTRIES
            );
          } else {
            missed.delete(userId);
          }
        }
        return await recalculateSnapshot(userId, startedAt, {
          listing: { catalog: allModels, unreadProviders },
          markSynced: true,
        });
      } catch (error) {
        const cachedSnapshot = snapshots.get(userId);
        const cachedCatalog = fullCatalogs.get(userId);
        if (cachedSnapshot && cachedCatalog && cachedCatalog.length > 0) {
          return cachedSnapshot;
        }

        const message = error instanceof Error ? error.message : 'Unknown catalog refresh error.';
        const snap: ModelCatalogResponse = {
          ...createEmptySnapshot(),
          status: 'error',
          error: message,
        };
        if (isCurrent(userId, startedAt)) storeSnapshot(userId, snap);
        return snap;
      }
    };

    // Release the in-flight slot only while it still holds this promise: an
    // invalidation or recalculation may have handed it to a newer refresh.
    const promise: Promise<ModelCatalogResponse> = run().finally(() => {
      if (refreshPromises.get(userId) === promise) refreshPromises.delete(userId);
    });

    refreshPromises.set(userId, promise);
    return promise;
  }

  function refreshInBackground(userId: string): void {
    if (!isStale(userId) || refreshPromises.has(userId)) {
      return;
    }

    void refreshCatalog(userId).catch(() => {
      // Background refresh should never block callers that already have a warm snapshot.
    });
  }

  return {
    /**
     * Refreshes the catalog by calling listModels() on every registered provider.
     * A provider with no connector is skipped; one that fails keeps the models it
     * had, and the catalog lists again after a short interval.
     */
    // Migrated from ESLint
    async refresh(userId: string): Promise<ModelCatalogResponse> {
      return refreshCatalog(userId);
    },

    /**
     * Returns the catalog, awaiting the first refresh when the cache is cold.
     * Warm snapshots stay in memory until connector state changes; stale provider
     * discovery refreshes in the background so request latency stays flat.
     */
    async getUnifiedModelCatalog(userId: string): Promise<ModelCatalogResponse> {
      const full = fullCatalogs.get(userId);
      if (!full || full.length === 0) {
        return refreshCatalog(userId);
      }

      let recalculated: ModelCatalogResponse | undefined;
      if (!snapshots.has(userId) || dirtySnapshots.has(userId)) {
        recalculated = await recalculateSnapshot(userId, epoch);
      }

      refreshInBackground(userId);
      return recalculated ?? getSnapshot(userId);
    },

    getCachedModelMetadata(
      userId: string,
      modelId: string,
      providers?: readonly ProviderType[]
    ):
      | { providerType: ProviderType; capabilities: ModelInfo['capabilities'] | undefined }
      | undefined {
      const cachedModel = getCachedModel(userId, modelId, providers);
      if (!cachedModel?.provider) {
        return undefined;
      }

      return {
        providerType: cachedModel.provider,
        capabilities: cachedModel.capabilities,
      };
    },

    getCachedModelCapabilities(
      userId: string,
      modelId: string
    ): ModelInfo['capabilities'] | undefined {
      return getCachedModel(userId, modelId)?.capabilities;
    },

    /**
     * Invalidates the cached catalog of a user, or of everyone, forcing a full
     * provider refresh on next access. Use this when a connector is added or removed so that the
     * provider model list is re-fetched. Also cancels any in-flight refresh so
     * the very next getUnifiedModelCatalog call starts a fresh one that sees the
     * new connector.
     */
    invalidate(userId?: string): void {
      markInvalidated(userId);
      if (userId === undefined) {
        for (const cache of [fullCatalogs, snapshots, missed, refreshPromises, dirtySnapshots]) {
          cache.clear();
        }
        return;
      }
      fullCatalogs.delete(userId);
      snapshots.delete(userId);
      missed.delete(userId);
      refreshPromises.delete(userId);
      dirtySnapshots.delete(userId);
    },

    /**
     * Recalculates the snapshot of a user, or of everyone, without discarding the
     * cached provider model list. Use this when only enabled models have changed (connector model
     * enable/disable) so the snapshot is recomputed from the DB without an
     * expensive full provider re-fetch.
     */
    recalculate(userId?: string): void {
      markInvalidated(userId);
      if (userId === undefined) {
        for (const knownUserId of snapshots.keys()) dirtySnapshots.add(knownUserId);
        refreshPromises.clear();
        return;
      }
      dirtySnapshots.add(userId);
      refreshPromises.delete(userId);
    },
  };
}

const unifiedCatalogService = createUnifiedModelCatalogService();

// Every user runs on the connectors of `config.toml`, so an edit there reaches
// all of them, like a shared connector added or removed in Settings.
onConfigFileConnectorsChanged((provider) => {
  invalidateProviderRuntimeCache(provider);
  // The listing names its connectors, so it has to be read again for the new set.
  invalidateProviderModelCache(provider);
  unifiedCatalogService.invalidate();
  publishModelCatalogInvalidation(undefined);
});

export const getUnifiedModelCatalog =
  unifiedCatalogService.getUnifiedModelCatalog.bind(unifiedCatalogService);
export const getCachedModelMetadata =
  unifiedCatalogService.getCachedModelMetadata.bind(unifiedCatalogService);
export const getCachedModelCapabilities =
  unifiedCatalogService.getCachedModelCapabilities.bind(unifiedCatalogService);
export const invalidateUnifiedCatalog =
  unifiedCatalogService.invalidate.bind(unifiedCatalogService);
export const recalculateUnifiedCatalog =
  unifiedCatalogService.recalculate.bind(unifiedCatalogService);
