import { describe, expect, it } from 'bun:test';

import {
  withAbortTimeout,
  withPromiseTimeout,
  withProviderProbe,
} from '../../../../src/services/providers/core/probe-timeout';
import {
  getProviderObservabilityMetrics,
  resetProviderObservability,
} from '../../../../src/services/providers/core/provider-observability';

describe('provider probe timeout helpers', () => {
  it('returns the loader result before the timeout elapses', async () => {
    const result = await withAbortTimeout(() => Promise.resolve('ok'), 'probe timed out', 10);

    expect(result).toBe('ok');
  });

  it('rejects slow abort-aware probes with the timeout message', async () => {
    const result = withAbortTimeout(
      (signal) =>
        new Promise<string>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted upstream request')), {
            once: true,
          });
        }),
      'probe timed out',
      1
    );

    try {
      await result;
      throw new Error('Expected probe timeout rejection.');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('probe timed out');
    }
  });

  it('rejects slow promise-based probes with the timeout message', async () => {
    const result = withPromiseTimeout(
      () => new Promise<string>(() => undefined),
      'catalog timed out',
      1
    );

    try {
      await result;
      throw new Error('Expected catalog timeout rejection.');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('catalog timed out');
    }
  });

  it('counts a timed-out vendor probe against its provider and operation', async () => {
    resetProviderObservability();
    const probe = { provider: 'gemini', operation: 'healthcheck' } as const;

    await expect(
      withProviderProbe(
        { ...probe, message: 'vendor probe timed out', timeoutMs: 1 },
        (signal) =>
          new Promise<string>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          })
      )
    ).rejects.toThrow('vendor probe timed out');

    const [metrics] = getProviderObservabilityMetrics('probe-user').providers;
    expect(metrics?.provider).toBe('gemini');
    expect(metrics?.probeTimeouts).toContainEqual({ operation: 'healthcheck', timeoutCount: 1 });
  });

  it('counts nothing for a vendor probe that fails on its own', async () => {
    resetProviderObservability();

    await expect(
      withProviderProbe(
        { provider: 'gemini', operation: 'healthcheck', message: 'vendor probe timed out' },
        () => Promise.reject(new Error('invalid key'))
      )
    ).rejects.toThrow('invalid key');

    expect(getProviderObservabilityMetrics('probe-user').providers).toEqual([]);
  });
});
