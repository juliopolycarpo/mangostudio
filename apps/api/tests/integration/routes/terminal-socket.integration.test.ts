import { afterEach, describe, expect, it } from 'bun:test';
import { realpathSync } from 'node:fs';

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { RuntimeConsentDeniedError } from '@mangostudio/shared/runtime-contract';
import {
  decodeTerminalServerMessage,
  encodeTerminalClientMessage,
  TERMINAL_SOCKET_CLOSE_CODES,
  TERMINAL_SOCKET_MAX_PENDING_MESSAGES,
  type TerminalServerMessage,
} from '@mangostudio/shared/terminal';
import { Elysia } from 'elysia';
import { websocket } from 'elysia/websocket';

import { REALTIME_WEBSOCKET_OPTIONS } from '../../../src/modules/realtime/http/realtime-routes';
import {
  createTerminalSessionService,
  type TerminalSessionService,
} from '../../../src/modules/terminals/application/terminal-session-service';
import {
  createTerminalSocketRelay,
  type TerminalSocketRelayDeps,
} from '../../../src/modules/terminals/application/terminal-socket-relay';
import type { TerminalRuntimeClient } from '../../../src/modules/terminals/domain/terminal-runtime-client';
import {
  createTerminalSocketRoutes,
  type TerminalSocketRouteDependencies,
} from '../../../src/modules/terminals/http/terminal-socket-routes';
import { RuntimeRequestNoReplyError } from '../../../src/services/runtime-client/request-not-sent';
import { fixtureBrowserSession } from '../../support/browser-session-fixture';
import { insertTestUser } from '../../support/factories';
import { listenOnEphemeralPort } from '../../support/listen-ephemeral';
import {
  FAKE_TERMINAL_MANIFEST,
  FakeTerminalRuntimeClient,
} from '../../support/mocks/fake-terminal-runtime-client';
import { RefusingTerminalWriteClient } from '../../support/mocks/refusing-terminal-write-client';
import { resolveRustRuntimeBinary, skipWithoutRustBinary } from '../../support/rust-runtime-binary';
import { spawnRustStdioRuntime } from '../../support/rust-stdio-runtime';
import {
  describeTerminalWrites,
  type TerminalWriteTrace,
  traceTerminalWrites,
} from '../../support/terminal-write-trace';
import { waitUntil } from '../../support/wait-until';

const ENVIRONMENT_ID = 'workshop';

let stopServer: (() => void) | undefined;
const sockets = new Set<WebSocket>();

afterEach(() => {
  for (const socket of sockets) socket.close();
  sockets.clear();
  stopServer?.();
  stopServer = undefined;
});

interface StartHubOptions {
  readonly service?: TerminalSessionService;
  readonly createRelay?: typeof createTerminalSocketRelay;
  readonly resolveSession?: TerminalSocketRouteDependencies['resolveSession'];
  readonly allowedOrigins?: readonly string[];
  readonly writeRetryDelayMs?: number;
  readonly blockedInputMs?: number;
}

async function startHub(options: StartHubOptions = {}) {
  const service = options.service ?? createTerminalSessionService();
  const app = new Elysia().use(websocket(REALTIME_WEBSOCKET_OPTIONS)).group('/api', (group) =>
    group.use(
      createTerminalSocketRoutes({
        service,
        ...(options.createRelay ? { createRelay: options.createRelay } : {}),
        ...(options.resolveSession ? { resolveSession: options.resolveSession } : {}),
        ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
        // Short by default so a retry test does not wait out the production pause.
        writeRetryDelayMs: options.writeRetryDelayMs ?? 5,
        ...(options.blockedInputMs === undefined ? {} : { blockedInputMs: options.blockedInputMs }),
      })
    )
  );
  const port = await listenOnEphemeralPort(app);
  stopServer = () => {
    void app.server?.stop(true);
  };
  return { service, url: `ws://127.0.0.1:${port}/api/terminal` };
}

/**
 * Simulates Bun rejecting a replay send after the socket has opened.
 *
 * @example
 * await startHub({ createRelay: createRelayWithDroppedSend });
 */
function createRelayWithDroppedSend(deps: TerminalSocketRelayDeps) {
  return createTerminalSocketRelay({ ...deps, send: () => 0 });
}

interface Connected {
  readonly socket: WebSocket;
  readonly messages: TerminalServerMessage[];
  /** `performance.now()` at which each entry of `messages` arrived. */
  readonly messageTimes: number[];
  readonly closed: Promise<CloseEvent>;
  nextMessage(
    predicate?: (message: TerminalServerMessage) => boolean,
    timeoutMs?: number
  ): Promise<TerminalServerMessage>;
}

function connect(
  url: string,
  headers: Record<string, string> = {},
  receiveTimeoutMs = 2_000
): Connected {
  const socket = new WebSocket(url, { headers });
  socket.binaryType = 'arraybuffer';
  sockets.add(socket);

  const messages: TerminalServerMessage[] = [];
  const messageTimes: number[] = [];
  const pending: TerminalServerMessage[] = [];
  const waiters = new Set<(message: TerminalServerMessage) => void>();
  socket.addEventListener('message', (event) => {
    const message = decodeTerminalServerMessage(new Uint8Array(event.data as ArrayBuffer));
    messages.push(message);
    messageTimes.push(performance.now());
    pending.push(message);
    for (const waiter of waiters) waiter(message);
  });
  const closed = new Promise<CloseEvent>((resolve) => {
    socket.addEventListener(
      'close',
      (event) => {
        sockets.delete(socket);
        resolve(event as CloseEvent);
      },
      { once: true }
    );
  });

  function nextMessage(
    predicate: (message: TerminalServerMessage) => boolean = () => true,
    timeoutMs = receiveTimeoutMs
  ): Promise<TerminalServerMessage> {
    const index = pending.findIndex(predicate);
    if (index !== -1) return Promise.resolve(pending.splice(index, 1)[0] as TerminalServerMessage);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(onMessage);
        reject(new Error('Timed out waiting for a terminal socket message'));
      }, timeoutMs);
      const onMessage = (message: TerminalServerMessage): void => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        waiters.delete(onMessage);
        const pendingIndex = pending.indexOf(message);
        if (pendingIndex !== -1) pending.splice(pendingIndex, 1);
        resolve(message);
      };
      waiters.add(onMessage);
    });
  }

  return { socket, messages, messageTimes, closed, nextMessage };
}

/**
 * Waits for terminal data containing a marker, including text split across frames.
 * `firstMessage` excludes frames observed before a command's output window.
 * Failures retain the cause, named phase, bounded output tail and terminal events.
 *
 * @example
 * await waitForTerminalText(viewer, 'hi');
 */
function waitForTerminalText(
  viewer: Connected,
  marker: string,
  firstMessage = 0,
  phase: 'terminal-text' | 'prompt' | 'constructed-output' = 'terminal-text',
  timeoutMs?: number
): Promise<TerminalServerMessage> {
  const decoder = new TextDecoder();
  let output = '';
  const beforeObservation = new Set(viewer.messages.slice(0, firstMessage));
  const startedAt = performance.now();
  return viewer
    .nextMessage((message) => {
      if (message.type !== 'data' || beforeObservation.has(message)) return false;
      output += decoder.decode(message.data, { stream: true });
      return output.includes(marker);
    }, timeoutMs)
    .catch((cause: unknown) => {
      const terminalEvents = viewer.messages
        .slice(firstMessage)
        .filter((message) => message.type !== 'data')
        .slice(-8);
      const lastFrameAt = viewer.messageTimes.at(-1);
      throw new Error(
        [
          cause instanceof Error ? cause.message : String(cause),
          `phase=${phase}`,
          `expected=${JSON.stringify(marker)}`,
          `outputTail=${JSON.stringify(output.slice(-4_096))}`,
          `terminalEvents=${JSON.stringify(terminalEvents)}`,
          `observedFrames=${viewer.messages.length - firstMessage}`,
          `waitedMs=${Math.round(performance.now() - startedAt)}`,
          // Distinguishes a shell that went quiet after speaking from one that never spoke.
          `lastFrameAgoMs=${
            firstMessage < viewer.messages.length && lastFrameAt !== undefined
              ? Math.round(performance.now() - lastFrameAt)
              : 'none'
          }`,
          `socketReadyState=${viewer.socket.readyState}`,
        ].join('; '),
        { cause }
      );
    });
}

