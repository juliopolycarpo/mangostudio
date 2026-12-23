/**
 * Hook: provider settings list and detail queries.
 */

import type {
  ProviderSettingsDescriptor,
  UpdateProviderRuntimeSettingsBody,
} from '@mangostudio/shared/provider-settings';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { updateProviderSettings } from '../api';
import {
  providerSettingsDetailQueryOptions,
  providerSettingsKeys,
  providerSettingsListQueryOptions,
} from '../queries';

function syncProviderSettingsCaches(
  queryClient: ReturnType<typeof useQueryClient>,
  descriptor: ProviderSettingsDescriptor
) {
  queryClient.setQueryData(providerSettingsKeys.detail(descriptor.provider), descriptor);
  queryClient.setQueryData(
    providerSettingsKeys.list(),
    (current: { providers: ProviderSettingsDescriptor[] } | undefined) => {
      if (!current) return current;

      return {
        providers: current.providers.map((provider) =>
          provider.provider === descriptor.provider ? descriptor : provider
        ),
      };
    }
  );
}

export function useProviderSettingsList() {
  const { data, isLoading, error, refetch } = useQuery(providerSettingsListQueryOptions());
  return { providers: data?.providers ?? [], isLoading, error, refetch };
}

export function useProviderSettings(provider: string | null) {
  const { data, isLoading, error, refetch } = useQuery({
    ...providerSettingsDetailQueryOptions(provider ?? ''),
    enabled: !!provider,
  });

  return { descriptor: data ?? null, isLoading, error, refetch };
}

export function useUpdateProviderSettings(provider: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (body: UpdateProviderRuntimeSettingsBody) => updateProviderSettings(provider, body),
    onSuccess: (descriptor) => {
      syncProviderSettingsCaches(queryClient, descriptor);
    },
  });
}
