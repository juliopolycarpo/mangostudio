import { afterEach, describe, expect, it } from 'bun:test';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import {
  closeAllMcpClients,
  disposeMcpServer,
  failMcpServer,
  getMcpClient,
  getMcpRuntimeStatus,
  listMcpToolsCached,
  readFromMcpServer,
  setMcpClientConnectorForTest,
} from '../../../../src/services/mcp/connection-manager';
import type { ConnectMcpClientOptions } from '../../../../src/services/mcp/runtime-session';
import type { McpClientHandle, McpServerRuntimeConfig } from '../../../../src/services/mcp/types';
import { makeFakeMcpHandle } from '../../../support/fixtures/mcp/fake-handle';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';

function makeConfig(id: string): McpServerRuntimeConfig {
  return {
    id,
    slug: id,
    transport: 'stdio',
    command: 'bun',
    args: [],
    env: {},
    url: null,
    timeoutMs: null,
    secretSlot: 'primary',
    environmentId: LOCAL_ENVIRONMENT_ID,
  };
}

function makeHandle(onClose?: () => void): McpClientHandle {
  return makeFakeMcpHandle({
    close: () => {
      onClose?.();
      return Promise.resolve();
    },
  });
}

/**
 * Holds MCP sessions the way each environment's runtime does: one per server id,
 * where a later connect replaces the session and a disconnect names only the id.
 */
class FakeSessionRuntime {
  readonly #connects: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  readonly #sessions = new Map<string, number>();

  readonly connect = async (config: McpServerRuntimeConfig): Promise<McpClientHandle> => {
    const attempt = this.#connects.length;
    const settled = Promise.withResolvers<void>();
    this.#connects.push(settled);
    await settled.promise;
    const session = `${config.environmentId}/${config.id}`;
    this.#sessions.set(session, attempt);
    return makeFakeMcpHandle({
      close: (options) => {
        if (!options?.sessionReplaced) this.#sessions.delete(session);
        return Promise.resolve();
      },
    });
  };

  finishConnect(attempt: number): void {
    this.#connects[attempt]?.resolve();
  }

  refuseConnect(attempt: number): void {
    this.#connects[attempt]?.reject(new Error('refused'));
  }