/** What {@link collectSilentShellEvidence} watches and sends after a silent timeout. */
interface SilentShellProbe {
  readonly viewer: Connected;
  readonly marker: string;
  /** Index of the first frame after the command was sent. */
  readonly firstMessage: number;
  readonly writes: readonly TerminalWriteTrace[];
  readonly runtimeStderr: () => string;
  /** How much longer to wait for the original marker. */
  readonly lateWindowMs: number;
  /** How long to wait for any frame after a bare Enter. */
  readonly nudgeWindowMs: number;
}

/**
 * Runs after a command's output never arrived, to say why in one failure message: whether the
 * runtime refused the write, whether the marker was only late, and whether the shell still
 * reacts to later input. The probe only runs on failure, so a green run never pays for it.
 *
 * @example
 * const evidence = await collectSilentShellEvidence({ viewer, marker, firstMessage, writes,
 *   runtimeStderr: () => runtime.stderrTail(), lateWindowMs: 6_000, nudgeWindowMs: 2_000 });
 */
async function collectSilentShellEvidence(probe: SilentShellProbe): Promise<string> {
  const lateStartedAt = performance.now();
  let lateMarker: string;
  try {
    await waitForTerminalText(
      probe.viewer,
      probe.marker,
      probe.firstMessage,
      'constructed-output',
      probe.lateWindowMs
    );
    lateMarker = `arrived ${Math.round(performance.now() - lateStartedAt)}ms after the timeout`;
  } catch {
    lateMarker = `absent for a further ${probe.lateWindowMs}ms`;
  }

  let nudge = 'not sent: the socket was closed';
  if (probe.viewer.socket.readyState === WebSocket.OPEN) {
    const seen = new Set(probe.viewer.messages);
    const nudgedAt = performance.now();
    probe.viewer.socket.send(
      encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode('\r\n') })
    );
    try {
      await probe.viewer.nextMessage(
        (message) => message.type === 'data' && !seen.has(message),
        probe.nudgeWindowMs
      );
      nudge = `answered after ${Math.round(performance.now() - nudgedAt)}ms`;
    } catch {
      nudge = `no frame within ${probe.nudgeWindowMs}ms`;
    }
  }
  // Same clock as the write trace (`performance.now()`), so a frame lines up with the write
  // that should have provoked it.
  const frames = probe.viewer.messages.slice(-12).map((message, index, tail) => ({
    atMs: Math.round(
      probe.viewer.messageTimes[probe.viewer.messages.length - tail.length + index] ?? 0
    ),
    type: message.type,
    ...(message.type === 'data' ? { bytes: message.data.length } : {}),
  }));
  return [
    describeTerminalWrites(probe.writes),
    `frames=${JSON.stringify(frames)}`,
    `lateMarker=${lateMarker}`,
    `enterNudge=${nudge}`,
    `runtimeStderr=${JSON.stringify(probe.runtimeStderr().slice(-2_048))}`,
  ].join('; ');
}

/**
 * Sends a command after the complete prompt and returns its output observation boundary.
 *
 * @example
 * const probe = terminalOutputProbe('powershell');
 * const firstMessage = await writeAfterTerminalText(viewer, 'PS C:\\work> ', probe.command);
 * await waitForTerminalText(viewer, probe.marker, firstMessage);
 */
async function writeAfterTerminalText(
  viewer: Connected,
  readyMarker: string,
  command: string,
  promptTimeoutMs?: number
): Promise<number> {
  await waitForTerminalText(viewer, readyMarker, 0, 'prompt', promptTimeoutMs);
  const firstMessage = viewer.messages.length;
  viewer.socket.send(
    encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(command) })
  );
  return firstMessage;
}

/**
 * Creates a unique output marker absent from the shell input that constructs it.
 *
 * @example
 * const { marker, command } = terminalOutputProbe('powershell');
 */
function terminalOutputProbe(shell: 'bash' | 'powershell'): { marker: string; command: string } {
  const nonce = crypto.randomUUID();
  const marker = `mangostudio-pty-relay-${nonce}`;
  const command =
    shell === 'powershell'
      ? `Write-Output ('mangostudio-pty-relay-' + '${nonce}')\r\n`
      : `printf '%s%s\\n' 'mangostudio-pty-relay-' '${nonce}'\n`;
  return { marker, command };
}

async function waitForOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('socket failed to open')), {
      once: true,
    });
  });
}

