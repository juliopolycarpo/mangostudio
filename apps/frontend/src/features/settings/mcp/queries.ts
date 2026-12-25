/**
 * MCP server query keys and options.
 */

import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { McpServerPromptsResponse, McpServerResourcesResponse } from '@mangostudio/shared/mcp';
import { queryOptions } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { createRequestQueue } from '@/lib/request-queue';
import { ApiError, unwrapApi } from '@/lib/utils';

export const mcpServerKeys = {
  all: ['mcp-servers'] as const,
  list: () => [...mcpServerKeys.all, 'list'] as const,
  tools: (serverId: string) => [...mcpServerKeys.all, 'tools', serverId] as const,
  resources: (serverId: string) => [...mcpServerKeys.all, 'resources', serverId] as const,
  prompts: (serverId: string) => [...mcpServerKeys.all, 'prompts', serverId] as const,
};

/**
 * Every read that can start a server goes through here. The hub answers it once the server
 * has connected or timed out, 30 s by default, so an import or the chat's MCP menu with
 * several slow servers would otherwise hold every connection the browser has.
 *
 * Four places, so that two servers can have both their listings open: the hub starts a
 * server once for reads that wait at the same time, and again for one that comes later.
 */
const serverReads = createRequestQueue(4);

/**
 * Sends one read of a server when {@link serverReads} has a place for it. No read is
 * repeated by itself (`retry: false`), because each try runs the server's command again.
 */
function readServer<T>(
  queryKey: readonly string[],
  read: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return serverReads.run(queryKey.join('/'), read, signal);
}

/** True for the capability-gated 404 the API answers with UNSUPPORTED. */
function isUnsupportedCapability(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { code?: string }).code === ERROR_CODES.UNSUPPORTED
  );
}

export function mcpServerListQueryOptions() {
  return queryOptions({
    queryKey: mcpServerKeys.list(),
    staleTime: 30_000,
    queryFn: () => unwrapApi(client.api.mcp.servers.get()),
  });
}

export function mcpServerToolsQueryOptions(serverId: string) {
  return queryOptions({
    queryKey: mcpServerKeys.tools(serverId),
    staleTime: 30_000,
    retry: false,
    // Without the signal: a connect waits for these tools after the page that lists them is gone.
    queryFn: () =>
      readServer(mcpServerKeys.tools(serverId), () =>
        unwrapApi(client.api.mcp.servers({ id: serverId }).tools.get())
      ),
  });
}

/** Resolves to `null` when the server does not advertise the resources capability. */
export function mcpServerResourcesQueryOptions(serverId: string) {
  return queryOptions({
    queryKey: mcpServerKeys.resources(serverId),
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) =>
      readServer(
        mcpServerKeys.resources(serverId),
        async (): Promise<McpServerResourcesResponse | null> => {
          const { data, error } = await client.api.mcp
            .servers({ id: serverId })
            .resources.get({ fetch: { signal } });
          if (error) {
            if (isUnsupportedCapability(error.value)) return null;
            throw new ApiError(error.value);
          }
          return data as McpServerResourcesResponse;
        },
        signal
      ),
  });
}

/** Resolves to `null` when the server does not advertise the prompts capability. */
export function mcpServerPromptsQueryOptions(serverId: string) {
  return queryOptions({
    queryKey: mcpServerKeys.prompts(serverId),
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) =>
      readServer(
        mcpServerKeys.prompts(serverId),
        async (): Promise<McpServerPromptsResponse | null> => {
          const { data, error } = await client.api.mcp
            .servers({ id: serverId })
            .prompts.get({ fetch: { signal } });
          if (error) {
            if (isUnsupportedCapability(error.value)) return null;
            throw new ApiError(error.value);
          }
          return data as McpServerPromptsResponse;
        },
        signal
      ),
  });
}