  /** Every open session as `environment/server#attempt`. */
  openSessions(): string[] {
    return [...this.#sessions].map(([session, attempt]) => `${session}#${attempt}`);
  }
}

function expectOpenSessions(runtime: FakeSessionRuntime, expected: string[]): void {
  const received = runtime.openSessions();
  expect(
    received,
    `(MCP sessions): expected open: ${expected.join(', ') || 'none'} | received: ${received.join(', ') || 'none'}`
  ).toEqual(expected);
}

afterEach(async () => {
  setMcpClientConnectorForTest(null);
  await closeAllMcpClients();
});

describe('status changes', () => {
  /** What an open settings page would read each time it is told to look again. */
  function recordStatuses(userId: string, serverId: string): string[] {
    const statuses: string[] = [];
    const bus = installRecordingRealtimeBus();
    const publish = bus.publish.bind(bus);
    bus.publish = (publishedTo, message) => {
      publish(publishedTo, message);
      if (publishedTo !== userId) return;
      expect(message).toEqual({ type: 'invalidate', topic: 'settings', scopes: ['mcp'] });
      statuses.push(getMcpRuntimeStatus(userId, serverId).status);
    };
    return statuses;
  }

  afterEach(() => restoreRealtimeBus());

  it('tells the settings page about a connect, a lost session and a failure', async () => {
    const statuses = recordStatuses('user-1', 'server-1');
    let endSession: (() => void) | undefined;
    setMcpClientConnectorForTest((_config, options: ConnectMcpClientOptions) => {
      endSession = options.onSessionClosed;
      return Promise.resolve(makeHandle());
    });
    await getMcpClient('user-1', makeConfig('server-1'));
    endSession?.();
    setMcpClientConnectorForTest(() => Promise.reject(new Error('refused')));
    await getMcpClient('user-1', makeConfig('server-1')).catch(() => undefined);

    expect(statuses).toEqual(['connecting', 'connected', 'disconnected', 'connecting', 'error']);
  });

  it('says nothing about a connect whose server was edited meanwhile', async () => {
    const runtime = new FakeSessionRuntime();
    setMcpClientConnectorForTest(runtime.connect);
    const stale = getMcpClient('user-1', makeConfig('server-1'));
    await disposeMcpServer('user-1', 'server-1');
    const current = getMcpClient('user-1', makeConfig('server-1'));
    const statuses = recordStatuses('user-1', 'server-1');

    runtime.refuseConnect(0);
    await stale.catch(() => undefined);
    expect(statuses).toEqual([]);
    runtime.finishConnect(1);
    await current;
    expect(statuses).toEqual(['connected']);
  });

  it('keeps the cause of a failed check as the status, and connects again on use', async () => {
    let closed = 0;
    setMcpClientConnectorForTest(() =>
      Promise.resolve(
        makeHandle(() => {
          closed += 1;
        })
      )
    );
    await getMcpClient('user-1', makeConfig('server-1'));
    const statuses = recordStatuses('user-1', 'server-1');

    await failMcpServer('user-1', 'server-1', 'no answer in 10s');

    expect(closed).toBe(1);
    expect(statuses).toEqual(['error']);
    expect(getMcpRuntimeStatus('user-1', 'server-1')).toEqual({
      status: 'error',
      error: 'no answer in 10s',
    });
    await getMcpClient('user-1', makeConfig('server-1'));
    expect(getMcpRuntimeStatus('user-1', 'server-1').status).toBe('connected');
  });
});

describe('mcp connection manager', () => {
  it('shares one in-flight connect between concurrent callers', async () => {
    let connectCalls = 0;
    setMcpClientConnectorForTest(async () => {
      connectCalls += 1;
      await Bun.sleep(20);
      return makeHandle();
    });

    const config = makeConfig('server-1');
    const [first, second] = await Promise.all([
      getMcpClient('user-1', config),
      getMcpClient('user-1', config),
    ]);

    expect(connectCalls).toBe(1);
    expect(first).toBe(second);
    expect(getMcpRuntimeStatus('user-1', 'server-1')).toEqual({
      status: 'connected',
      error: undefined,
    });
  });

  it('reuses the connected handle on later calls', async () => {
    let connectCalls = 0;
    setMcpClientConnectorForTest(() => {
      connectCalls += 1;
      return Promise.resolve(makeHandle());
    });

    const config = makeConfig('server-1');
    const first = await getMcpClient('user-1', config);
    const second = await getMcpClient('user-1', config);

    expect(connectCalls).toBe(1);
    expect(first).toBe(second);
  });

  it('keeps connections separate per user', async () => {
    let connectCalls = 0;
    setMcpClientConnectorForTest(() => {
      connectCalls += 1;
      return Promise.resolve(makeHandle());
    });

    const config = makeConfig('server-1');
    const a = await getMcpClient('user-a', config);
    const b = await getMcpClient('user-b', config);

    expect(connectCalls).toBe(2);
    expect(a).not.toBe(b);
  });

  it('records connect failures and retries on next use', async () => {
    let connectCalls = 0;
    setMcpClientConnectorForTest(() => {
      connectCalls += 1;
      if (connectCalls === 1) return Promise.reject(new Error('refused'));
      return Promise.resolve(makeHandle());
    });

    const config = makeConfig('server-1');
    await expect(getMcpClient('user-1', config)).rejects.toThrow('refused');
    expect(getMcpRuntimeStatus('user-1', 'server-1')).toEqual({
      status: 'error',
      error: 'refused',
    });

    await getMcpClient('user-1', config);
    expect(connectCalls).toBe(2);
    expect(getMcpRuntimeStatus('user-1', 'server-1').status).toBe('connected');
  });

  it('dispose closes the handle and the next use reconnects', async () => {
    let connectCalls = 0;
    let closed = 0;
    setMcpClientConnectorForTest(() => {
      connectCalls += 1;
      return Promise.resolve(makeHandle(() => closed++));
    });

    const config = makeConfig('server-1');
    await getMcpClient('user-1', config);
    await disposeMcpServer('user-1', 'server-1');

    expect(closed).toBe(1);
    expect(getMcpRuntimeStatus('user-1', 'server-1')).toEqual({ status: 'disconnected' });

    await getMcpClient('user-1', config);
    expect(connectCalls).toBe(2);
  });

  it('dispose during a connect closes the client once it lands', async () => {
    let closed = 0;
    setMcpClientConnectorForTest(async () => {
      await Bun.sleep(20);
      return makeHandle(() => closed++);
    });

    const config = makeConfig('server-1');
    const pending = getMcpClient('user-1', config);
    await disposeMcpServer('user-1', 'server-1');
    await pending;
    await Bun.sleep(0);

    expect(closed).toBe(1);
  });

  describe('a connect that lands after the server was edited', () => {
    it('leaves the session that replaced it open', async () => {
      const runtime = new FakeSessionRuntime();
      setMcpClientConnectorForTest(runtime.connect);
      const stale = getMcpClient('user-1', makeConfig('server-1'));
      await disposeMcpServer('user-1', 'server-1');
      const current = getMcpClient('user-1', makeConfig('server-1'));

      // Both sessions are up before the hub acts on the first answer.
      runtime.finishConnect(0);
      runtime.finishConnect(1);
      await Promise.all([stale, current]);
      await Bun.sleep(0);

      expectOpenSessions(runtime, ['local/server-1#1']);
    });

    it('is closed when the replacement failed to connect', async () => {
      const runtime = new FakeSessionRuntime();
      setMcpClientConnectorForTest(runtime.connect);
      const stale = getMcpClient('user-1', makeConfig('server-1'));
      await disposeMcpServer('user-1', 'server-1');
      const current = getMcpClient('user-1', makeConfig('server-1')).catch(() => 'refused');

      runtime.finishConnect(0);
      await stale;
      runtime.refuseConnect(1);
      expect(await current).toBe('refused');
      await Bun.sleep(0);

      expectOpenSessions(runtime, []);
    });

    it('is closed on its own machine when the server moved to another environment', async () => {
      const runtime = new FakeSessionRuntime();
      setMcpClientConnectorForTest(runtime.connect);
      const stale = getMcpClient('user-1', makeConfig('server-1'));
      await disposeMcpServer('user-1', 'server-1');
      const current = getMcpClient('user-1', {
        ...makeConfig('server-1'),
        environmentId: 'devbox',
      });

      runtime.finishConnect(1);
      await current;
      runtime.finishConnect(0);
      await stale;
      await Bun.sleep(0);

      expectOpenSessions(runtime, ['devbox/server-1#1']);
    });
  });

  it('a dropped session flips status to disconnected and reconnects on use', async () => {
    let connectCalls = 0;
    const sessionClosers: Array<() => void> = [];
    setMcpClientConnectorForTest(
      (_config: McpServerRuntimeConfig, options?: ConnectMcpClientOptions) => {
        connectCalls += 1;
        if (options?.onSessionClosed) sessionClosers.push(options.onSessionClosed);
        return Promise.resolve(makeHandle());
      }
    );

    const config = makeConfig('server-1');
    await getMcpClient('user-1', config);
    sessionClosers[0]?.();

    expect(getMcpRuntimeStatus('user-1', 'server-1').status).toBe('disconnected');

    await getMcpClient('user-1', config);
    expect(connectCalls).toBe(2);
    expect(getMcpRuntimeStatus('user-1', 'server-1').status).toBe('connected');
  });

  it('closeAllMcpClients closes every held connection', async () => {
    let closed = 0;
    setMcpClientConnectorForTest(() => Promise.resolve(makeHandle(() => closed++)));

    await getMcpClient('user-1', makeConfig('server-1'));
    await getMcpClient('user-2', makeConfig('server-2'));

    await closeAllMcpClients();

    expect(closed).toBe(2);
    expect(getMcpRuntimeStatus('user-1', 'server-1')).toEqual({ status: 'disconnected' });
    expect(getMcpRuntimeStatus('user-2', 'server-2')).toEqual({ status: 'disconnected' });
  });
});

describe('readFromMcpServer', () => {
  /** Every session's first read after the opening one loses the session. */
  function connectLosing(sessions: number): { connects: () => number } {
    let connects = 0;
    setMcpClientConnectorForTest(
      (_config: McpServerRuntimeConfig, options?: ConnectMcpClientOptions) => {
        connects += 1;
        const loses = connects <= sessions;
        return Promise.resolve({
          ...makeHandle(),
          listTools: () => {
            if (!loses) return Promise.resolve([]);
            options?.onSessionClosed?.();
            return Promise.reject(
              new RemoteError(RESERVED_ERROR_CODES.INTERNAL, 'Connection closed', {
                kind: 'mcp_call',
                mcpFailure: 'server_closed',
              })
            );
          },
        });
      }
    );
    return { connects: () => connects };
  }

  const list = (handle: McpClientHandle) => handle.listTools();

  it('repeats the read once when an open session turns out to be lost', async () => {
    const server = connectLosing(1);
    const config = makeConfig('server-1');
    await getMcpClient('user-1', config);

    expect(await readFromMcpServer('user-1', config, list)).toEqual([]);
    expect(server.connects()).toBe(2);
  });

  it('gives up when the new session is lost too', async () => {
    const server = connectLosing(Number.POSITIVE_INFINITY);
    const config = makeConfig('server-1');
    await getMcpClient('user-1', config);

    await expect(readFromMcpServer('user-1', config, list)).rejects.toThrow('Connection closed');
    expect(server.connects(), 'expected one repeat, then the failure').toBe(2);
  });

  it('does not repeat a read whose session it opened itself', async () => {
    const server = connectLosing(1);

    await expect(readFromMcpServer('user-1', makeConfig('server-1'), list)).rejects.toThrow(
      'Connection closed'
    );
    expect(server.connects()).toBe(1);
  });
});

describe('listMcpToolsCached', () => {
  const tool = { name: 'echo', description: '', inputSchema: { type: 'object' } };

  function makeListingHandle(onList: () => void): McpClientHandle {
    return {
      ...makeHandle(),
      listTools: () => {
        onList();
        return Promise.resolve([tool]);
      },
    };
  }

  it('lists once per session and serves subsequent reads from the cache', async () => {
    let listCalls = 0;
    setMcpClientConnectorForTest(() => Promise.resolve(makeListingHandle(() => listCalls++)));

    const config = makeConfig('server-1');
    expect(await listMcpToolsCached('user-1', config)).toEqual([tool]);
    expect(await listMcpToolsCached('user-1', config)).toEqual([tool]);
    expect(listCalls).toBe(1);
  });

  it('invalidates the cache on tools/list_changed and on session loss', async () => {
    let listCalls = 0;
    const listChangers: Array<() => void> = [];
    const sessionClosers: Array<() => void> = [];
    setMcpClientConnectorForTest(
      (_config: McpServerRuntimeConfig, options?: ConnectMcpClientOptions) => {
        if (options?.onToolListChanged) listChangers.push(options.onToolListChanged);
        if (options?.onSessionClosed) sessionClosers.push(options.onSessionClosed);
        return Promise.resolve(makeListingHandle(() => listCalls++));
      }
    );

    const config = makeConfig('server-1');
    await listMcpToolsCached('user-1', config);
    listChangers[0]?.();
    await listMcpToolsCached('user-1', config);
    expect(listCalls).toBe(2);

    sessionClosers[0]?.();
    await listMcpToolsCached('user-1', config);
    expect(listCalls).toBe(3);
  });

  it('does not cache a listing that tools/list_changed overtook', async () => {
    const oldListing = Promise.withResolvers<(typeof tool)[]>();
    const lateTool = { ...tool, name: 'registered_late' };
    const listings = [oldListing.promise, Promise.resolve([tool, lateTool])];
    let changeToolList: (() => void) | undefined;
    setMcpClientConnectorForTest(
      (_config: McpServerRuntimeConfig, options?: ConnectMcpClientOptions) => {
        changeToolList = options?.onToolListChanged;
        return Promise.resolve({
          ...makeHandle(),
          listTools: () => listings.shift() ?? Promise.reject(new Error('listed a third time')),
        });
      }
    );

    const config = makeConfig('server-1');
    await getMcpClient('user-1', config);
    const overtaken = listMcpToolsCached('user-1', config);
    await Promise.resolve();
    changeToolList?.();
    oldListing.resolve([tool]);
    await overtaken;

    const names = async () =>
      (await listMcpToolsCached('user-1', config)).map((listed) => listed.name);
    expect(await names()).toEqual([tool.name, 'registered_late']);
    expect(await names()).toEqual([tool.name, 'registered_late']);
  });

  it('drops the cache when the server is disposed', async () => {
    let listCalls = 0;
    setMcpClientConnectorForTest(() => Promise.resolve(makeListingHandle(() => listCalls++)));

    const config = makeConfig('server-1');
    await listMcpToolsCached('user-1', config);
    await disposeMcpServer('user-1', 'server-1');
    await listMcpToolsCached('user-1', config);

    expect(listCalls).toBe(2);
  });
});
