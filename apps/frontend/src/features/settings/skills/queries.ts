/**
 * Skill settings query keys and options.
 */

import { queryOptions } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export const skillSettingsKeys = {
  all: ['skill-settings'] as const,
  list: () => [...skillSettingsKeys.all, 'list'] as const,
};

export function skillSettingsListQueryOptions() {
  return queryOptions({
    queryKey: skillSettingsKeys.list(),
    staleTime: 30_000,
    queryFn: () => unwrapApi(client.api.skills.get()),
  });
}
