/**
 * Generic model-list cache factory.
 * Wraps a provider's listModels() call with TTL caching, deduplication of concurrent
 * fetches, and a fallback value for when the fetch fails.
 */
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import type { ModelInfo } from '../types';
import { ProviderApiKeyMissingError } from './secret-service';

/** How long a failed or incomplete listing is served before the next attempt. */
export const MODEL_LIST_RETRY_MS = 30_000;

/**
 * Thrown by a model fetcher that could not list everything but has something
 * to show. `withModelCache` serves `models` and lists again after
 * {@link MODEL_LIST_RETRY_MS} instead of the full TTL.
 */
export class IncompleteModelListError<T = ModelInfo> extends Error {
  constructor(readonly models: T[]) {
    super(`Model listing is incomplete: ${models.length} models available.`);
    this.name = 'IncompleteModelListError';
  }
}

/**
 * Lists several endpoints or connectors of one provider at the same time, so
 * one that hangs costs its own timeout and not that of the others. Returns the
 * models sorted by name, the first source winning a repeated id. When a source
 * fails, `onFailure` says what to show for it and the result is thrown as an
 * {@link IncompleteModelListError}.
 */
export async function listModelsFromSources<S>(
  sources: readonly S[],
  listSource: (source: S) => Promise<ModelInfo[]>,
  onFailure: (source: S, error: unknown) => ModelInfo[]
): Promise<ModelInfo[]> {
  const results = await Promise.allSettled(sources.map(listSource));
  const models = new Map<string, ModelInfo>();
  let incomplete = false;

  results.forEach((result, index) => {
    if (result.status === 'rejected') incomplete = true;
    const listed =
      result.status === 'fulfilled' ? result.value : onFailure(sources[index] as S, result.reason);
    for (const model of listed) {
      if (!models.has(model.modelId)) models.set(model.modelId, model);
    }
  });

  const sorted = Array.from(models.values()).sort((a, b) =>
    a.displayName.localeCompare(b.displayName)
  );
  if (incomplete) throw new IncompleteModelListError(sorted);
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
  /** Whether the list last served to this user came from a failed or partial listing. */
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
export function withModelCache<T extends { modelId: string }>(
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
        const partial =
          error instanceof IncompleteModelListError
            ? (error as IncompleteModelListError<T>).models
            : [];
        const models = mergeModels(partial, stale ?? []);
        return store(models.length > 0 ? models : opts.fallback, MODEL_LIST_RETRY_MS, true);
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

/** Adds the models only the earlier list has: their source is the one that failed. */
function mergeModels<T extends { modelId: string }>(models: T[], earlier: T[]): T[] {
  const listed = new Set(models.map((model) => model.modelId));
  return [...models, ...earlier.filter((model) => !listed.has(model.modelId))];
}
