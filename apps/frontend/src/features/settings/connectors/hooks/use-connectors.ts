/**
 * Hook: connector list state and refresh.
 */

import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

import { withModelSwitched } from '../lib/model-switches';

export const connectorKeys = {
  status: ['connector-status'] as const,
};

export const connectorQueryOptions = () =>
  queryOptions({
    queryKey: connectorKeys.status,
    queryFn: () => unwrapApi(client.api.settings.connectors.get()),
  });

export function useConnectors() {
  const { data: connectorStatus, isPending, refetch } = useQuery(connectorQueryOptions());

  /** Reads the list again and returns it as it is now. */
  const reload = useCallback(async () => {
    const { data } = await refetch();
    return data?.connectors ?? [];
  }, [refetch]);

  const queryClient = useQueryClient();
  /** Puts a stored switch in the list read last, ahead of reading it again. */
  const recordModelSwitch = useCallback(
    (connectorId: string, modelId: string, enabled: boolean) => {
      queryClient.setQueryData(connectorQueryOptions().queryKey, (previous) =>
        previous
          ? {
              ...previous,
              connectors: previous.connectors.map((connector) =>
                connector.id === connectorId
                  ? {
                      ...connector,
                      enabledModels: withModelSwitched(connector.enabledModels, modelId, enabled),
                    }
                  : connector
              ),
            }
          : previous
      );
    },
    [queryClient]
  );

  return {
    connectorStatus,
    connectors: connectorStatus?.connectors ?? [],
    /** `ready` once a list was read; until then an empty `connectors` is not an answer. */
    status: connectorStatus ? 'ready' : isPending ? 'loading' : 'error',
    reload,
    recordModelSwitch,
  } as const;
}
