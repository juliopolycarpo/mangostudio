import type { ProviderProbeOperation } from '@mangostudio/shared/observability';
import type { ProviderType } from '@mangostudio/shared/types';

import { recordProviderProbeTimeout } from './provider-observability';

export const PROVIDER_PROBE_TIMEOUT_MS = 5_000;

export async function withAbortTimeout<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  timeoutMessage: string,
  timeoutMs = PROVIDER_PROBE_TIMEOUT_MS,
  onTimeout?: () => void
): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await loader(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      onTimeout?.();
      throw new Error(timeoutMessage, { cause: error });
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function withPromiseTimeout<T>(
  loader: () => Promise<T>,
  timeoutMessage: string,
  timeoutMs = PROVIDER_PROBE_TIMEOUT_MS,
  onTimeout?: () => void
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      loader(),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          onTimeout?.();
          reject(new Error(timeoutMessage));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * {@link withAbortTimeout} for a vendor probe: a timeout is also counted
 * against the provider, under the message it rejects with.
 *
 * @example
 * await withProviderProbe(
 *   { provider: 'openai', operation: 'healthcheck', message: 'OpenAI API validation timed out.' },
 *   (signal) => client.models.list({ signal })
 * );
 */
export function withProviderProbe<T>(
  probe: {
    provider: ProviderType;
    operation: ProviderProbeOperation;
    message: string;
    timeoutMs?: number;
  },
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const { provider, operation, message, timeoutMs } = probe;
  return withAbortTimeout(run, message, timeoutMs, () =>
    recordProviderProbeTimeout({ provider, operation, message })
  );
}