describe('terminal socket handshake', () => {
  it('closes an upgrade with no session as unauthorized', async () => {
    const hub = await startHub();
    const client = connect(`${hub.url}/anything`);

    expect((await client.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.UNAUTHORIZED);
  });

  it('closes a disallowed browser Origin as forbidden', async () => {
    const hub = await startHub();
    const client = connect(`${hub.url}/anything`, { Origin: 'https://evil.example' });

    expect((await client.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.FORBIDDEN);
  });

  it('never reveals whether an unknown session exists', async () => {
    const user = await insertTestUser();
    const hub = await startHub({
      resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
    });

    const client = connect(`${hub.url}/no-such-session`);

    expect((await client.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.NOT_FOUND);
  });

  it('refuses a session owned by another user with the same code as a missing one', async () => {
    const owner = await insertTestUser();
    const stranger = await insertTestUser();
    const service = createTerminalSessionService({
      getConfig: () => ({
        enabled: true,
        idleTimeoutMinutes: 30,
        maxSessionsPerUser: 8,
        scrollbackKib: 256,
      }),
      getRuntimeClient: () => Promise.resolve(new FakeTerminalRuntimeClient()),
      isIdentityAttested: () => true,
    });
    const session = await service.open(owner.id, { environmentId: ENVIRONMENT_ID });
    const hub = await startHub({
      service,
      resolveSession: () => Promise.resolve(fixtureBrowserSession(stranger.id)),
    });

    const client = connect(`${hub.url}/${session.id}`);

    expect((await client.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.NOT_FOUND);
  });
});

describe('terminal socket relay', () => {
  async function openViewer(service: TerminalSessionService, userId: string, sessionId: string) {
    const hub = await startHub({
      service,
      resolveSession: () => Promise.resolve(fixtureBrowserSession(userId)),
    });
    const client = connect(`${hub.url}/${sessionId}`);
    await waitForOpen(client.socket);
    return client;
  }

  function relayService(runtime: TerminalRuntimeClient): TerminalSessionService {
    return createTerminalSessionService({
      getConfig: () => ({
        enabled: true,
        idleTimeoutMinutes: 30,
        maxSessionsPerUser: 8,
        scrollbackKib: 256,
      }),
      getRuntimeClient: () => Promise.resolve(runtime),
      isIdentityAttested: () => true,
    });
  }

  /**
   * Every socket quiesces the stream with `terminal.detach` before its own
   * `terminal.attach`, so counting detaches says nothing. What must hold is
   * that none follows the last attach: that one would stop the runtime's
   * stream while the viewer that owns it is still reading.
   */
  function detachesAfterLastAttach(runtime: FakeTerminalRuntimeClient) {
    const lastAttach = runtime.sequence.map((call) => call.method).lastIndexOf('attach');
    return runtime.sequence.slice(lastAttach + 1).filter((call) => call.method === 'detach');
  }

  function dataText(messages: readonly TerminalServerMessage[]): string[] {
    return messages.flatMap((message) =>
      message.type === 'data' ? [Buffer.from(message.data).toString()] : []
    );
  }

  class DelayedTerminalRuntime extends FakeTerminalRuntimeClient {
    async deliverAfter(sessionId: string, text: string, delayMs: number): Promise<void> {
      await Bun.sleep(delayMs);
      this.emitOutput(sessionId, { kind: 'data', data: Buffer.from(text).toString('base64') });
    }
  }

  it.each([
    { label: 'ASCII', marker: 'hi', chunks: [Buffer.from('h'), Buffer.from('i')] },
    {
      label: 'UTF-8',
      marker: 'hé',
      chunks: [Buffer.from('h'), Buffer.from([0xc3]), Buffer.from([0xa9])],
    },
  ])('matches output across separate $label terminal data frames', async ({ marker, chunks }) => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const matched = waitForTerminalText(viewer, marker);

    for (const chunk of chunks) {
      runtime.emitOutput(session.id, { kind: 'data', data: chunk.toString('base64') });
    }

    expect((await matched).type).toBe('data');
    expect(viewer.messages.filter((message) => message.type === 'data')).toHaveLength(
      chunks.length
    );
  });

  it('waits for the complete shell prompt before sending a command', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const command = "Write-Output ('h' + 'i')\r\n";
    const written = runtime.waitForCall('write');
    const sent = writeAfterTerminalText(viewer, `PS ${session.cwd}> `, command);

    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from(`PS ${session.cwd}`).toString('base64'),
    });
    await viewer.nextMessage((message) => message.type === 'data');
    expect(
      runtime.calls.write,
      'expected no command before the complete shell prompt'
    ).toHaveLength(0);

    runtime.emitOutput(session.id, { kind: 'data', data: Buffer.from('> ').toString('base64') });
    await sent;
    await written;
    expect(runtime.calls.write).toEqual([
      { sessionId: session.id, data: Buffer.from(command).toString('base64') },
    ]);
  });

  it('does not send a command when the shell prompt never arrives', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const sent = writeAfterTerminalText(
      viewer,
      `PS ${session.cwd}> `,
      "Write-Output ('h' + 'i')\r\n"
    );

    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('startup diagnostic > ').toString('base64'),
    });

    await expect(sent).rejects.toThrow('Timed out waiting for a terminal socket message');
    expect(runtime.calls.write).toHaveLength(0);
  });

  it.each(['prompt', 'constructed-output'] as const)(
    'reports bounded %s observation context and a terminal exit on timeout',
    async (phase) => {
      const user = await insertTestUser();
      const runtime = new FakeTerminalRuntimeClient();
      const service = relayService(runtime);
      const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
      const attached = runtime.waitForCall('attach');
      const viewer = await openViewer(service, user.id, session.id);
      await attached;
      const marker = `missing-${phase}-marker`;
      const output = `discarded-output-prefix:${'x'.repeat(8_192)}observed-${phase}-tail`;
      const observation = waitForTerminalText(viewer, marker, 0, phase).catch(
        (cause: unknown) => cause
      );

      runtime.emitOutput(session.id, {
        kind: 'data',
        data: Buffer.from(output).toString('base64'),
      });
      runtime.emitOutput(session.id, { kind: 'exit', exitCode: 42, signal: null });
      expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);

      const failure = await observation;
      expect(failure).toBeInstanceOf(Error);
      const error = failure as Error;
      expect(error.message).toContain(`phase=${phase}`);
      expect(error.message).toContain(`expected=${JSON.stringify(marker)}`);
      expect(error.message).toContain(`outputTail=${JSON.stringify(output.slice(-4_096))}`);
      expect(error.message).not.toContain('discarded-output-prefix:');
      expect(error.message).toContain('"type":"exit"');
      expect(error.message).toContain('"exitCode":42');
      expect(error.message).toContain('observedFrames=2');
      expect(error.message).toContain(`socketReadyState=${WebSocket.CLOSED}`);
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toBe(
        'Timed out waiting for a terminal socket message'
      );
      expect(runtime.calls.write).toHaveLength(0);
    }
  );

  it('reports how long a silent command wait lasted and that no frame ever arrived', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;

    const failure = await waitForTerminalText(
      viewer,
      'never-printed',
      viewer.messages.length,
      'constructed-output',
      50
    ).catch((cause: unknown) => cause);

    const message = (failure as Error).message;
    expect(message).toContain('lastFrameAgoMs=none');
    const waited = Number(/waitedMs=(\d+)/.exec(message)?.[1]);
    expect(waited, `expected waitedMs >= 40 | received message: ${message}`).toBeGreaterThanOrEqual(
      40
    );
  });

  describe('silent shell evidence', () => {
    async function silentSession(runtime: FakeTerminalRuntimeClient, refuse: boolean) {
      const user = await insertTestUser();
      const traced = traceTerminalWrites(
        refuse
          ? new RefusingTerminalWriteClient(runtime, 'UNAVAILABLE: shell consent unconfirmed')
          : runtime
      );
      const service = relayService(traced.client);
      const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
      const attached = runtime.waitForCall('attach');
      const viewer = await openViewer(service, user.id, session.id);
      await attached;
      const { marker, command } = terminalOutputProbe('powershell');
      const written = refuse ? Promise.resolve() : runtime.waitForCall('write');
      runtime.emitOutput(session.id, {
        kind: 'data',
        data: Buffer.from(`PS ${session.cwd}> `).toString('base64'),
      });
      const firstMessage = await writeAfterTerminalText(viewer, `PS ${session.cwd}> `, command);
      await written;
      // The refused write rejects inside the hub; let it settle before reading the trace.
      await Bun.sleep(20);
      return { session, viewer, marker, firstMessage, traced };
    }

    it('names a write the runtime refused, and that the marker never came', async () => {
      const runtime = new FakeTerminalRuntimeClient();
      const { viewer, marker, firstMessage, traced } = await silentSession(runtime, true);

      const evidence = await collectSilentShellEvidence({
        viewer,
        marker,
        firstMessage,
        writes: traced.writes,
        runtimeStderr: () => 'consent read for shell did not finish within 2s',
        lateWindowMs: 50,
        nudgeWindowMs: 50,
      });

      expect(evidence).toContain('"outcome":"rejected"');
      expect(evidence).toContain('UNAVAILABLE: shell consent unconfirmed');
      expect(evidence).toContain('lateMarker=absent for a further 50ms');
      expect(evidence).toContain('enterNudge=no frame within 50ms');
      expect(evidence).toContain('consent read for shell did not finish within 2s');
    });

    it('reports a marker that arrives after the first timeout as late, not lost', async () => {
      const runtime = new FakeTerminalRuntimeClient();
      const { session, viewer, marker, firstMessage, traced } = await silentSession(runtime, false);
      const evidence = collectSilentShellEvidence({
        viewer,
        marker,
        firstMessage,
        writes: traced.writes,
        runtimeStderr: () => '',
        lateWindowMs: 2_000,
        nudgeWindowMs: 50,
      });

      runtime.emitOutput(session.id, {
        kind: 'data',
        data: Buffer.from(`${marker}\r\n`).toString('base64'),
      });

      const text = await evidence;
      expect(text).toContain('"outcome":"ok"');
      expect(text).toMatch(/lateMarker=arrived \d+ms after the timeout/);
    });

    it('reports a shell that answers a bare Enter after ignoring the command', async () => {
      const runtime = new FakeTerminalRuntimeClient();
      const { session, viewer, marker, firstMessage, traced } = await silentSession(runtime, false);
      const nudged = runtime.waitForCall('write');
      const evidence = collectSilentShellEvidence({
        viewer,
        marker,
        firstMessage,
        writes: traced.writes,
        runtimeStderr: () => '',
        lateWindowMs: 50,
        nudgeWindowMs: 2_000,
      });
      await nudged;
      runtime.emitOutput(session.id, {
        kind: 'data',
        data: Buffer.from(`PS ${session.cwd}> `).toString('base64'),
      });

      expect(await evidence).toMatch(/enterNudge=answered after \d+ms/);
    });
  });

  it.each([
    {
      label: 'stale startup output',
      cwd: '/home/tester',
      before: 'startup hi\r\n',
      ready: 'PS /home/tester> ',
      after: 'unrelated',
    },
    {
      label: 'text split across the command boundary',
      cwd: '/home/tester',
      before: 'h',
      ready: 'PS /home/tester> ',
      after: 'i',
    },
    {
      label: 'a split prompt containing the old marker',
      cwd: 'C:\\Users\\child',
      before: 'PS C:\\Users\\child',
      ready: '> ',
      after: 'unrelated',
    },
  ])(
    'excludes $label from the command output observation',
    async ({ cwd, before, ready, after }) => {
      const user = await insertTestUser();
      const runtime = new FakeTerminalRuntimeClient({ openResult: { cwd } });
      const service = relayService(runtime);
      const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
      const attached = runtime.waitForCall('attach');
      const viewer = await openViewer(service, user.id, session.id);
      await attached;
      runtime.emitOutput(session.id, {
        kind: 'data',
        data: Buffer.from(before).toString('base64'),
      });
      viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));
      await viewer.nextMessage((message) => message.type === 'pong');
      const written = runtime.waitForCall('write');
      const sent = writeAfterTerminalText(
        viewer,
        `PS ${session.cwd}> `,
        "Write-Output ('h' + 'i')\r\n"
      );
      runtime.emitOutput(session.id, { kind: 'data', data: Buffer.from(ready).toString('base64') });
      const firstMessage = await sent;
      await written;
      const output = waitForTerminalText(viewer, 'hi', firstMessage);
      runtime.emitOutput(session.id, { kind: 'data', data: Buffer.from(after).toString('base64') });

      await expect(output).rejects.toThrow('Timed out waiting for a terminal socket message');
      expect(runtime.calls.write).toHaveLength(1);
    }
  );

  it('matches command output already queued after its observation boundary', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const written = runtime.waitForCall('write');
    const sent = writeAfterTerminalText(
      viewer,
      `PS ${session.cwd}> `,
      "Write-Output ('h' + 'i')\r\n"
    );
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from(`PS ${session.cwd}> `).toString('base64'),
    });
    const firstMessage = await sent;
    await written;
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('hi\r\n').toString('base64'),
    });
    viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));
    await viewer.nextMessage((message) => message.type === 'pong');

    expect((await waitForTerminalText(viewer, 'hi', firstMessage)).type).toBe('data');
  });

  it('does not accept a post-write prompt or command echo as the unique output marker', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({ openResult: { cwd: 'C:\\Users\\child' } });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const { marker, command } = terminalOutputProbe('powershell');
    const written = runtime.waitForCall('write');
    const sent = writeAfterTerminalText(viewer, `PS ${session.cwd}> `, command);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from(`PS ${session.cwd}> `).toString('base64'),
    });
    const firstMessage = await sent;
    await written;
    const output = waitForTerminalText(viewer, marker, firstMessage);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from(`PS ${session.cwd}> ${command}`).toString('base64'),
    });

    await expect(output).rejects.toThrow('Timed out waiting for a terminal socket message');
    expect(runtime.calls.write).toHaveLength(1);
  });

  it.each(['bash', 'powershell'] as const)('keeps the unique marker out of %s input', (shell) => {
    const { marker, command } = terminalOutputProbe(shell);

    expect(marker).toStartWith('mangostudio-pty-relay-');
    expect(command).not.toContain(marker);
    expect(terminalOutputProbe(shell).marker).not.toBe(marker);
  });

  it('does not match terminal control frames as output text', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;
    const matched = waitForTerminalText(viewer, 'pong');

    viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));

    await expect(matched).rejects.toThrow('Timed out waiting for a terminal socket message');
    expect(await viewer.nextMessage((message) => message.type === 'pong')).toEqual({
      type: 'pong',
    });
  });

  it('keeps the default two-second observation bounded for fake runtime frames', async () => {
    const user = await insertTestUser();
    const runtime = new DelayedTerminalRuntime();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);
    const delivered = runtime.deliverAfter(session.id, 'delayed hi', 2_200);
    try {
      await expect(viewer.nextMessage((message) => message.type === 'data')).rejects.toThrow(
        'Timed out waiting for a terminal socket message'
      );
    } finally {
      await delivered;
    }
    expect(dataText([await viewer.nextMessage((message) => message.type === 'data')])).toEqual([
      'delayed hi',
    ]);
  });

  it('receives a delayed frame within the explicit real-runtime observation window', async () => {
    const user = await insertTestUser();
    const runtime = new DelayedTerminalRuntime();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const hub = await startHub({
      service,
      resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
    });
    const viewer = connect(`${hub.url}/${session.id}`, {}, 5_000);
    await waitForOpen(viewer.socket);
    const delivered = runtime.deliverAfter(session.id, 'delayed hi', 2_200);
    try {
      const frame = await viewer.nextMessage((message) => message.type === 'data');
      expect(dataText([frame])).toEqual(['delayed hi']);
    } finally {
      await delivered;
    }
  });

  it('replays scrollback, relays live output, and closes on exit', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({
      attachResult: { scrollback: Buffer.from('welcome\n').toString('base64') },
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    const scrollback = await viewer.nextMessage((message) => message.type === 'data');
    expect(scrollback).toMatchObject({ type: 'data' });
    expect(Buffer.from((scrollback as { data: Uint8Array }).data).toString()).toBe('welcome\n');

    runtime.emitOutput(session.id, { kind: 'data', data: Buffer.from('hi\n').toString('base64') });
    const live = await viewer.nextMessage(
      (message) => message.type === 'data' && Buffer.from(message.data).toString() === 'hi\n'
    );
    expect(live).toBeDefined();

    runtime.emitOutput(session.id, { kind: 'exit', exitCode: 0, signal: null });
    const exit = await viewer.nextMessage((message) => message.type === 'exit');
    expect(exit).toMatchObject({ type: 'exit', exit: { exitCode: 0, signal: null } });
    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
  });

  it('announces a replay only once an earlier viewer has rendered the output', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({
      attachResult: { scrollback: Buffer.from('welcome\u001b[6n').toString('base64') },
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const isData = (message: TerminalServerMessage) => message.type === 'data';

    // Nobody has answered the shell yet, and nothing says the first viewer ever drew this.
    const first = await openViewer(service, user.id, session.id);
    await first.nextMessage(isData);
    const second = await openViewer(service, user.id, session.id);
    await second.nextMessage(isData);
    const acknowledged = runtime.waitForCall('ack');
    second.socket.send(encodeTerminalClientMessage({ type: 'ack', bytes: 11 }));
    await acknowledged;
    const third = await openViewer(service, user.id, session.id);
    await third.nextMessage(isData);

    expect({
      first: first.messages.map((message) => message.type),
      second: second.messages.map((message) => message.type),
      third: third.messages.slice(0, 1),
    }).toEqual({
      first: ['data'],
      second: ['data'],
      third: [{ type: 'replay', replay: { bytes: 11 } }],
    });
  });

  it('sends one consent-revoked exit when shell access is withdrawn mid-session', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;

    service.revokeScope(user.id, ENVIRONMENT_ID);
    // The PTY the hub just closed reports its own end afterwards.
    runtime.emitOutput(session.id, { kind: 'exit', exitCode: null, signal: 'SIGHUP' });

    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
    expect(viewer.messages.filter((message) => message.type === 'exit')).toEqual([
      { type: 'exit', exit: { exitCode: null, signal: null, reason: 'consent-revoked' } },
    ]);
  });

  it('delivers a full exited scrollback before the socket closes', async () => {
    const user = await insertTestUser();
    const scrollback = Buffer.alloc(256 * 1024, 65);
    const runtime = new FakeTerminalRuntimeClient({
      attachResult: {
        status: 'exited',
        exitCode: 0,
        scrollback: scrollback.toString('base64'),
      },
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
    const data = viewer.messages.flatMap((message) =>
      message.type === 'data' ? [Buffer.from(message.data)] : []
    );
    expect(Buffer.concat(data)).toEqual(scrollback);
    expect(viewer.messages.at(-1)).toMatchObject({ type: 'exit', exit: { exitCode: 0 } });
  });

  it('relays a consent-revoked exit reason to the viewer', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const attached = runtime.waitForCall('attach');
    const viewer = await openViewer(service, user.id, session.id);
    await attached;

    runtime.emitOutput(session.id, {
      kind: 'exit',
      exitCode: null,
      signal: 'SIGKILL',
      reason: 'consent-revoked',
    });

    expect(await viewer.nextMessage((message) => message.type === 'exit')).toEqual({
      type: 'exit',
      exit: { exitCode: null, signal: 'SIGKILL', reason: 'consent-revoked' },
    });
    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
  });

  it('forwards a client write to terminal.write, base64-encoded', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);
    await viewer.nextMessage(() => true).catch(() => undefined); // let attach settle if it sent nothing

    viewer.socket.send(
      encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode('printf hi\n') })
    );
    await waitUntil(() => runtime.calls.write.length > 0, 'the client write');
    // Frames are handled in order, so a second write would be there before this pong.
    viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));
    await viewer.nextMessage((message) => message.type === 'pong');

    expect(runtime.calls.write).toHaveLength(1);
    expect(Buffer.from(runtime.calls.write[0]?.data ?? '', 'base64').toString()).toBe(
      'printf hi\n'
    );
  });

  describe('a write the runtime refuses', () => {
    const typed = (text: string) =>
      encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(text) });
    const consentUnconfirmed = () =>
      new RemoteError(
        RESERVED_ERROR_CODES.UNAVAILABLE,
        'terminal.write was not delivered: shell consent could not be confirmed in time.'
      );

    async function attachedViewer(runtime: FakeTerminalRuntimeClient) {
      const user = await insertTestUser();
      const service = relayService(runtime);
      const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
      const attached = runtime.waitForCall('attach');
      const viewer = await openViewer(service, user.id, session.id);
      await attached;
      return viewer;
    }

    it('retries a transient refusal once and delivers the input without an error frame', async () => {
      const runtime = new FakeTerminalRuntimeClient({ refuseWrites: [consentUnconfirmed()] });
      const viewer = await attachedViewer(runtime);

      viewer.socket.send(typed('ls\n'));
      await waitUntil(() => runtime.calls.write.length >= 2, 'the refused write to be retried');
      // An error frame for the write would reach the viewer before this pong.
      viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));
      await viewer.nextMessage((message) => message.type === 'pong');

      expect(
        runtime.calls.write.map((call) => Buffer.from(call.data, 'base64').toString())
      ).toEqual(['ls\n', 'ls\n']);
      expect(viewer.messages.filter((message) => message.type === 'error')).toEqual([]);
    });

    it('reports a retryable error after the retry also fails, and keeps later writes in order', async () => {
      const runtime = new FakeTerminalRuntimeClient({
        refuseWrites: [consentUnconfirmed(), consentUnconfirmed()],
      });
      const viewer = await attachedViewer(runtime);

      viewer.socket.send(typed('a'));
      viewer.socket.send(typed('b'));

      expect(await viewer.nextMessage((message) => message.type === 'error')).toEqual({
        type: 'error',
        error: { code: 'consent_unconfirmed', retryable: true },
      });
      await waitUntil(() => runtime.calls.write.length >= 3, 'the write of "b" after "a"');
      // The retry of "a" held "b" back; the session stays open.
      expect(
        runtime.calls.write.map((call) => Buffer.from(call.data, 'base64').toString())
      ).toEqual(['a', 'a', 'b']);
      expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    });

    it('reports revoked consent as permanent and closes the session socket', async () => {
      const runtime = new FakeTerminalRuntimeClient({
        refuseWrites: [
          new RuntimeConsentDeniedError('shell consent is off', { method: 'terminal.write' }),
        ],
      });
      const viewer = await attachedViewer(runtime);

      viewer.socket.send(typed('x'));

      expect(await viewer.nextMessage((message) => message.type === 'error')).toEqual({
        type: 'error',
        error: { code: 'consent_revoked', retryable: false },
      });
      expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
      expect(runtime.calls.write).toHaveLength(1);
    });

    it('does not retry an unavailable answer that may have reached the shell', async () => {
      const runtime = new FakeTerminalRuntimeClient({
        refuseWrites: [
          new RuntimeRequestNoReplyError(
            new RemoteError(RESERVED_ERROR_CODES.UNAVAILABLE, 'closed after send'),
            'connection-closed'
          ),
        ],
      });
      const viewer = await attachedViewer(runtime);

      viewer.socket.send(typed('x'));

      expect(await viewer.nextMessage((message) => message.type === 'error')).toEqual({
        type: 'error',
        error: { code: 'write_failed', retryable: false },
      });
      expect(runtime.calls.write).toHaveLength(1);
    });
  });

  it('relays output the runtime emitted in the same read as the attach response', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({
      attachResult: { scrollback: Buffer.from('welcome\n').toString('base64') },
      outputWithFirstAttachResponse: [
        { kind: 'data', data: Buffer.from('raced\n').toString('base64') },
      ],
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    // The frame was dispatched before the route's `await` on the response
    // resumed, so only a subscription taken out *before* the request catches
    // it — and it still has to land behind the scrollback it continues.
    const scrollback = await viewer.nextMessage((message) => message.type === 'data');
    expect(dataText([scrollback])).toEqual(['welcome\n']);
    const raced = await viewer.nextMessage((message) => message.type === 'data');
    expect(dataText([raced])).toEqual(['raced\n']);
  });

  it('ends the turn when the session exits in the same read as the attach response', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({
      outputWithFirstAttachResponse: [{ kind: 'exit', exitCode: 3, signal: null }],
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    // Losing this frame leaves the viewer on a dead session: the attach reply
    // said `running`, and no later frame ever says otherwise.
    const exit = await viewer.nextMessage((message) => message.type === 'exit');
    expect(exit).toMatchObject({ type: 'exit', exit: { exitCode: 3, signal: null } });
    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
    expect(service.list(user.id)[0]).toMatchObject({ status: 'exited' });
  });

  it('does not replay output the runtime emitted before this socket attached', async () => {
    const user = await insertTestUser();
    let releaseDetach!: () => void;
    const detachGate = new Promise<void>((resolve) => {
      releaseDetach = resolve;
    });
    const runtime = new FakeTerminalRuntimeClient({
      gateFirstDetach: () => detachGate,
      attachResult: { scrollback: Buffer.from('older\n').toString('base64') },
      outputWithFirstAttachResponse: [
        { kind: 'data', data: Buffer.from('newer\n').toString('base64') },
      ],
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    // A predecessor's stream is still running while this socket's quiescing
    // detach is in flight. These bytes reach the scrollback the attach then
    // snapshots, so relaying them as live output too would double them.
    await Bun.sleep(20);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('older\n').toString('base64'),
    });
    releaseDetach();

    await viewer.nextMessage(
      (message) => message.type === 'data' && Buffer.from(message.data).toString() === 'newer\n'
    );
    await Bun.sleep(20);
    expect(dataText(viewer.messages)).toEqual(['older\n', 'newer\n']);
  });

  it('never attaches a socket a takeover replaced while its quiescing detach was in flight', async () => {
    const user = await insertTestUser();
    // Releasing on the successor's attach, rather than after a sleep, keeps
    // the replaced socket's resume inside the takeover's own turn of the loop:
    // it must abandon the attach it already had in flight, whenever its `close`
    // handler happens to run. Attaching afterwards would re-snapshot the
    // successor's scrollback and double everything in between.
    const runtime: FakeTerminalRuntimeClient = new FakeTerminalRuntimeClient({
      gateFirstDetach: () => runtime.waitForCall('attach'),
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });

    const first = await openViewer(service, user.id, session.id);
    const second = await openViewer(service, user.id, session.id);

    await Bun.sleep(50);
    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);
    expect(runtime.calls.attach).toHaveLength(1);
    expect(detachesAfterLastAttach(runtime)).toEqual([]);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('still here').toString('base64'),
    });
    const live = await second.nextMessage((message) => message.type === 'data');
    expect(dataText([live])).toEqual(['still here']);
  });

  it('closes the previous viewer with REPLACED when a second socket attaches', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient();
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const first = await openViewer(service, user.id, session.id);
    const second = await openViewer(service, user.id, session.id);

    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);

    // The replaced socket's close handler runs after the successor attached.
    // It must not send `terminal.detach`: that would stop the runtime's stream
    // while the second viewer is still reading it.
    await Bun.sleep(50);
    expect(detachesAfterLastAttach(runtime)).toEqual([]);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('still here').toString('base64'),
    });
    const live = await second.nextMessage((message) => message.type === 'data');
    expect(live.type === 'data' && Buffer.from(live.data).toString()).toBe('still here');
  });

  it('keeps the first login viewer while its one-time replay is in flight', async () => {
    const user = await insertTestUser();
    const gate = Promise.withResolvers<void>();
    const runtime = new FakeTerminalRuntimeClient({
      manifest: { ...FAKE_TERMINAL_MANIFEST, terminalLoginArgv: true },
      gateFirstAttach: () => gate.promise,
      firstAttachScrollback: Buffer.from('first login prompt').toString('base64'),
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, {
      environmentId: ENVIRONMENT_ID,
      loginTarget: 'codex',
    });
    const hub = await startHub({
      service,
      resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
    });
    const url = `${hub.url}/${session.id}`;
    const firstAttach = runtime.waitForCall('attach');
    const first = connect(url);
    await firstAttach;

    async function expectFirstViewerReserved() {
      const unexpectedAttach = runtime.waitForCall('attach');
      const contender = connect(url);
      const result = await Promise.race([
        contender.closed.then((event) => event.code),
        unexpectedAttach.then(() => 'contender attached to runtime'),
      ]);
      expect(result).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);
      expect(first.socket.readyState).toBe(WebSocket.OPEN);
      expect(runtime.calls.attach).toEqual([{ sessionId: session.id }]);
    }

    try {
      await expectFirstViewerReserved();
    } finally {
      gate.resolve();
    }

    const prompt = await first.nextMessage((message) => message.type === 'data');
    expect(dataText([prompt])).toEqual(['first login prompt']);
    await expectFirstViewerReserved();

    const partialAck = runtime.waitForCall('ack');
    first.socket.send(encodeTerminalClientMessage({ type: 'ack', bytes: 5 }));
    await partialAck;
    await expectFirstViewerReserved();

    const finalAck = runtime.waitForCall('ack');
    first.socket.send(
      encodeTerminalClientMessage({
        type: 'ack',
        bytes: Buffer.byteLength('first login prompt') - 5,
      })
    );
    await finalAck;

    const successorAttach = runtime.waitForCall('attach');
    const successor = connect(url);
    await successorAttach;
    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('live output').toString('base64'),
    });
    const live = await successor.nextMessage((message) => message.type === 'data');
    expect(dataText([live])).toEqual(['live output']);
  });

  it('allows takeover after an empty first login replay', async () => {
    const user = await insertTestUser();
    const runtime = new FakeTerminalRuntimeClient({
      manifest: { ...FAKE_TERMINAL_MANIFEST, terminalLoginArgv: true },
    });
    const service = relayService(runtime);
    const session = await service.open(user.id, {
      environmentId: ENVIRONMENT_ID,
      loginTarget: 'codex',
    });
    const hub = await startHub({
      service,
      resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
    });
    const url = `${hub.url}/${session.id}`;
    const attached = runtime.waitForCall('attach');
    const first = connect(url);
    await attached;
    runtime.emitOutput(session.id, {
      kind: 'data',
      data: Buffer.from('live login output').toString('base64'),
    });
    const data = await first.nextMessage((message) => message.type === 'data');
    expect(dataText([data])).toEqual(['live login output']);

    const nextAttach = runtime.waitForCall('attach');
    const next = connect(url);
    const result = await Promise.race([
      nextAttach.then(() => 'runtime attached'),
      next.closed.then((event) => event.code),
    ]);
    expect(result).toBe('runtime attached');
    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);
    expect(runtime.calls.ack).toEqual([]);
  });

  it.each([
    { source: 'attach result', exitedInAttach: true, droppedSend: false },
    { source: 'queued event', exitedInAttach: false, droppedSend: false },
    { source: 'attach result', exitedInAttach: true, droppedSend: true },
    { source: 'queued event', exitedInAttach: false, droppedSend: true },
  ])(
    'keeps a login exit from the $source before replay ACK (dropped send: $droppedSend)',
    async ({ exitedInAttach, droppedSend }) => {
      const user = await insertTestUser();
      const gate = Promise.withResolvers<void>();
      const runtime = new FakeTerminalRuntimeClient({
        manifest: { ...FAKE_TERMINAL_MANIFEST, terminalLoginArgv: true },
        gateFirstAttach: () => gate.promise,
        firstAttachScrollback: Buffer.from('login error').toString('base64'),
        ...(exitedInAttach
          ? { attachResult: { status: 'exited', exitCode: 7 } }
          : { outputWithFirstAttachResponse: [{ kind: 'exit', exitCode: 7, signal: null }] }),
      });
      const service = relayService(runtime);
      const session = await service.open(user.id, {
        environmentId: ENVIRONMENT_ID,
        loginTarget: 'codex',
      });
      const hub = await startHub({
        service,
        resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
        ...(droppedSend ? { createRelay: createRelayWithDroppedSend } : {}),
      });
      const firstAttach = runtime.waitForCall('attach');
      const viewer = connect(`${hub.url}/${session.id}`);
      await firstAttach;
      const cleanup = Promise.race([
        runtime.waitForCall('detach').then(() => 'detached'),
        runtime.waitForCall('close').then(() => 'closed as abandoned'),
      ]);
      gate.resolve();

      if (droppedSend) {
        expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.INTERNAL_ERROR);
        expect(viewer.messages).toEqual([]);
      } else {
        expect(await viewer.nextMessage()).toMatchObject({ type: 'data' });
        expect(dataText(viewer.messages)).toEqual(['login error']);
        expect(await viewer.nextMessage()).toEqual({
          type: 'exit',
          exit: { exitCode: 7, signal: null },
        });
        expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
      }
      expect(await cleanup).toBe('detached');
      expect(runtime.calls.close).toEqual([]);
      expect(service.list(user.id)[0]?.exit).toEqual({ exitCode: 7, signal: null });
    }
  );

  it.each([
    { cause: 'viewer disconnect', rejectAttach: false },
    { cause: 'runtime attach failure', rejectAttach: true },
  ])(
    'closes an abandoned first login attach after $cause and retries cleanup',
    async ({ rejectAttach }) => {
      const user = await insertTestUser();
      const gate = Promise.withResolvers<void>();
      const runtime = new FakeTerminalRuntimeClient({
        manifest: { ...FAKE_TERMINAL_MANIFEST, terminalLoginArgv: true },
        gateFirstAttach: () => gate.promise,
        firstAttachScrollback: Buffer.from('abandoned login prompt').toString('base64'),
        failFirstClose: new Error('injected login close failure'),
      });
      const service = relayService(runtime);
      const session = await service.open(user.id, {
        environmentId: ENVIRONMENT_ID,
        loginTarget: 'codex',
      });
      const hub = await startHub({
        service,
        resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
      });
      const url = `${hub.url}/${session.id}`;
      const firstAttach = runtime.waitForCall('attach');
      const first = connect(url);
      await firstAttach;

      try {
        if (rejectAttach) {
          gate.reject(new Error('injected login attach failure'));
        } else {
          first.socket.close();
        }
        const closed = await first.closed;
        if (rejectAttach) expect(closed.code).toBe(TERMINAL_SOCKET_CLOSE_CODES.GONE);
        await waitUntil(() => runtime.calls.close.length > 0, 'terminal.close for the attach');
        expect(service.getForAttach(user.id, session.id)).toBeNull();

        const contender = connect(url);
        expect((await contender.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.NOT_FOUND);
        expect(runtime.calls.attach).toEqual([{ sessionId: session.id }]);

        const secondClose = runtime.waitForCall('close');
        service.reapIdle();
        await secondClose;
        expect(runtime.calls.close).toEqual([{ sessionId: session.id }, { sessionId: session.id }]);
        expect(runtime.calls.detach).toEqual([{ sessionId: session.id }]);
      } finally {
        gate.resolve();
      }
    }
  );

  it('does not detach the runtime when a takeover replaces the viewer while attach() is still in flight', async () => {
    const user = await insertTestUser();
    let releaseAttach!: () => void;
    const attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const runtime = new FakeTerminalRuntimeClient({ gateFirstAttach: () => attachGate });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });

    // The first socket's terminal.attach() blocks on the gate, so a takeover
    // races it: the second viewer replaces it before it ever finishes attaching.
    const first = await openViewer(service, user.id, session.id);
    const second = await openViewer(service, user.id, session.id);
    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);

    releaseAttach();
    await Bun.sleep(50);

    expect(detachesAfterLastAttach(runtime)).toEqual([]);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('drops a client message queued before a takeover instead of forwarding it after the viewer was replaced', async () => {
    const user = await insertTestUser();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const runtime = new FakeTerminalRuntimeClient({ gateFirstWrite: () => writeGate });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const first = await openViewer(service, user.id, session.id);

    // The first message's terminal.write() blocks on the gate, so the second
    // message sits queued in the socket's input chain, not yet started, when
    // the takeover below closes this socket.
    first.socket.send(
      encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode('a') })
    );
    first.socket.send(
      encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode('b') })
    );

    const second = await openViewer(service, user.id, session.id);
    expect((await first.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.REPLACED);

    releaseWrite();
    await Bun.sleep(50);

    expect(runtime.calls.write).toHaveLength(1);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
  });

  describe('a program that does not read its input', () => {
    /** Attaches a viewer whose first write stays unanswered until `release` is called. */
    async function blockedViewer(blockedInputMs: number) {
      const user = await insertTestUser();
      const gate = Promise.withResolvers<void>();
      const runtime = new FakeTerminalRuntimeClient({ gateFirstWrite: () => gate.promise });
      const service = relayService(runtime);
      const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
      const hub = await startHub({
        service,
        blockedInputMs,
        resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
      });
      const attached = runtime.waitForCall('attach');
      const viewer = connect(`${hub.url}/${session.id}`);
      await waitForOpen(viewer.socket);
      await attached;
      const type = (text: string) =>
        viewer.socket.send(
          encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(text) })
        );
      const written = () =>
        runtime.calls.write.map((call) => Buffer.from(call.data, 'base64').toString());
      return { runtime, viewer, type, written, release: gate.resolve };
    }

    it('still acknowledges output and answers the heartbeat', async () => {
      const { runtime, viewer, type, release } = await blockedViewer(60_000);
      type('pasted');

      viewer.socket.send(encodeTerminalClientMessage({ type: 'ack', bytes: 300 }));
      viewer.socket.send(encodeTerminalClientMessage({ type: 'ack', bytes: 45 }));
      viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));

      await viewer.nextMessage((message) => message.type === 'pong');
      await Bun.sleep(20);
      expect(runtime.calls.ack.reduce((total, call) => total + call.bytes, 0)).toBe(345);
      release();
    });

    it('does not count acknowledgements against the input queue', async () => {
      const { viewer, type, release } = await blockedViewer(60_000);
      type('pasted');

      const ack = encodeTerminalClientMessage({ type: 'ack', bytes: 1 });
      for (let i = 0; i <= TERMINAL_SOCKET_MAX_PENDING_MESSAGES + 1; i += 1) {
        viewer.socket.send(ack);
      }
      viewer.socket.send(encodeTerminalClientMessage({ type: 'ping' }));

      await viewer.nextMessage((message) => message.type === 'pong');
      expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
      release();
    });

    it('lets Ctrl+C past the write that waits, and drops the rest of the paste', async () => {
      const { runtime, written, type, release } = await blockedViewer(500);
      type('pasted 1');
      type('pasted 2');
      await Bun.sleep(20);
      const overtaken = runtime.waitForCall('write');
      type('\x03');

      await Bun.sleep(20);
      expect(written()).toEqual(['pasted 1']);
      await overtaken;
      expect(written()).toEqual(['pasted 1', '\x03']);

      const typed = runtime.waitForCall('write');
      release();
      type('next');
      await typed;
      expect(written()).toEqual(['pasted 1', '\x03', 'next']);
    });

    it('keeps Ctrl+C in its place while writes are answered', async () => {
      const { written, type, release } = await blockedViewer(60_000);
      type('a');
      type('b');
      type('\x03');
      release();

      await waitUntil(() => written().length >= 3, 'all three writes after the release');
      expect(written()).toEqual(['a', 'b', '\x03']);
    });
  });

  it('closes a client that queues more frames than the runtime can answer', async () => {
    const user = await insertTestUser();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const runtime = new FakeTerminalRuntimeClient({ gateFirstWrite: () => writeGate });
    const service = relayService(runtime);
    const session = await service.open(user.id, { environmentId: ENVIRONMENT_ID });
    const viewer = await openViewer(service, user.id, session.id);

    // The first write blocks on the gate, so every frame behind it sits
    // un-dispatched in the socket's message chain, retaining its bytes.
    const frame = encodeTerminalClientMessage({
      type: 'data',
      data: new TextEncoder().encode('x'),
    });
    for (let i = 0; i <= TERMINAL_SOCKET_MAX_PENDING_MESSAGES + 1; i += 1) {
      viewer.socket.send(frame);
    }

    expect((await viewer.closed).code).toBe(TERMINAL_SOCKET_CLOSE_CODES.RATE_LIMITED);
    releaseWrite();
  });
});

