import { queryOptions } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

const observabilityKeys = {
  all: ['observability'] as const,
  metrics: () => [...observabilityKeys.all, 'metrics'] as const,
  logs: () => [...observabilityKeys.all, 'logs'] as const,
};

export function observabilityMetricsQueryOptions() {
  return queryOptions({
    queryKey: observabilityKeys.metrics(),
    staleTime: 5_000,
    refetchInterval: 5_000,
    queryFn: () => unwrapApi(client.api.settings.metrics.get()),
  });
}

export function observabilityLogsQueryOptions() {
  return queryOptions({
    queryKey: observabilityKeys.logs(),
    staleTime: 5_000,
    refetchInterval: 5_000,
    queryFn: () => unwrapApi(client.api.settings.logs.get()),
  });
}
