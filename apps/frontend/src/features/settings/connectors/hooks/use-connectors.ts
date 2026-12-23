/**
 * Hook: connector list state and refresh.
 */

import { queryOptions, useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

const connectorKeys = {
  status: ['connector-status'] as const,
};

export const connectorQueryOptions = () =>
  queryOptions({
    queryKey: connectorKeys.status,
    queryFn: () => unwrapApi(client.api.settings.connectors.get()),
  });

export function useConnectors() {
  const { data: connectorStatus, refetch } = useQuery(connectorQueryOptions());

  const reload = useCallback(async () => {
    await refetch();
  }, [refetch]);

  return { connectorStatus, connectors: connectorStatus?.connectors ?? [], reload };
}
