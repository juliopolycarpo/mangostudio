import type { ProviderType } from '@mangostudio/shared/types';
import { setBounded } from '@mangostudio/shared/utils/bounded-map';

import { recordProviderCacheHit, recordProviderCacheMiss } from './provider-observability';

const DEFAULT_MAX_CACHE_ENTRIES = 128;

/**
 * Reuse long-lived SDK clients so upstream HTTP transports can keep warm
 * connections without changing provider request semantics. Hits and misses are
 * counted against `provider`.
 *
 * @example
 * const clients = createClientCache<Anthropic>('anthropic');
 * clients.getOrCreate(apiKey, () => new Anthropic({ apiKey }));
 */
export function createClientCache<T>(provider: ProviderType) {
  const clients = new Map<string, T>();

  return {
    getOrCreate(cacheKey: string, factory: () => T): T {
      const cachedClient = clients.get(cacheKey);
      if (cachedClient) {
        recordProviderCacheHit(provider, 'sdk-client');
        return cachedClient;
      }

      recordProviderCacheMiss(provider, 'sdk-client');

      const client = factory();
      setBounded(clients, cacheKey, client, DEFAULT_MAX_CACHE_ENTRIES);
      return client;
    },
    clear(): void {
      clients.clear();
    },
  };
}