const binary = resolveRustRuntimeBinary();

/** All text the shell printed from `firstMessage` on. */
function dataTextAfter(viewer: Connected, firstMessage: number): string {
  return viewer.messages
    .slice(firstMessage)
    .flatMap((message) => (message.type === 'data' ? [Buffer.from(message.data).toString()] : []))
    .join('');
}

/**
 * How long a real PowerShell may take to draw its first prompt. With the 5 s
 * output wait and the 6 s + 2 s silent-shell evidence windows, a failing run
 * still ends inside the case's 30 s budget.
 */
const POWERSHELL_COLD_PROMPT_TIMEOUT_MS = 12_000;

describe('terminal socket over a real Rust runtime', () => {
  it.skipIf(skipWithoutRustBinary(binary, 'terminal-socket'))(
    'opens, attaches, and relays real PTY output from the platform shell',
    async () => {
      const shell = process.platform === 'win32' ? 'powershell' : 'bash';
      const user = await insertTestUser();
      const runtime = await spawnRustStdioRuntime(binary.path, { label: 'terminal-socket' });
      try {
        // Consent and ability together: a fresh host slot grants shell, and
        // this build answers terminal.* on a machine with a PTY and its platform shell.
        expect(runtime.client.manifest.terminal).toBe(true);
        // The attestation gate is covered by the unit tests; this case proves
        // the PTY relay from a real runtime through the hub's socket route.
        // Traced so a silent timeout can say whether the runtime ever took the input.
        const traced = traceTerminalWrites(runtime.client);
        const service = createTerminalSessionService({
          getRuntimeClient: () => Promise.resolve(traced.client),
          isIdentityAttested: () => true,
        });
        // PowerShell expands Windows short paths in its prompt. Launch in the
        // canonical fixture home so the returned cwd has that same spelling.
        const fixtureHome = realpathSync.native(runtime.client.manifest.homeDir);
        const session = await service.open(user.id, {
          environmentId: 'rust-terminal',
          shell,
          cwd: fixtureHome,
        });
        expect(session.cwd).toBe(fixtureHome);
        const hub = await startHub({
          service,
          resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
        });
        // Native PTY startup can exceed the fake runtime's two-second budget.
        // This observation remains bounded inside the case's 30-second budget.
        const viewer = connect(`${hub.url}/${session.id}`, {}, 5_000);
        await waitForOpen(viewer.socket);

        // A unique constructed marker excludes echoed input and ordinary prompt text.
        const { marker, command } = terminalOutputProbe(shell);
        let firstMessage = viewer.messages.length;
        if (shell === 'powershell') {
          // Observe the default PowerShell prompt for the returned cwd before sending input.
          // Profiles stay as configured; custom prompt text is outside this fixture's scope.
          // A cold PowerShell start on a fresh runner was measured at up to 3.9 s
          // before its first statement, and one run (issue #1311) drew its title
          // but no prompt within 5 s. The prompt gets its own bound; the
          // command's output keeps the viewer's 5 s.
          const promptStartedAt = performance.now();
          firstMessage = await writeAfterTerminalText(
            viewer,
            `PS ${session.cwd}> `,
            command,
            POWERSHELL_COLD_PROMPT_TIMEOUT_MS
          );
          const promptMs = Math.round(performance.now() - promptStartedAt);
          if (promptMs > 5_000) {
            // Evidence for issue #1311: how slow a passing cold start was.
            console.warn(`[terminal-socket] PowerShell prompt took ${promptMs} ms`);
          }
        } else {
          viewer.socket.send(
            encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(command) })
          );
        }

        const output = await waitForTerminalText(
          viewer,
          marker,
          firstMessage,
          'constructed-output'
        ).catch(async (cause: unknown) => {
          // Issue #1311: a Windows run once timed out here with no frame at all.
          const evidence = await collectSilentShellEvidence({
            viewer,
            marker,
            firstMessage,
            writes: traced.writes,
            runtimeStderr: () => runtime.stderrTail(),
            lateWindowMs: 6_000,
            nudgeWindowMs: 2_000,
          });
          throw new Error(
            `${cause instanceof Error ? cause.message : String(cause)}; ${evidence}`,
            {
              cause,
            }
          );
        });
        expect(output).toBeDefined();

        await service.close(user.id, session.id);
      } finally {
        await runtime.close();
      }
    },
    30_000
  );

  it.skipIf(process.platform === 'win32' || skipWithoutRustBinary(binary, 'terminal-socket'))(
    'keeps output flowing past a paste nobody reads, and Ctrl+C ends the program',
    async () => {
      const user = await insertTestUser();
      const runtime = await spawnRustStdioRuntime(binary.path, { label: 'terminal-paste' });
      try {
        const service = createTerminalSessionService({
          getRuntimeClient: () => Promise.resolve(runtime.client),
          isIdentityAttested: () => true,
        });
        const session = await service.open(user.id, {
          environmentId: 'rust-terminal',
          shell: 'bash',
          cwd: realpathSync.native(runtime.client.manifest.homeDir),
        });
        const hub = await startHub({
          service,
          resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)),
        });
        const viewer = connect(`${hub.url}/${session.id}`, {}, 10_000);
        let received = 0;
        viewer.socket.addEventListener('message', (event) => {
          const message = decodeTerminalServerMessage(new Uint8Array(event.data as ArrayBuffer));
          if (message.type !== 'data') return;
          received += message.data.length;
          viewer.socket.send(
            encodeTerminalClientMessage({ type: 'ack', bytes: message.data.length })
          );
        });
        await waitForOpen(viewer.socket);
        const type = (text: string) =>
          viewer.socket.send(
            encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(text) })
          );

        type('while :; do echo tick-tock-tick-tock-tick-tock-tick-tock; done\n');
        while (received < 1024) await Bun.sleep(10);
        for (let i = 0; i < 4; i += 1) type('echo LEAKED\n'.repeat(1_200));
        await Bun.sleep(500);
        const afterPaste = received;
        // Twice the unacknowledged window: more than this cannot arrive without acks.
        const target = afterPaste + 512 * 1024;
        const deadline = performance.now() + 8_000;
        while (received < target && performance.now() < deadline) await Bun.sleep(20);
        expect(received).toBeGreaterThanOrEqual(target);

        type('\x03');
        await Bun.sleep(1_500);
        const firstMessage = viewer.messages.length;
        type('echo STILL_$((40+2))\n');
        await waitForTerminalText(viewer, 'STILL_42', firstMessage, 'constructed-output');
        expect(dataTextAfter(viewer, firstMessage)).not.toMatch(/^LEAKED/m);

        await service.close(user.id, session.id);
      } finally {
        await runtime.close();
      }
    },
    40_000
  );
});
