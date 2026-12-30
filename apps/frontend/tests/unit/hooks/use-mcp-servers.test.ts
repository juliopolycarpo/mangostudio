/**
 * Unit tests for MCP server query/mutation hooks: list fetch, mutation
 * requests, and cache invalidation of the server list, per-server tools,
 * and the shared tool-settings listing.
 */

import { describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type { McpServer } from '@mangostudio/shared/mcp';
import { useQueries, useQueryClient } from '@tanstack/react-query';

import { chatCapabilitiesQueryOptions } from '../../../src/features/chat/hooks/use-chat-capabilities';
import {
  useAddMcpServer,
  useApplyPortableMcpImport,
  useDeleteMcpServer,
  useMcpServers,
  useTestMcpServer,
  useUpdateMcpServer,
} from '../../../src/features/settings/mcp/hooks/use-mcp-servers';
import {
  mcpServerKeys,
  mcpServerPromptsQueryOptions,
  mcpServerResourcesQueryOptions,
} from '../../../src/features/settings/mcp/queries';
import { act, flushAsyncRender, renderHook, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const SERVER: McpServer = {
  id: 'srv-1',
  name: 'Everything',
  slug: 'everything',
  transport: 'stdio',
  environmentId: LOCAL_ENVIRONMENT_ID,
  command: 'bunx',
  args: [],
  env: {},
  secretEnvNames: [],
  url: null,
  headerNames: [],
  enabled: true,
  timeoutMs: null,
  status: 'disconnected',
  createdAt: 1,
  updatedAt: 1,
  revision: '"1"',
};

const CAPABILITIES_KEY: readonly unknown[] = chatCapabilitiesQueryOptions({
  chatId: 'chat-1',
}).queryKey;

describe('MCP server hooks', () => {
  const fetchScenario = installFetchScenario();

  it('useMcpServers returns the fetched server list', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', {
      body: { servers: [SERVER] },
    });

    const { result } = renderHook(() => useMcpServers());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.servers).toEqual([SERVER]);
  });

  it('useAddMcpServer refetches the rendered server list after invalidation', async () => {
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [] } });
    fetchScenario.respondWithJson('POST', '/api/mcp/servers', { status: 201, body: SERVER });

    const { result } = renderHook(() => {
      const query = useMcpServers();
      return { servers: query.servers, isLoading: query.isLoading, mutation: useAddMcpServer() };
    });

    // `servers` defaults to `[]` while loading, so gate on the initial fetch
    // actually resolving before re-registering the GET mock — otherwise the
    // reload response could race (and shadow) the initial one.
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.servers).toEqual([]);
    fetchScenario.respondWithJson('GET', '/api/mcp/servers', { body: { servers: [SERVER] } });

    await act(async () => {
      await result.current.mutation.mutateAsync({
        name: 'Everything',
        slug: 'everything',
        enabled: true,
        timeoutMs: null,
        transport: 'stdio',
        environmentId: LOCAL_ENVIRONMENT_ID,
        command: 'bunx',
        args: [],
        env: {},
      });
    });

    await waitFor(() => expect(result.current.servers).toEqual([SERVER]));
    // The query cache's capability-invalidation subscriber reacts on a
    // queued microtask behind the mutation settling — drain it here so it
    // does not fire, unwrapped in `act`, during the next test.
    await flushAsyncRender();
  });

  it('invalidates capability projections after applying a portable import', async () => {
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/portability/import/apply', {
      body: { added: 1, replaced: 0, copied: 0, skipped: 0, invalid: 0, results: [] },
    });

    const { result } = renderHook(() => ({
      mutation: useApplyPortableMcpImport(),
      queryClient: useQueryClient(),
    }));
    result.current.queryClient.setQueryData(mcpServerKeys.list(), { servers: [] });
    await act(async () => {
      await Promise.resolve();
    });
    result.current.queryClient.setQueryData(CAPABILITIES_KEY, { runtimeHash: 'cached' });

    await act(async () => {
      await result.current.mutation.mutateAsync({
        json: '{"mcpServers":{}}',
        previewToken: 'preview-token',
        decisions: [],
      });
    });

    // The query cache's capability-invalidation subscriber reacts on a
    // queued microtask behind the mutation settling, so the invalidation
    // flag lands a tick after `act` returns — `waitFor` gives it room.
    await waitFor(() =>
      expect(result.current.queryClient.getQueryState(CAPABILITIES_KEY)?.isInvalidated).toBe(true)
    );
  });

  it('connects the enabled servers an import wrote, and no other', async () => {
    const server = (id: string, enabled: boolean): McpServer => ({ ...SERVER, id, enabled });
    fetchScenario
      .respondWithJson('GET', '/api/mcp/servers', {
        body: { servers: [server('new', true), server('new-off', false), server('kept', true)] },
      })
      .respondWithJson('GET', '/api/mcp/servers/new/tools', { body: { tools: [] } })
      .respondWithJson('POST', '/api/mcp/servers/portability/import/apply', {
        body: {
          added: 2,
          replaced: 0,
          copied: 0,
          skipped: 1,
          invalid: 0,
          results: [
            { key: 'new', decision: 'add', serverId: 'new' },
            { key: 'new-off', decision: 'add', serverId: 'new-off' },
            { key: 'kept', decision: 'skip', serverId: 'kept' },
          ],
        },
      });
    const { result } = renderHook(() => useApplyPortableMcpImport());

    await act(async () => {
      await result.current.mutateAsync({ json: '{}', previewToken: 'token', decisions: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const toolReads = fetchScenario.fetchMock.mock.calls
      .map(([input]) => (input instanceof Request ? input.url : String(input)))
      .filter((url) => url.endsWith('/tools'))
      .map((url) => new URL(url, 'http://localhost').pathname);
    expect(toolReads).toEqual(['/api/mcp/servers/new/tools']);
  });

  /**
   * Servers that never answer: their reads stay open, and every other request goes to the
   * scenario. `openReads` holds the paths of the reads the page is waiting for.
   */
  function holdServerReads() {
    const respondFromScenario = fetchScenario.fetchMock.getMockImplementation();
    const openReads = new Set<string>();
    const releases = new Map<string, () => void>();
    let mostOpen = 0;
    fetchScenario.fetchMock.mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url, 'http://localhost').pathname;
      if (respondFromScenario && !/\/servers\/[^/]+\/(tools|prompts|resources)$/.test(path)) {
        return respondFromScenario(input, init);
      }
      openReads.add(path);
      mostOpen = Math.max(mostOpen, openReads.size);
      return new Promise((resolve) => {
        releases.set(path, () => {
          openReads.delete(path);
          resolve(Response.json({ tools: [], prompts: [], resources: [] }));
        });
      });
    });
    return {
      openReads,
      mostOpen: () => mostOpen,
      everOpened: releases,
      releaseOpen: () => {
        for (const path of [...openReads]) releases.get(path)?.();
      },
    };
  }

  it('leaves the browser free connections while it connects eight imported servers', async () => {
    const servers = Array.from({ length: 8 }, (_, index) => ({ ...SERVER, id: `slow-${index}` }));
    fetchScenario
      .respondWithJson('GET', '/api/mcp/servers', { body: { servers } })
      .respondWithJson('PUT', '/api/mcp/servers/slow-7', { body: servers[7] })
      .respondWithJson('POST', '/api/mcp/servers/portability/import/apply', {
        body: {
          added: 8,
          replaced: 0,
          copied: 0,
          skipped: 0,
          invalid: 0,
          results: servers.map(({ id }) => ({ key: id, decision: 'add', serverId: id })),
        },
      });
    const reads = holdServerReads();
    const { result } = renderHook(() => ({
      importServers: useApplyPortableMcpImport(),
      update: useUpdateMcpServer(),
    }));

    await act(async () => {
      await result.current.importServers.mutateAsync({
        json: '{}',
        previewToken: 'token',
        decisions: [],
      });
      // A save while the import still connects gets no connection of its own.
      await result.current.update.mutateAsync({ id: 'slow-7', body: { enabled: true } });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // A browser opens six connections per host.
    expect(reads.mostOpen()).toBe(4);

    await waitFor(() => {
      reads.releaseOpen();
      expect([...reads.everOpened.keys()].sort()).toEqual(
        servers.map(({ id }) => `/api/mcp/servers/${id}/tools`)
      );
      expect([...reads.openReads]).toEqual([]);
    });
    expect(reads.mostOpen()).toBe(4);
    await flushAsyncRender();
  });

  it('shares those connections with the prompts and resources of the chat menu', async () => {
    const reads = holdServerReads();
    const servers = ['a', 'b', 'c', 'd'];
    const { result } = renderHook(() =>
      useQueries({
        queries: servers.flatMap((id) => [
          mcpServerPromptsQueryOptions(id),
          mcpServerResourcesQueryOptions(id),
        ]),
      })
    );
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(reads.mostOpen()).toBe(4);

    await waitFor(() => {
      reads.releaseOpen();
      expect(result.current.map(({ status }) => status)).toEqual(
        servers.flatMap(() => ['success', 'success'] as const)
      );
    });
    expect(reads.mostOpen()).toBe(4);
  });

  it('useTestMcpServer posts to the test endpoint and invalidates the tools cache', async () => {
    fetchScenario.respondWithJson('POST', '/api/mcp/servers/srv-1/test', {
      body: {
        ok: true,
        status: 'connected',
        tools: [{ name: 'echo', description: '', inputSchema: {}, enabled: true }],
      },
    });

    const { result } = renderHook(() => ({
      mutation: useTestMcpServer(),
      queryClient: useQueryClient(),
    }));

    result.current.queryClient.setQueryData(mcpServerKeys.tools('srv-1'), { tools: [] });

    let response: unknown;
    await act(async () => {
      response = await result.current.mutation.mutateAsync('srv-1');
    });

    expect(response).toMatchObject({ ok: true, status: 'connected' });
    // The query cache's capability-invalidation subscriber reacts on a
    // queued microtask behind the mutation settling, so the invalidation
    // flag lands a tick after `act` returns — `waitFor` gives it room.
    await waitFor(() =>
      expect(
        result.current.queryClient.getQueryState(mcpServerKeys.tools('srv-1'))?.isInvalidated
      ).toBe(true)
    );
  });

  it('useDeleteMcpServer surfaces the typed API error message', async () => {
    fetchScenario.respondWithJson('DELETE', '/api/mcp/servers/srv-1', {
      status: 404,
      body: { error: 'Server not found.', code: 'NOT_FOUND' },
    });

    const { result } = renderHook(() => useDeleteMcpServer());

    // `expect(act(...)).rejects` never settles: the harness's `act` returns a
    // thenable bun's `expect().rejects` does not recognize as a promise, so
    // the assertion has to sit on the mutation call itself, inside `act`.
    await act(async () => {
      await expect(result.current.mutateAsync('srv-1')).rejects.toThrow('Server not found.');
      // `onSettled` invalidates the mcp server list even on failure, and the
      // query cache's capability-invalidation subscriber reacts on a queued
      // microtask behind that — a macrotask tick gives it room to run inside
      // `act` rather than after.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});
