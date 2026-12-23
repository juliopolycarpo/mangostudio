/**
 * Provider settings query keys and options.
 */

import { queryOptions } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export const providerSettingsKeys = {
  all: ['provider-settings'] as const,
  list: () => [...providerSettingsKeys.all, 'list'] as const,
  detail: (provider: string) => [...providerSettingsKeys.all, 'detail', provider] as const,
};

export function providerSettingsListQueryOptions() {
  return queryOptions({
    queryKey: providerSettingsKeys.list(),
    staleTime: 30_000,
    queryFn: () => unwrapApi(client.api.settings.providers.get()),
  });
}

export function providerSettingsDetailQueryOptions(provider: string) {
  return queryOptions({
    queryKey: providerSettingsKeys.detail(provider),
    staleTime: 30_000,
    queryFn: () => unwrapApi(client.api.settings.providers({ provider }).get()),
  });
}
