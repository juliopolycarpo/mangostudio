/**
 * Hooks: MCP server list plus create/update/delete/test mutations.
 */

import type {
  AddMcpServerBody,
  ApplyMcpPortabilityImportBody,
  McpServer,
  UpdateMcpServerBody,
} from '@mangostudio/shared/mcp';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { toolSettingsKeys } from '@/features/settings/tools/queries';

import {
  addMcpServer,
  applyPortableMcpImport,
  deleteMcpServer,
  exportPortableMcpServers,
  previewPortableMcpImport,
  testMcpServer,
  updateMcpServer,
} from '../api';
import { mcpServerKeys, mcpServerListQueryOptions, mcpServerToolsQueryOptions } from '../queries';

export function useMcpServers() {
  const { data, isLoading, error, refetch } = useQuery(mcpServerListQueryOptions());
  return { servers: data?.servers ?? [], isLoading, error, refetch };
}

/**
 * Server changes ripple into the global tool registry (Settings → Tools shows
 * `mcp__<slug>__<tool>` entries), so every mutation also invalidates the
 * tool-settings listing.
 */
function useInvalidateMcpCaches() {
  const queryClient = useQueryClient();
  return async (serverId?: string) => {
    const invalidations: Promise<void>[] = [
      queryClient.invalidateQueries({ queryKey: mcpServerKeys.list() }),
      queryClient.invalidateQueries({ queryKey: toolSettingsKeys.all }),
    ];
    if (serverId) {
      invalidations.push(
        queryClient.invalidateQueries({ queryKey: mcpServerKeys.tools(serverId) })
      );
    }
    await Promise.all(invalidations);
  };
}

/**
 * Shows saved servers and connects the enabled ones, so each card says whether its server
 * works without a reload or a Test. The hub reports every change of state on the settings
 * topic; the read at the end is for a page whose socket is down.
 *
 * Everything that reads the tools waits for the one connect: a second read after a failure
 * would start the command again.
 */
function useConnectSavedMcpServers() {
  const queryClient = useQueryClient();

  const connect = async (serverId: string) => {
    const queryKey = mcpServerKeys.tools(serverId);
    // A read still open belongs to the configuration before the save.
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
    try {
      await queryClient.fetchQuery(mcpServerToolsQueryOptions(serverId));
      await queryClient.invalidateQueries({ queryKey: toolSettingsKeys.all });
    } catch {
      // The card shows the cause, which the hub keeps with the server's status.
      await queryClient.invalidateQueries({
        queryKey: toolSettingsKeys.all,
        refetchType: 'none',
      });
    }
    await queryClient.invalidateQueries({ queryKey: mcpServerKeys.list() });
  };

  return async (saved: readonly Pick<McpServer, 'id' | 'enabled'>[]) => {
    await queryClient.invalidateQueries({ queryKey: mcpServerKeys.list() });
    const enabled = saved.filter((server) => server.enabled);
    for (const server of enabled) void connect(server.id);
    // Nothing connects, but the tools of a server that was switched off leave the settings.
    if (enabled.length === 0) {
      await queryClient.invalidateQueries({ queryKey: toolSettingsKeys.all });
    }
  };
}

export function useAddMcpServer() {
  const connectSaved = useConnectSavedMcpServers();
  return useMutation({
    mutationFn: (body: AddMcpServerBody) => addMcpServer(body),
    onSuccess: (server) => connectSaved([server]),
  });
}

interface UpdateMcpServerInput {
  readonly id: string;
  readonly body: UpdateMcpServerBody;
  /** What the edit was made on. Omit it for a change to one field, which the hub merges. */
  readonly revision?: string;
}

export function useUpdateMcpServer() {
  const invalidate = useInvalidateMcpCaches();
  const connectSaved = useConnectSavedMcpServers();
  return useMutation({
    mutationFn: ({ id, body, revision }: UpdateMcpServerInput) =>
      updateMcpServer(id, body, revision),
    onSuccess: (server) => connectSaved([server]),
    // A refusal can mean that this tab has an old copy, so the form needs the new one.
    onError: () => invalidate(),
  });
}

export function useDeleteMcpServer() {
  const invalidate = useInvalidateMcpCaches();
  return useMutation({
    mutationFn: (id: string) => deleteMcpServer(id),
    onSuccess: () => invalidate(),
  });
}

export function useExportPortableMcpServers() {
  return useMutation({ mutationFn: exportPortableMcpServers });
}

export function usePreviewPortableMcpImport() {
  return useMutation({ mutationFn: previewPortableMcpImport });
}

export function useApplyPortableMcpImport() {
  const queryClient = useQueryClient();
  const connectSaved = useConnectSavedMcpServers();
  return useMutation({
    mutationFn: (body: ApplyMcpPortabilityImportBody) => applyPortableMcpImport(body),
    onSuccess: async ({ results }) => {
      const written = new Set(
        results.flatMap(({ decision, serverId }) => (decision === 'skip' ? [] : [serverId]))
      );
      // The answer has no `enabled`, and a server can be imported switched off.
      // The import is done, so a list that cannot be read is no reason to call it failed.
      await queryClient.invalidateQueries({ queryKey: mcpServerKeys.list(), refetchType: 'none' });
      const list = await queryClient.fetchQuery(mcpServerListQueryOptions()).catch(() => null);
      await connectSaved((list?.servers ?? []).filter((server) => written.has(server.id)));
    },
  });
}

/** Explicit probe: refreshes last-known status and the discovered tool list. */
export function useTestMcpServer() {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateMcpCaches();
  return useMutation({
    mutationFn: (id: string) => testMcpServer(id),
    onSettled: async (result, _error, id) => {
      if (result?.ok) return await invalidate(id);
      // Reading its tools would start a server that has just failed once more.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: mcpServerKeys.list() }),
        queryClient.invalidateQueries({ queryKey: toolSettingsKeys.all, refetchType: 'none' }),
        queryClient.invalidateQueries({ queryKey: mcpServerKeys.tools(id), refetchType: 'none' }),
      ]);
    },
  });
}
