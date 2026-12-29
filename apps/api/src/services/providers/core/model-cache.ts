/**
 * Generic model-list cache factory.
 * Wraps a provider's listModels() call with TTL caching, deduplication of concurrent
 * fetches, and a fallback value for when the fetch fails.
 */
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import type { ModelInfo } from '../types';
import { isCredentialRejection } from './provider-credential-rejected';
import { ProviderApiKeyMissingError } from './secret-service';

/** How long a failed or incomplete listing is served before the next attempt. */
export const MODEL_LIST_RETRY_MS = 30_000;

/**
 * Thrown by a model fetcher that could not list everything but has something
 * to show. `withModelCache` serves `models` and, if `retrySoon`, lists again
 * after {@link MODEL_LIST_RETRY_MS} instead of the full TTL.
 */
export class IncompleteModelListError<T = ModelInfo> extends Error {
  constructor(
    readonly models: T[],
    /** The connectors whose list could not be read, whole or in part. */
    readonly failedConnectorIds: readonly string[] = [],
    /** False when only the user can mend it, as with a revoked key. */
    readonly retrySoon = true
  ) {
    super(`Model listing is incomplete: ${models.length} models available.`);
    this.name = 'IncompleteModelListError';
  }
}

/** A source of one listing and the connectors that would get the same answer from it. */
export interface ModelListSource {
  readonly connectorIds: readonly string[];
}

/** The sources of one provider's list, and the connectors that could not become one. */
export interface ModelListSources<S extends ModelListSource> {
  readonly sources: readonly S[];
  /** Counted as failed, so their earlier models stay and the list is read again soon. */
  readonly unreadConnectorIds?: readonly string[];
}

/** A model with the connectors that list it; none named means all of the provider's do. */
interface ListedModel {
  modelId: string;
  connectorIds?: string[];
}

function joinConnectorIds(
  earlier: readonly string[] | undefined,
  added: readonly string[]
): string[] {
  return [...new Set([...(earlier ?? []), ...added])];
}

/**
 * Lists several endpoints or connectors of one provider at the same time, so
 * one that hangs costs its own timeout and not that of the others. Returns the
 * models sorted by name, the first source winning a repeated id and every
 * source that lists it named in `connectorIds`. When a source fails,
 * `onFailure` says what to show for it and the result is thrown as an
 * {@link IncompleteModelListError}, as it also is when a connector is unread.
 */
export async function listModelsFromSources<S extends ModelListSource>(
  { sources, unreadConnectorIds = [] }: ModelListSources<S>,
  listSource: (source: S) => Promise<ModelInfo[]>,
  onFailure: (source: S, error: unknown) => ModelInfo[]
): Promise<ModelInfo[]> {
  const results = await Promise.allSettled(sources.map(listSource));
  const models = new Map<string, ModelInfo>();
  const failedConnectorIds = [...unreadConnectorIds];

  results.forEach((result, index) => {
    const source = sources[index] as S;
    if (result.status === 'rejected') failedConnectorIds.push(...source.connectorIds);
    const listed = result.status === 'fulfilled' ? result.value : onFailure(source, result.reason);
    for (const model of listed) {
      const first = models.get(model.modelId);
      const connectorIds = joinConnectorIds(first?.connectorIds, source.connectorIds);
      models.set(model.modelId, { ...(first ?? model), connectorIds });
    }
  });

  const sorted = Array.from(models.values()).sort((a, b) =>
    a.displayName.localeCompare(b.displayName)
  );
  const failures = results.filter((result) => result.status === 'rejected');
  if (unreadConnectorIds.length > 0 || failures.length > 0) {
    const retrySoon =
      unreadConnectorIds.length > 0 ||
      failures.some((failure) => !isCredentialRejection(failure.reason));
    throw new IncompleteModelListError(sorted, failedConnectorIds, retrySoon);
  }
  return sorted;
}

export interface ModelCacheOptions<T> {
  /** Time-to-live in milliseconds before the cache is considered stale. */
  ttl: number;
  /** Value returned when fetchFn throws and neither it nor an earlier listing has a model. */
  fallback: T[];
  /** Injected clock (useful in tests). */
  now?: () => number;
  /** Maximum number of user entries to keep. The entry written longest ago is evicted when exceeded. Default: 1000. */
  maxEntries?: number;
}

