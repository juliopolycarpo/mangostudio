/**
 * Hook: provider settings list and detail queries.
 */

import type {
  ProviderSettingsDescriptor,
  UpdateProviderRuntimeSettingsBody,
} from '@mangostudio/shared/provider-settings';
import type { ProviderType } from '@mangostudio/shared/types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useToast } from '@/components/ui/Toast';
import { useI18n } from '@/hooks/use-i18n';
import { resolveApiErrorMessage } from '@/lib/utils';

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

interface ProviderThinkingChange {
  readonly provider: ProviderType;
  readonly change: Pick<UpdateProviderRuntimeSettingsBody, 'thinkingEnabled' | 'reasoningEffort'>;
}

/**
 * Saves one thinking field from the composer. The cache takes the change at
 * once, because the chip and the next turn both read it. Saves run one at a
 * time, and the last one to finish refetches, which confirms the value or takes
 * a refused one back.
 *
 * // Usage: save({ provider: 'openai', change: { thinkingEnabled: false } });
 */
export function useSaveProviderThinking() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  const mutationKey = [...providerSettingsKeys.all, 'thinking'];

  return useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: ({ provider, change }: ProviderThinkingChange) =>
      updateProviderSettings(provider, change),
    onMutate: async ({ provider, change }) => {
      await queryClient.cancelQueries({ queryKey: providerSettingsKeys.all });
      const current = queryClient.getQueryData<ProviderSettingsDescriptor>(
        providerSettingsKeys.detail(provider)
      );
      if (!current) return;
      syncProviderSettingsCaches(queryClient, {
        ...current,
        settings: { ...current.settings, ...change },
      });
    },
    onError: (error) => toast(resolveApiErrorMessage(error, t.thinking.saveError), 'error'),
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      return queryClient.invalidateQueries({ queryKey: providerSettingsKeys.all });
    },
  });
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
