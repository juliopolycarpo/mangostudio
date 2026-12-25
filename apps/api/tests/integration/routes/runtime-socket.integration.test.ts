import { afterEach, describe, expect, it } from 'bun:test';

import {
  CLOSE_CODES,
  RESERVED_ERROR_CODES,
  type Session,
  type SessionClosure,
} from '@mangostudio/protocol';
import { rejectionOf } from '@mangostudio/protocol/testing';
import { connectWebSocket, WEBSOCKET_SUBPROTOCOL } from '@mangostudio/protocol/ws';
import type { RuntimePairingIssue } from '@mangostudio/shared/environments';
import {
  RUNTIME_HEARTBEAT_TOPIC,
  type RuntimeCapabilityManifest,
  type RuntimeMethod,
  type RuntimeShellResult,
} from '@mangostudio/shared/runtime-contract';
import { RUNTIME_CONSENT_PRESETS } from '@mangostudio/shared/runtime-home';
import { Elysia } from 'elysia';
import { websocket } from 'elysia/websocket';

import { getDb } from '../../../src/db/database';
import { loadConfigForTest } from '../../../src/lib/config';
import { createRuntimePairingService } from '../../../src/modules/environments/application/runtime-pairing-service';
import { createRuntimeSocketRoutes } from '../../../src/modules/environments/http/runtime-socket-routes';
import { createEnvironmentRepository } from '../../../src/modules/environments/infrastructure/environment-repository';
import { createRuntimePairingRepository } from '../../../src/modules/environments/infrastructure/runtime-pairing-repository';
import { REALTIME_WEBSOCKET_OPTIONS } from '../../../src/modules/realtime/http/realtime-routes';
import { RuntimeConnectionManager } from '../../../src/services/runtime-client/runtime-connection-manager';
import { LEGACY_HELLO_1_0_1_CHUNKS } from '../../fixtures/legacy-hello-1-0-1';
import { insertTestUser } from '../../support/factories';
import { serveFakeRuntime } from '../../support/fake-runtime-host';
import { listenOnEphemeralPort } from '../../support/listen-ephemeral';
import {
  FakeRuntimeDefinition,
  fixedConsent,
  type TestHandler,
} from '../../support/runtime-fixture';
import { BASE_TEST_AUTH } from '../../support/setup/test-environment';
import { waitUntil } from '../../support/wait-until';

const TEST_USER = {
  id: 'runtime-socket-user',
  name: 'Runtime Socket User',
  email: 'runtime-socket@mangostudio.test',
};
const ENVIRONMENT_ID = 'workshop';

const MANIFEST: RuntimeCapabilityManifest = {
  platform: 'linux',
  arch: 'x64',
  pathStyle: 'posix',
  homeDir: '/home/runner',
  shells: ['bash'],
  git: { available: true, version: '2.44.0' },
  features: {
    tools: true,
    git: true,
    probing: false,
    mcp: false,
    library: false,
    checkpoints: true,
  },
};

/** The narrowest valid `shell.run` call; the marker in the reply is the point. */
const SHELL_CALL = {
  kind: 'bash',
  command: 'true',
  timeoutMs: 1_000,
  maxOutputBytes: 1_024,
} as const;

const dialed = new Set<DialedRuntime>();
const rawSockets = new Set<WebSocket>();
let stopServer: (() => void) | undefined;

afterEach(async () => {
  for (const runtime of dialed) runtime.close();
  dialed.clear();
  for (const socket of rawSockets) socket.close();
  rawSockets.clear();
  stopServer?.();
  stopServer = undefined;
  await getDb().deleteFrom('runtime_pairing_tokens').where('userId', '=', TEST_USER.id).execute();
  await getDb().deleteFrom('environments').where('userId', '=', TEST_USER.id).execute();
  await getDb().deleteFrom('user').where('id', '=', TEST_USER.id).execute();
});