export interface CachedModelFetcher<T> {
  (userId: string): Promise<T[]>;
  invalidate(userId?: string): void;
  /** Whether the list last served to this user lacks something another try may bring. */
  isIncomplete(userId: string): boolean;
}

/**
 * Returns a cached-fetch function with TTL and concurrent-request deduplication.
 *
 * Usage:
 *   const listWithCache = withModelCache(
 *     (userId) => reallyFetchModels(userId),
 *     { ttl: 3_600_000, fallback: FALLBACK_MODELS }
 *   );
 *   const models = await listWithCache(userId);
 */
export function withModelCache<T extends ListedModel>(
  fetchFn: (userId: string) => Promise<T[]>,
  opts: ModelCacheOptions<T>
): CachedModelFetcher<T> {
  const now = opts.now ?? (() => Date.now());
  const maxEntries = opts.maxEntries ?? 1000;

  const cache = new Map<string, { value: T[]; expiresAt: number; incomplete: boolean }>();
  const inflight = new Map<string, Promise<T[]>>();

  // Migrated from ESLint
  const cachedFetch = async function cachedFetch(userId: string): Promise<T[]> {
    // Return cached value if still fresh
    const entry = cache.get(userId);
    if (entry && now() < entry.expiresAt) {
      return entry.value;
    }

    // Deduplicate concurrent calls for the same userId
    const existing = inflight.get(userId);
    if (existing) return existing;

    // The in-flight entry doubles as the invalidation token: `invalidate`
    // removes or replaces it, so a load that no longer owns the entry is stale.
    // `promise` is only read after an await or in a `.finally` callback, both
    // of which run after the assignment below.
    const load = async (): Promise<T[]> => {
      // A load invalidated mid-flight still answers its own caller, but must
      // not repopulate the shared cache with the pre-invalidation value.
      const store = (value: T[], ttl: number, incomplete: boolean): T[] => {
        if (inflight.get(userId) === promise) {
          setBounded(cache, userId, { value, expiresAt: now() + ttl, incomplete }, maxEntries);
        }
        return value;
      };

      try {
        return store(await fetchFn(userId), opts.ttl, false);
      } catch (error) {
        const stale = cache.get(userId)?.value;
        // Nothing failed when no key is configured, so there is nothing to retry.
        if (error instanceof ProviderApiKeyMissingError) {
          return store(stale ?? opts.fallback, 0, false);
        }
        const incomplete =
          error instanceof IncompleteModelListError
            ? (error as IncompleteModelListError<T>)
            : undefined;
        const models = mergeModels(
          incomplete?.models ?? [],
          stale ?? [],
          incomplete?.failedConnectorIds ?? []
        );
        const retrySoon = incomplete?.retrySoon ?? true;
        return store(
          models.length > 0 ? models : opts.fallback,
          retrySoon ? MODEL_LIST_RETRY_MS : opts.ttl,
          retrySoon
        );
      }
    };

    const promise: Promise<T[]> = load().finally(() => {
      // Only remove our own entry; a replacement loader may own the key now.
      if (inflight.get(userId) === promise) inflight.delete(userId);
    });

    inflight.set(userId, promise);
    return promise;
  };

  cachedFetch.isIncomplete = (userId: string): boolean => cache.get(userId)?.incomplete ?? false;

  cachedFetch.invalidate = (userId?: string): void => {
    if (userId) {
      cache.delete(userId);
      inflight.delete(userId);
      return;
    }

    cache.clear();
    inflight.clear();
  };

  return cachedFetch;
}

/**
 * Adds what only the earlier list has, because its source is the one that
 * failed: whole models, and the failed connectors of a model others still list.
 */
function mergeModels<T extends ListedModel>(
  models: T[],
  earlier: T[],
  failedConnectorIds: readonly string[]
): T[] {
  const earlierById = new Map(earlier.map((model) => [model.modelId, model]));
  const merged = models.map((model) => {
    const kept = earlierById
      .get(model.modelId)
      ?.connectorIds?.filter((id) => failedConnectorIds.includes(id));
    if (!kept?.length) return model;
    return { ...model, connectorIds: joinConnectorIds(model.connectorIds, kept) };
  });
  const listed = new Set(models.map((model) => model.modelId));
  return [...merged, ...earlier.filter((model) => !listed.has(model.modelId))];
}
