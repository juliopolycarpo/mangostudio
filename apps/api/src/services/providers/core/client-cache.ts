import { setBounded } from '@mangostudio/shared/utils/bounded-map';

const DEFAULT_MAX_CACHE_ENTRIES = 128;

interface ClientCacheObserver {
  onHit?: () => void;
  onMiss?: () => void;
}

/**
 * Reuse long-lived SDK clients so upstream HTTP transports can keep warm
 * connections without changing provider request semantics.
 */
export function getOrCreateCachedClient<T>(
  cache: Map<string, T>,
  cacheKey: string,
  factory: () => T,
  observer: ClientCacheObserver = {}
): T {
  const cachedClient = cache.get(cacheKey);
  if (cachedClient) {
    observer.onHit?.();
    return cachedClient;
  }

  observer.onMiss?.();

  const client = factory();
  setBounded(cache, cacheKey, client, DEFAULT_MAX_CACHE_ENTRIES);
  return client;
}
