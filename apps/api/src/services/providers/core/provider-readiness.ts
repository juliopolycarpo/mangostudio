import type { ProviderType } from '@mangostudio/shared/types';

import type { ProviderHealthcheckRequest, ProviderWarmupRequest } from '../types';
import { getProvider } from './provider-registry';

export async function warmProviderForRequest(
  providerType: ProviderType,
  request: ProviderWarmupRequest
): Promise<void> {
  const provider = getProvider(providerType);
  if (!provider.warmup) {
    return;
  }

  try {
    await provider.warmup(request);
  } catch {
    // Warmup is a latency optimization only; runtime execution must still decide
    // whether the provider is actually usable when the real request is made.
  }
}

export async function healthcheckProviderConnection(
  providerType: ProviderType,
  request: ProviderHealthcheckRequest
): Promise<void> {
  const apiKey = request.apiKey.trim();
  if (!apiKey) throw new Error(`${providerType} healthcheck requires an API key.`);

  await getProvider(providerType).healthcheck({ ...request, apiKey });
}
