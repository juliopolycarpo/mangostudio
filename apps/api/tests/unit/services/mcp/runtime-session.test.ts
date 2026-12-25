import { afterEach, describe, expect, it } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { DEFAULT_MCP_TIMEOUT_MS } from '@mangostudio/shared/mcp';

import {
  connectMcpClient,
  requestDeadline,
  RUNTIME_MCP_CALL_GRACE_MS,
} from '../../../../src/services/mcp/runtime-session';
import type { McpServerRuntimeConfig } from '../../../../src/services/mcp/types';
import type { RuntimeClient } from '../../../../src/services/runtime-client/runtime-client';
import {
  RuntimeConnectionManager,
  setRuntimeConnectionManagerForTests,
} from '../../../../src/services/runtime-client/runtime-connection-manager';

const resolveLocalEnvironment = (userId: string) =>
  Promise.resolve({
    id: LOCAL_ENVIRONMENT_ID,
    userId,
    name: 'Local',
    transportKind: 'in-process' as const,
    config: {},
    enabled: true,
  });

describe('MCP request deadlines compose across the runtime boundary', () => {
  it('always gives the hub more time than the runtime applies to the same call', () => {
    for (const mcpTimeoutMs of [1, 1_000, 30_000, 600_000]) {
      expect(requestDeadline(mcpTimeoutMs)).toBeGreaterThan(mcpTimeoutMs);
    }
  });

  it('falls back to the runtime default plus the grace when the row sets none', () => {
    const expected = DEFAULT_MCP_TIMEOUT_MS + RUNTIME_MCP_CALL_GRACE_MS;
    expect(requestDeadline(null)).toBe(expected);
    expect(requestDeadline(undefined)).toBe(expected);
    // The default the hub assumes has to be the one the runtime actually
    // applies, or an unconfigured server times out on the wrong side.
    expect(requestDeadline(DEFAULT_MCP_TIMEOUT_MS)).toBe(expected);
  });

  it('keeps the grace positive, so the two deadlines can never coincide', () => {
    expect(RUNTIME_MCP_CALL_GRACE_MS).toBeGreaterThan(0);
  });
});

describe('closing an MCP session', () => {
  afterEach(() => setRuntimeConnectionManagerForTests(undefined));

  it.each([
    { options: undefined, disconnects: ['docs-id'] },
    // The id now names the session that took its place.
    { options: { sessionReplaced: true }, disconnects: [] },
  ])('sends the runtime $disconnects for close($options)', async ({ options, disconnects }) => {
    const sent: string[] = [];
    let listeners = 0;
    const listen = () => {
      listeners += 1;
      return () => {
        listeners -= 1;
      };
    };
    const client = {
      manifest: { features: {} },
      mcp: {
        connect: () => Promise.resolve({ capabilities: { tools: true } }),
        disconnect: ({ serverId }: { serverId: string }) => {
          sent.push(serverId);
          return Promise.resolve({ ok: true });
        },
      },
      onEvent: listen,
      onClose: listen,
    } as unknown as RuntimeClient;
    setRuntimeConnectionManagerForTests(
      new RuntimeConnectionManager({
        resolveEnvironment: resolveLocalEnvironment,
        connectors: {
          'in-process': () => Promise.resolve({ client, close: () => undefined }),
        },
      })
    );
    const config: McpServerRuntimeConfig = {
      id: 'docs-id',
      slug: 'docs',
      transport: 'stdio',
      command: 'docs-server',
      args: [],
      env: {},
      url: null,
      timeoutMs: null,
      secretSlot: 'primary',
      environmentId: LOCAL_ENVIRONMENT_ID,
    };
    const handle = await connectMcpClient(config, {
      userId: 'mcp-user',
      resolveSecretEnv: () => Promise.resolve({}),
    });
    expect(listeners, 'expected the open session to listen to the runtime').toBe(2);

    await handle.close(options);

    expect(sent).toEqual([...disconnects]);
    expect(listeners, `expected listeners after close: 0 | received: ${listeners}`).toBe(0);
  });
});

describe('a runtime that reports a lost session only in the failed call', () => {
  afterEach(() => setRuntimeConnectionManagerForTests(undefined));

  it.each([
    { mcpFailure: 'server_closed', losses: 1 },
    { mcpFailure: 'other', losses: 0 },
    { mcpFailure: 'timeout', losses: 0 },
  ])('ends the hub session $losses times for $mcpFailure', async ({ mcpFailure, losses }) => {
    const client = {
      manifest: { features: {} },
      mcp: {
        connect: () => Promise.resolve({ capabilities: { tools: true } }),
        callTool: () =>
          Promise.reject(
            new RemoteError(RESERVED_ERROR_CODES.INTERNAL, 'failed', {
              kind: 'mcp_call',
              mcpFailure,
            })
          ),
      },
      onEvent: () => () => undefined,
      onClose: () => () => undefined,
    } as unknown as RuntimeClient;
    setRuntimeConnectionManagerForTests(
      new RuntimeConnectionManager({
        resolveEnvironment: resolveLocalEnvironment,
        connectors: { 'in-process': () => Promise.resolve({ client, close: () => undefined }) },
      })
    );
    let lost = 0;
    const handle = await connectMcpClient(
      {
        id: 'docs-id',
        slug: 'docs',
        environmentId: LOCAL_ENVIRONMENT_ID,
      } as McpServerRuntimeConfig,
      {
        userId: 'mcp-user',
        resolveHeaders: () => Promise.resolve({}),
        onSessionClosed: () => {
          lost += 1;
        },
      }
    );

    await expect(handle.callTool('search', {})).rejects.toThrow('failed');

    expect(lost, `(${mcpFailure}): expected losses: ${losses} | received: ${lost}`).toBe(losses);
  });
});

describe('MCP status text when the environment cannot be reached', () => {
  afterEach(() => setRuntimeConnectionManagerForTests(undefined));

  it('serves the fixed text, not the connect diagnostic', async () => {
    const manager = new RuntimeConnectionManager({
      resolveEnvironment: resolveLocalEnvironment,
      connectors: {
        'in-process': () =>
          Promise.reject(
            new RemoteError(RESERVED_ERROR_CODES.UNAVAILABLE, 'searched /home/alice/bin')
          ),
      },
    });
    setRuntimeConnectionManagerForTests(manager);
    // The connect fails at the first await, before any other field is read.
    const config = { slug: 'docs', environmentId: LOCAL_ENVIRONMENT_ID } as McpServerRuntimeConfig;

    const failure = await connectMcpClient(config, { userId: 'mcp-user' }).then(
      () => null,
      (error: unknown) => error
    );
    await manager.closeAll();

    const message = failure instanceof Error ? failure.message : String(failure);
    expect(
      message,
      `(MCP status): expected the fixed text without the hub path | received: ${message}`
    ).toBe(
      'MCP server "docs" runs on environment "local", which is unavailable: The environment could not be started.'
    );
  });
});
