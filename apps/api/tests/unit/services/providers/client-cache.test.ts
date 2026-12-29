import { describe, expect, it } from 'bun:test';

import { createClientCache } from '../../../../src/services/providers/core/client-cache';
import {
  getProviderObservabilityMetrics,
  resetProviderObservability,
} from '../../../../src/services/providers/core/provider-observability';

describe('createClientCache', () => {
  it('builds one client per key and counts hits and misses for its provider', () => {
    resetProviderObservability();
    const clients = createClientCache<{ key: string }>('gemini');

    const first = clients.getOrCreate('a', () => ({ key: 'a' }));

    expect(clients.getOrCreate('a', () => ({ key: 'rebuilt' }))).toBe(first);
    expect(clients.getOrCreate('b', () => ({ key: 'b' }))).toEqual({ key: 'b' });
    const [metrics] = getProviderObservabilityMetrics('client-cache-user').providers;
    expect(metrics?.provider).toBe('gemini');
    expect(metrics?.caches.find(({ cacheName }) => cacheName === 'sdk-client')).toMatchObject({
      hits: 1,
      misses: 2,
    });
  });

  it('builds a client again after clear', () => {
    const clients = createClientCache<{ key: string }>('gemini');
    const first = clients.getOrCreate('a', () => ({ key: 'a' }));

    clients.clear();

    expect(clients.getOrCreate('a', () => ({ key: 'a' }))).not.toBe(first);
  });
});
