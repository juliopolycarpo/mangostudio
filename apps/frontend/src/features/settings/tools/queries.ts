/**
 * Tool settings query keys and options.
 */

import { queryOptions } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export const toolSettingsKeys = {
  all: ['tool-settings'] as const,
  list: () => [...toolSettingsKeys.all, 'list'] as const,
};

export function toolSettingsListQueryOptions() {
  return queryOptions({
    queryKey: toolSettingsKeys.list(),
    staleTime: 30_000,
    queryFn: () => unwrapApi(client.api.settings.tools.get()),
  });
}