interface StartHubOptions {
  readonly enabled?: boolean;
  /** Makes the `lastSeenAt` write fail, the way a transient DB error would. */
  readonly failMarkSeen?: boolean;
  /** Holds `adopt` open so a test can close the socket mid-adoption. */
  readonly gateAdopt?: Promise<void>;
  /**
   * Holds `adopt` open *before* it installs an entry, which is the window a
   * revocation can slip through: `disconnect` finds nothing to drop.
   */
  readonly gateAdoptStart?: Promise<void>;
  /** Shrinks the upgrade budget so one extra dial reaches the wall. */
  readonly upgradeLimit?: { readonly max: number; readonly windowMs: number };
}

async function startHub(options: StartHubOptions = {}) {
  await insertTestUser(TEST_USER);
  const environments = createEnvironmentRepository(getDb());
  await environments.create({
    id: ENVIRONMENT_ID,
    userId: TEST_USER.id,
    name: 'Workshop',
    transportKind: 'websocket',
    config: {},
    enabled: options.enabled ?? true,
  });

  const manager = new RuntimeConnectionManager({
    resolveEnvironment: (userId, environmentId) => environments.find(userId, environmentId),
    connectors: {},
  });
  const pairing = createRuntimePairingService({
    repository: createRuntimePairingRepository(getDb()),
    environments,
    manager,
    publish: () => undefined,
    publicUrl: () => 'https://hub.test',
  });
  const issued = await pairing.issue(TEST_USER.id, ENVIRONMENT_ID);

  // The runtime's handshake resolves as soon as the hub's `hello` arrives,
  // several turns before the manager has installed an entry. A test that asked
  // for the client on the next line would race the route and watch the hub try
  // to dial back instead, so it waits on the adoption itself.
  let adoptions = 0;
  const counted = manager.adopt.bind(manager);
  manager.adopt = async (userId, environmentId, open) => {
    const client = await counted(userId, environmentId, open);
    adoptions += 1;
    return client;
  };

  const gate = options.gateAdopt;
  if (gate) {
    const adopt = manager.adopt.bind(manager);
    manager.adopt = async (userId, environmentId, open) => {
      const client = await adopt(userId, environmentId, open);
      await gate;
      return client;
    };
  }

  const startGate = options.gateAdoptStart;
  if (startGate) {
    const adopt = manager.adopt.bind(manager);
    manager.adopt = async (userId, environmentId, open) => {
      await startGate;
      return await adopt(userId, environmentId, open);
    };
  }

  const app = new Elysia().use(websocket(REALTIME_WEBSOCKET_OPTIONS)).group('/api', (group) =>
    group.use(
      createRuntimeSocketRoutes({
        pairing: options.failMarkSeen
          ? { ...pairing, markSeen: () => Promise.reject(new Error('lastSeenAt write failed')) }
          : pairing,
        manager,
        hubVersion: () => 'hub-test',
        ...(options.upgradeLimit ? { upgradeLimit: options.upgradeLimit } : {}),
      })
    )
  );
  const port = await listenOnEphemeralPort(app);
  stopServer = () => {
    void app.server?.stop(true);
  };

  return {
    manager,
    pairing,
    environments,
    issued,
    url: `ws://127.0.0.1:${port}/api/runtime`,
    /** Resolves once the manager has finished adopting `count` connections. */
    whenAdopted: (count: number) =>
      waitUntil(
        () => adoptions >= count,
        `${count} adoption(s)`,
        undefined,
        () => `the manager finished ${adoptions}`
      ),
  };
}

interface DialedRuntime {
  readonly session: Session;
  readonly ready: Promise<unknown>;
  readonly closed: Promise<SessionClosure>;
  close(): void;
}

/**
 * The runtime half of the connection, built the way the `connect` subcommand
 * builds it: the SDK's dialer with a bearer credential on the upgrade, and a
 * runtime session over the port it returns.
 */
async function dialRuntime(
  url: string,
  token: string,
  handlers: Partial<Record<RuntimeMethod, TestHandler>> = {},
  headers: Record<string, string> = {}
): Promise<DialedRuntime> {
  const port = await connectWebSocket(url, {
    headers: { ...headers, authorization: `Bearer ${token}` },
  });
  const session = serveFakeRuntime(
    port,
    new FakeRuntimeDefinition({
      runtimeVersion: 'runtime-test',
      manifest: MANIFEST,
      consent: fixedConsent(RUNTIME_CONSENT_PRESETS.full, 'host'),
      handlers,
    })
  );
  const runtime: DialedRuntime = {
    session,
    // Attached here rather than at each call site: an unobserved rejection from
    // a refused credential would surface as an unhandled rejection instead of
    // the close code the test is about to read.
    ready: session.ready.catch(() => undefined),
    closed: new Promise<SessionClosure>((resolve) => session.onClose(resolve)),
    close() {
      dialed.delete(runtime);
      void session.close(CLOSE_CODES.RELEASED, 'test over');
    },
  };
  dialed.add(runtime);
  return runtime;
}

/** A socket that speaks no Mango: for the wire-level cases the SDK cannot express. */
async function openRawSocket(
  url: string,
  token: string,
  protocols: readonly string[] = []
): Promise<WebSocket> {
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
    ...(protocols.length > 0 ? { protocols } : {}),
  });
  rawSockets.add(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('close', (event) => reject(new Error(`closed ${event.code}`)), {
      once: true,
    });
  });
  return socket;
}

function closureOfSocket(socket: WebSocket): Promise<CloseEvent> {
  return new Promise<CloseEvent>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event as CloseEvent), { once: true });
  });
}

/**
 * A `shell.run` answer that is a real {@link RuntimeShellResult}, with the
 * marker in `stdout`.
 *
 * It cannot be an arbitrary object any more: the runtime session validates a
 * handler's result against the contract outside production, so a stub that
 * only carried a marker would be refused by the peer under test rather than
 * routed by the hub this test is about.
 */
function echoShellResult(marker: string): RuntimeShellResult {
  return {
    shell: 'bash',
    command: SHELL_CALL.command,
    exitCode: 0,
    signal: null,
    stdout: marker,
    stderr: '',
    truncated: false,
    termination: { kind: 'exited' },
    durationMs: 1,
  };
}

function echoHandlers(marker: string): Partial<Record<RuntimeMethod, TestHandler>> {
  return {
    'shell.run': () => echoShellResult(marker),
    'git.exec': (_params, context) =>
      new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      }),
  };
}

describe('runtime dial-in socket', () => {
  it('refuses an upgrade without a usable pairing token', async () => {
    const hub = await startHub();

    const missing = await dialRuntime(hub.url, '');
    const wrong = await dialRuntime(hub.url, 'mrt_nope.nothing');

    expect((await missing.closed).code).toBe(CLOSE_CODES.UNAUTHORIZED);
    expect((await wrong.closed).code).toBe(CLOSE_CODES.UNAUTHORIZED);
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).toBe('disconnected');
  });

  it('adopts a paired runtime and routes calls to it', async () => {
    const hub = await startHub();
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await runtime.ready;
    await hub.whenAdopted(1);

    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await client.shell.run(SHELL_CALL)).toEqual(echoShellResult('first'));
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID)).toMatchObject({
      state: 'connected',
      manifest: MANIFEST,
    });
  });

  it('selects the mango subprotocol only when the dialer offers it', async () => {
    // RFC 6455 forbids naming a subprotocol the dialer did not offer, and the
    // runtime that does not offer one is exactly the runtime that has to stay
    // connected long enough to be told its binary is too old.
    const hub = await startHub();

    const offered = await openRawSocket(hub.url, hub.issued.token, [WEBSOCKET_SUBPROTOCOL]);
    expect(offered.protocol).toBe(WEBSOCKET_SUBPROTOCOL);

    const bare = await openRawSocket(hub.url, hub.issued.token);
    expect(bare.protocol).toBe('');
  });

  it('refuses a disabled environment rather than adopting it', async () => {
    const hub = await startHub({ enabled: false });
    const runtime = await dialRuntime(hub.url, hub.issued.token);

    expect((await runtime.closed).code).toBe(CLOSE_CODES.FORBIDDEN);
  });

  it('closes a live socket when its token is revoked', async () => {
    const hub = await startHub();
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await runtime.ready;
    await hub.whenAdopted(1);
    await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);

    await hub.pairing.revoke(TEST_USER.id, ENVIRONMENT_ID);

    expect((await runtime.closed).code).toBe(CLOSE_CODES.RELEASED);
    const redial = await dialRuntime(hub.url, hub.issued.token);
    expect((await redial.closed).code).toBe(CLOSE_CODES.UNAUTHORIZED);
  });

  it('lets a second dial supersede the first and fails the loser typed', async () => {
    const hub = await startHub();
    const first = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await first.ready;
    await hub.whenAdopted(1);
    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    // Settled eagerly: the incumbent is closed the moment the second dial is
    // adopted, which is before an `await` further down could observe it.
    const pending = rejectionOf(client.git.exec({ args: ['status'], cwd: '/tmp' }));

    const second = await dialRuntime(hub.url, hub.issued.token, echoHandlers('second'));
    await second.ready;
    await hub.whenAdopted(2);

    expect((await first.closed).code).toBe(CLOSE_CODES.SUPERSEDED);
    expect(await pending).toMatchObject({ code: RESERVED_ERROR_CODES.UNAVAILABLE });

    const survivor = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await survivor.shell.run(SHELL_CALL)).toEqual(echoShellResult('second'));
  });

  it('never latches a dial-in environment, however many attempts it refused', async () => {
    const hub = await startHub();

    // Five failed connects is the cap that latches a hub-dialed transport. It
    // must not latch this one: the hub cannot dial, so a latch would be a state
    // no button and no redial could clear.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect(await rejectionOf(hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID))).toMatchObject({
        code: RESERVED_ERROR_CODES.UNAVAILABLE,
      });
    }
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).toBe('disconnected');

    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('late'));
    await runtime.ready;
    await hub.whenAdopted(1);

    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await client.shell.run(SHELL_CALL)).toEqual(echoShellResult('late'));
  });

  it('fails an in-flight call when the runtime disappears, then accepts a redial', async () => {
    const hub = await startHub();
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await runtime.ready;
    await hub.whenAdopted(1);
    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    const pending = rejectionOf(client.git.exec({ args: ['status'], cwd: '/tmp' }));

    runtime.close();
    expect(await pending).toMatchObject({ code: RESERVED_ERROR_CODES.UNAVAILABLE });

    const redial = await dialRuntime(hub.url, hub.issued.token, echoHandlers('second'));
    await redial.ready;
    await hub.whenAdopted(2);
    const reconnected = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await reconnected.shell.run(SHELL_CALL)).toEqual(echoShellResult('second'));
  });

  it('keeps an adopted connection when the lastSeenAt write fails', async () => {
    // `markSeen` is bookkeeping. Letting it share the adoption catch turned a
    // stale timestamp into a closed socket for a runtime that had already
    // handshaked and was ready to serve.
    const hub = await startHub({ failMarkSeen: true });
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await runtime.ready;
    await hub.whenAdopted(1);

    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await client.shell.run(SHELL_CALL)).toEqual(echoShellResult('first'));
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).toBe('connected');
  });

  it('releases a socket that closed while its adoption was still in flight', async () => {
    // The close handler runs before adoption finishes, so it sees a connection
    // the manager does not own yet and leaves it alone. Whoever finishes last
    // has to notice, or the card keeps advertising a runtime that hung up.
    const released = Promise.withResolvers<void>();
    const hub = await startHub({ gateAdopt: released.promise });
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await runtime.ready;

    runtime.close();
    await runtime.closed;
    // The close has to reach the server's handler before adoption resolves —
    // that ordering is the whole bug, and releasing the gate the moment the
    // client sees its own close event would sometimes test the other one.
    await Bun.sleep(50);
    released.resolve();
    // And the route has to finish adopting before the entry can be judged.
    await Bun.sleep(10);

    expect(await rejectionOf(hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID))).toMatchObject({
      code: RESERVED_ERROR_CODES.UNAVAILABLE,
    });
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).toBe('disconnected');
  });

  it('refuses an upgrade past the budget with a code the dialer can read', async () => {
    // Counted in the route rather than in the global HTTP hook: a 429 before
    // the upgrade reaches a dialing runtime as a socket that simply failed to
    // open, which it cannot tell from a hub that is down, so it would come back
    // on the wrong cadence.
    const hub = await startHub({ upgradeLimit: { max: 1, windowMs: 60_000 } });

    const first = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
    await first.ready;
    await hub.whenAdopted(1);
    const second = await dialRuntime(hub.url, hub.issued.token);

    expect((await second.closed).code).toBe(CLOSE_CODES.RATE_LIMITED);
  });

  it.each([
    [
      'the hop the proxy wrote, not the one the dialer claims',
      '192.0.2.1, 203.0.113.5',
      '192.0.2.2, 203.0.113.5',
    ],
    ['the IPv6 network, not the single address', '2001:db8:1:2::1', '2001:db8:1:2::2'],
  ])('counts upgrades by %s', async (_rule, firstHops, secondHops) => {
    loadConfigForTest({
      auth: { ...BASE_TEST_AUTH },
      security: { trustProxy: true, allowDirectLoopback: true, allowSignUp: true },
    });
    const hub = await startHub({ upgradeLimit: { max: 1, windowMs: 60_000 } });
    const dialAs = (hops: string) =>
      dialRuntime(hub.url, hub.issued.token, echoHandlers('first'), {
        'x-forwarded-for': hops,
      });

    const first = await dialAs(firstHops);
    await first.ready;
    await hub.whenAdopted(1);
    const second = await dialAs(secondHops);

    const outcome = await Promise.race([
      second.closed.then((closure) => closure.code),
      hub.whenAdopted(2).then(() => 'adopted'),
    ]);
    expect(
      outcome,
      `expected the second upgrade to close with: ${CLOSE_CODES.RATE_LIMITED} | received: ${outcome}`
    ).toBe(CLOSE_CODES.RATE_LIMITED);
  });

  it('names an unsupported protocol rather than blaming the environment', async () => {
    // A runtime on the previous wire offers no subprotocol and opens its
    // handshake with a frame this one cannot read. Both refusals reach the
    // route as "unavailable" from the manager, and the remediation is not the
    // same: enabling an environment cannot fix a binary that speaks a protocol
    // this hub does not.
    const hub = await startHub();
    const socket = await openRawSocket(hub.url, hub.issued.token);
    const closed = closureOfSocket(socket);

    for (const chunk of LEGACY_HELLO_1_0_1_CHUNKS) socket.send(chunk);

    expect((await closed).code).toBe(CLOSE_CODES.PROTOCOL_MISMATCH);
    // Refused, not merely unfinished: a hello nobody could read never became a
    // connection the card could advertise.
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).toBe('disconnected');
  });

  it('refuses a credential revoked while its adoption was in flight', async () => {
    // `verify` runs before the upgrade and a handshake takes long enough for a
    // revocation to land behind it. Revoking drops what the manager holds — but
    // in this window it holds nothing yet, so the disconnect it issues finds no
    // entry and, without a re-read after adoption, the socket goes on serving a
    // credential that no longer exists.
    const released = Promise.withResolvers<void>();
    const hub = await startHub({ gateAdoptStart: released.promise });
    const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));

    await hub.pairing.revoke(TEST_USER.id, ENVIRONMENT_ID);
    released.resolve();

    expect((await runtime.closed).code).toBe(CLOSE_CODES.UNAUTHORIZED);
    expect(hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID).state).not.toBe('connected');
  });

  it.each([
    ['0.1.1', true],
    ['dev', false],
  ] as const)(
    'reports remote runtime release drift for hub %s as %s',
    async (hubVersion, drift) => {
      const previousVersion = process.env.VERSION;
      process.env.VERSION = hubVersion;
      try {
        const hub = await startHub();
        const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
        await runtime.ready;
        await hub.whenAdopted(1);
        await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);

        const status = hub.manager.getStatus(TEST_USER.id, ENVIRONMENT_ID);
        expect(status.runtimeVersion).toBe('runtime-test');
        expect(status.runtimeVersionDrift).toBe(drift);
      } finally {
        if (previousVersion === undefined) delete process.env.VERSION;
        else process.env.VERSION = previousVersion;
      }
    }
  );

  it('applies the same root payload cap the realtime socket gets', async () => {
    // One `websocket` option object on the root instance covers both families.
    // Asserted here as well as on `/api/ws` because the two routes are
    // registered by different modules and only the shared root ties them
    // together — a per-route transport config would leave this one uncapped.
    const hub = await startHub();
    const socket = await openRawSocket(hub.url, hub.issued.token, [WEBSOCKET_SUBPROTOCOL]);
    const closed = closureOfSocket(socket);

    // Text frames are a protocol error on this socket (binary chunks only), so
    // an oversized string would close with PROTOCOL_ERROR even if the payload
    // cap were gone. A binary message larger than the cap is legal framing and
    // only the transport should refuse it.
    socket.send(new Uint8Array(REALTIME_WEBSOCKET_OPTIONS.maxPayloadLength + 1));

    const close = await closed;
    expect(close.code).not.toBe(1000);
    expect(close.code).not.toBe(CLOSE_CODES.PROTOCOL_ERROR);
  });

  it('carries the pre-upgrade credential decision into the opened socket', async () => {
    // The credential is read from the request headers in a `derive` that runs
    // before the upgrade, and the `open` handler acts on what it found. That
    // hand-off is the part an Elysia context-model change moves, and it is
    // asserted through public frames rather than through `ws.data`: a wrong
    // credential closes with UNAUTHORIZED, a right one reaches a working
    // method call, and a query string on the URL changes neither.
    const hub = await startHub();

    const wrong = await dialRuntime(`${hub.url}?environmentId=workshop`, 'mrt_nope.nothing');
    expect((await wrong.closed).code).toBe(CLOSE_CODES.UNAUTHORIZED);

    const right = await dialRuntime(
      `${hub.url}?environmentId=someone-else&environmentId=again`,
      hub.issued.token,
      echoHandlers('queried')
    );
    await right.ready;
    await hub.whenAdopted(1);

    // The environment came from the verified token, never from the URL — a
    // route that started trusting the query would bind to `someone-else`.
    const client = await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
    expect(await client.shell.run(SHELL_CALL)).toEqual(echoShellResult('queried'));
  });

  it('records a heartbeat without writing the credential to the logs', async () => {
    const captured: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    const previousGate = process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
    process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = '1';
    console.warn = (line: unknown) => captured.push(String(line));
    console.error = (line: unknown) => captured.push(String(line));

    try {
      const hub = await startHub();
      // One refused dial and one accepted, so both the failure and the success
      // path have had a chance to log something they should not.
      const refused = await dialRuntime(hub.url, `${hub.issued.token}-wrong`);
      await refused.closed;

      const runtime = await dialRuntime(hub.url, hub.issued.token, echoHandlers('first'));
      await runtime.ready;
      await hub.whenAdopted(1);
      await hub.manager.getClient(TEST_USER.id, ENVIRONMENT_ID);
      runtime.session.emit({ topic: RUNTIME_HEARTBEAT_TOPIC, payload: { at: Date.now() } });
      await hub.manager
        .getClient(TEST_USER.id, ENVIRONMENT_ID)
        .then((client) => client.shell.run(SHELL_CALL));

      const secret = hub.issued.token.split('.')[1] ?? '';
      expect(secret).not.toBe('');
      expect(captured.join('\n')).not.toContain(secret);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      if (previousGate === undefined) delete process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
      else process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = previousGate;
    }
  });
});

describe('runtime pairing token issuance', () => {
  it('hands out a token whose secret half never leaves the issue response', async () => {
    const hub = await startHub();
    const issued: RuntimePairingIssue = hub.issued;

    const status = await hub.pairing.status(TEST_USER.id, ENVIRONMENT_ID);
    expect(status.endpoint).toBe('wss://hub.test/api/runtime');
    expect(JSON.stringify(status)).not.toContain(issued.token);
  });
});
