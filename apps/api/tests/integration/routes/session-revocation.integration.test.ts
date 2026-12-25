/**
 * A browser session that ends takes everything it opened with it: its next
 * request is refused and its sockets and event streams close. Other sessions of
 * the same user and API keys keep theirs. Runs over the real Better Auth, with
 * every cookie it sets sent back, as a browser does.
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { REALTIME_CLOSE_CODES } from '@mangostudio/shared/realtime';
import { encodeTerminalClientMessage } from '@mangostudio/shared/terminal';
import { Elysia } from 'elysia';
import { sql } from 'kysely';

import { getApiKeyApi, sessionConnections } from '../../../src/auth';
import { getDb } from '../../../src/db/database';
import { deleteExpiredSessions } from '../../../src/db/expired-sessions';
import {
  HUB_CONTROL_TOKEN_HEADER,
  HUB_PASSWORD_RESET_PATH,
  issueHubControlToken,
  resetHubControlTokenForTest,
} from '../../../src/lib/hub-control';
import { sseResponse } from '../../../src/lib/sse-stream';
import { createRealtimeRoutes } from '../../../src/modules/realtime/http/realtime-routes';
import { createTerminalSessionService } from '../../../src/modules/terminals/application/terminal-session-service';
import { createTerminalSocketRoutes } from '../../../src/modules/terminals/http/terminal-socket-routes';
import { requireAuth } from '../../../src/plugins/auth-middleware';
import { authRoutes } from '../../../src/routes/auth';
import { hubControlRoutes } from '../../../src/routes/hub-control';
import { createApiTestApp } from '../../support/harness/create-api-test-app';
import { listenOnEphemeralPort } from '../../support/listen-ephemeral';
import { FakeTerminalRuntimeClient } from '../../support/mocks/fake-terminal-runtime-client';
import { waitUntil } from '../../support/wait-until';

const PASSWORD = 'correct-horse-battery-staple';
const STREAM_TICK_MS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

let stopServer: (() => void) | undefined;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  stopServer?.();
  stopServer = undefined;
  resetHubControlTokenForTest();
});

/** Ticks until its reader leaves, and says when that happened. */
class TickingSource {
  stopped = false;
  async *events(): AsyncGenerator<{ type: 'tick' }> {
    try {
      for (;;) {
        yield { type: 'tick' };
        await Bun.sleep(STREAM_TICK_MS);
      }
    } finally {
      this.stopped = true;
    }
  }
}

async function startHub(runtime = new FakeTerminalRuntimeClient()) {
  const terminals = createTerminalSessionService({
    getConfig: () => ({
      enabled: true,
      idleTimeoutMinutes: 30,
      maxSessionsPerUser: 8,
      scrollbackKib: 256,
    }),
    getRuntimeClient: () => Promise.resolve(runtime),
    isIdentityAttested: () => true,
  });
  const sources: TickingSource[] = [];
  const streamRoutes = new Elysia()
    .use(requireAuth)
    .get('/probe', ({ user }) => ({ userId: user?.id ?? '' }))
    .get('/stream', () => {
      const source = new TickingSource();
      sources.push(source);
      return sseResponse(source.events(), 'Ticking stream failed.');
    })
    .get('/revoked-while-handling', ({ session }) => {
      sessionConnections.end(session?.id ?? '');
      return sseResponse(new TickingSource().events(), 'Ticking stream failed.');
    });
  const app = createApiTestApp((root: Elysia) =>
    root.group('/api', (group) =>
      group
        .use(authRoutes)
        .use(hubControlRoutes)
        .use(createRealtimeRoutes())
        .use(createTerminalSocketRoutes({ service: terminals }))
        .use(streamRoutes)
    )
  );
  const port = await listenOnEphemeralPort(app);
  stopServer = () => void app.server?.stop(true);
  return { url: `http://127.0.0.1:${port}/api`, runtime, terminals, sources };
}

type Hub = Awaited<ReturnType<typeof startHub>>;

interface SignedIn {
  readonly userId: string;
  readonly email: string;
  readonly token: string;
  readonly cookie: string;
}

async function authenticate(
  hub: Hub,
  endpoint: string,
  email: string,
  options: { rememberMe?: boolean } = {}
): Promise<SignedIn> {
  const response = await post(hub, endpoint, {
    email,
    password: PASSWORD,
    name: 'Session Tester',
    ...options,
  });
  const body = (await response.json()) as { token: string; user: { id: string } };
  if (response.status !== 200) {
    throw new Error(`expected ${endpoint} status: 200 | received: ${response.status}`);
  }
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  return { userId: body.user.id, email, token: body.token, cookie };
}

const signUp = (hub: Hub) =>
  authenticate(hub, 'sign-up/email', `revoked-${crypto.randomUUID()}@mangostudio.test`);
const signInAgain = (hub: Hub, { email }: SignedIn) => authenticate(hub, 'sign-in/email', email);

/** Sessions of browsers that never came back, stored before every session a test signs in later. */
async function addForgottenSessions(userId: string, count: number): Promise<void> {
  const now = new Date();
  const session = {
    userId,
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const rows = Array.from({ length: count }, () => ({
    ...session,
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
  }));
  await getDb().insertInto('session').values(rows).execute();
}

function post(hub: Hub, endpoint: string, body: unknown, cookie = ''): Promise<Response> {
  return fetch(`${hub.url}/auth/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
}

async function probeStatus(hub: Hub, { cookie }: SignedIn): Promise<number> {
  return (await fetch(`${hub.url}/probe`, { headers: { Cookie: cookie } })).status;
}

interface OpenSocket {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
}

async function openSocket(hub: Hub, path: string, cookie: string): Promise<OpenSocket> {
  const socket = new WebSocket(`${hub.url.replace('http:', 'ws:')}${path}`, {
    headers: { Cookie: cookie },
  });
  socket.binaryType = 'arraybuffer';
  cleanups.push(() => socket.close());
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event.code), { once: true });
  });
  // The first frame means the route accepted the session; `open` alone does not.
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('message', () => resolve(), { once: true });
    socket.addEventListener(
      'close',
      (event) => reject(new Error(`expected ${path} to open | received: close ${event.code}`)),
      { once: true }
    );
    if (path.startsWith('/terminal/')) {
      socket.addEventListener('open', () =>
        socket.send(encodeTerminalClientMessage({ type: 'ping' }))
      );
    }
  });
  return { socket, closed };
}

async function openTerminal(hub: Hub, signedIn: SignedIn) {
  const session = await hub.terminals.open(signedIn.userId, { environmentId: 'workshop' });
  return openSocket(hub, `/terminal/${session.id}`, signedIn.cookie);
}

/** Collects the events of an endless stream until the hub ends it. */
async function openStream(hub: Hub, headers: Record<string, string>, path = '/stream') {
  const abort = new AbortController();
  cleanups.push(() => abort.abort());
  const response = await fetch(`${hub.url}${path}`, { headers, signal: abort.signal });
  if (!response.body) throw new Error(`expected an event stream | received: ${response.status}`);
  const stream = { status: response.status, text: '', ended: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stream.text += decoder.decode(value, { stream: true });
    }
    stream.ended = true;
  })().catch(() => undefined);
  await waitUntil(() => stream.text !== '' || stream.ended, 'the first event');
  return stream;
}

function lastEvent(text: string): unknown {
  const frame = text.trimEnd().split('\n\n').at(-1) ?? '';
  return JSON.parse(frame.replace(/^data: /, ''));
}

/** Resolves to the close code, or 'open' when nothing closed the socket in time. */
const closeCode = ({ closed }: OpenSocket): Promise<number | 'open'> =>
  Promise.race([closed, Bun.sleep(2_000).then(() => 'open' as const)]);

const REVOCATIONS: Array<{
  name: string;
  /** Ends the session of `victim`; `other` is a second session of the same user. */
  revoke: (hub: Hub, victim: SignedIn, other: SignedIn) => Promise<Response>;
  /** Whether `other` still works afterwards. */
  otherSurvives: boolean;
}> = [
  {
    name: 'its own sign-out',
    revoke: (hub, victim) => post(hub, 'sign-out', {}, victim.cookie),
    otherSurvives: true,
  },
  {
    name: 'a single revoke',
    revoke: (hub, victim, other) =>
      post(hub, 'revoke-session', { token: victim.token }, other.cookie),
    otherSurvives: true,
  },
  {
    name: 'signing out the other sessions',
    revoke: (hub, _victim, other) => post(hub, 'revoke-other-sessions', {}, other.cookie),
    otherSurvives: true,
  },
  {
    name: 'signing out everywhere',
    revoke: (hub, _victim, other) => post(hub, 'revoke-sessions', {}, other.cookie),
    otherSurvives: false,
  },
  {
    // Better Auth deletes every session and gives the caller a new one.
    name: 'a password change that revokes the other sessions',
    revoke: (hub, _victim, other) =>
      post(
        hub,
        'change-password',
        {
          currentPassword: PASSWORD,
          newPassword: `${PASSWORD}-changed`,
          revokeOtherSessions: true,
        },
        other.cookie
      ),
    otherSurvives: false,
  },
  {
    // What `mangostudio reset-password` sends to a running hub.
    name: 'a password reset from the command line',
    revoke: (hub, victim) =>
      fetch(new URL(HUB_PASSWORD_RESET_PATH, hub.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [HUB_CONTROL_TOKEN_HEADER]: issueHubControlToken(),
        },
        body: JSON.stringify({ userId: victim.userId, password: `${PASSWORD}-reset` }),
      }),
    otherSurvives: false,
  },
];

describe('a session ended by', () => {
  for (const { name, revoke, otherSurvives } of REVOCATIONS) {
    it(`${name} is refused on its next request and loses its sockets and streams`, async () => {
      const hub = await startHub();
      const owner = await signUp(hub);
      await addForgottenSessions(owner.userId, 120);
      const victim = await signInAgain(hub, owner);
      const other = await signInAgain(hub, owner);
      const realtime = await openSocket(hub, '/ws', victim.cookie);
      const terminal = await openTerminal(hub, victim);
      const stream = await openStream(hub, { Cookie: victim.cookie });
      const otherRealtime = await openSocket(hub, '/ws', other.cookie);
      const otherTerminal = await openTerminal(hub, other);
      expect(await probeStatus(hub, victim)).toBe(200);

      const revoked = await revoke(hub, victim, other);
      expect(revoked.status).toBe(200);

      expect(await probeStatus(hub, victim)).toBe(401);
      expect(await closeCode(realtime)).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
      expect(await closeCode(terminal)).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
      await waitUntil(() => stream.ended, 'the stream of the ended session to end', 2_000);
      expect(lastEvent(stream.text)).toEqual({
        type: 'error',
        error: 'The session has ended.',
        code: ERROR_CODES.UNAUTHORIZED,
        done: true,
      });
      // The source is told, so it does not run on for nobody.
      await waitUntil(() => hub.sources[0]?.stopped === true, 'the stream source to stop');

      expect(await probeStatus(hub, other)).toBe(otherSurvives ? 200 : 401);
      const openState = otherSurvives ? WebSocket.OPEN : WebSocket.CLOSED;
      await waitUntil(
        () =>
          otherRealtime.socket.readyState === openState &&
          otherTerminal.socket.readyState === openState,
        `the sockets of the second session in readyState ${openState}`,
        2_000
      );
    });
  }
});

describe('a session that is due for its daily renewal', () => {
  /** Leaves the session five of its seven days, as after two days without a renewal. */
  async function makeRenewalDue({ token }: SignedIn): Promise<string> {
    const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
    await getDb().updateTable('session').set({ expiresAt }).where('token', '=', token).execute();
    return expiresAt;
  }

  for (const path of ['/probe', '/stream']) {
    it(`gives the browser its new cookie with the answer of ${path}`, async () => {
      const hub = await startHub();
      const signedIn = await signUp(hub);
      await makeRenewalDue(signedIn);
      const abort = new AbortController();
      cleanups.push(() => abort.abort());

      const response = await fetch(`${hub.url}${path}`, {
        headers: { Cookie: signedIn.cookie },
        signal: abort.signal,
      });

      expect(response.status).toBe(200);
      const [cookie = '', ...others] = response.headers.getSetCookie();
      expect(others).toEqual([]);
      expect(cookie).toContain(signedIn.token);
      expect(cookie).toContain(`Max-Age=${(7 * DAY_MS) / 1000}`);
    });
  }

  it('is not renewed by a socket, which has no way to hand over the cookie', async () => {
    const hub = await startHub();
    const signedIn = await signUp(hub);
    const expiresAt = await makeRenewalDue(signedIn);

    await openSocket(hub, '/ws', signedIn.cookie);

    const { rows } = await sql<{ expiresAt: string }>`
      SELECT expiresAt FROM session WHERE token = ${signedIn.token}`.execute(getDb());
    expect(rows).toEqual([{ expiresAt }]);
  });
});

it('sends no cookie with a refusal, which could delete the one of a new sign-in', async () => {
  const hub = await startHub();
  const signedIn = await signUp(hub);
  await post(hub, 'sign-out', {}, signedIn.cookie);

  const response = await fetch(`${hub.url}/probe`, { headers: { Cookie: signedIn.cookie } });

  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

it('deletes the expired sessions and keeps the others', async () => {
  const hub = await startHub();
  const signedIn = await signUp(hub);
  await addForgottenSessions(signedIn.userId, 3);

  await deleteExpiredSessions(getDb(), new Date(Date.now() + 60_000));

  const { rows } = await sql<{ token: string }>`
    SELECT token FROM session WHERE userId = ${signedIn.userId}`.execute(getDb());
  expect(rows).toEqual([{ token: signedIn.token }]);
  expect(await probeStatus(hub, signedIn)).toBe(200);
});

describe('what a revoked session leaves alone', () => {
  it('keeps the stream of an API key and of another user', async () => {
    const hub = await startHub();
    const victim = await signUp(hub);
    const stranger = await signUp(hub);
    const { key } = await getApiKeyApi().createApiKey({
      body: { userId: victim.userId, name: 'Streaming key', metadata: { scope: 'full' } },
    });
    const keyStream = await openStream(hub, { [API_KEY_HEADER]: key });
    const strangerStream = await openStream(hub, { Cookie: stranger.cookie });

    await post(hub, 'revoke-sessions', {}, victim.cookie);

    const received = [keyStream.text.length, strangerStream.text.length] as const;
    await waitUntil(
      () => keyStream.text.length > received[0] && strangerStream.text.length > received[1],
      'both streams to go on after the revoke'
    );
    expect([keyStream.ended, strangerStream.ended]).toEqual([false, false]);
  });

  it('delivers no terminal input that was still queued when the session ended', async () => {
    const firstWrite = Promise.withResolvers<void>();
    const hub = await startHub(
      new FakeTerminalRuntimeClient({ gateFirstWrite: () => firstWrite.promise })
    );
    const victim = await signUp(hub);
    const terminal = await openTerminal(hub, victim);
    for (const input of ['first', 'queued']) {
      terminal.socket.send(
        encodeTerminalClientMessage({ type: 'data', data: new TextEncoder().encode(input) })
      );
    }
    const written = () =>
      hub.runtime.calls.write.map(({ data }) => Buffer.from(data, 'base64').toString());
    await waitUntil(() => written().length === 1, 'the first input to reach the runtime');

    await post(hub, 'sign-out', {}, victim.cookie);
    firstWrite.resolve();

    expect(await closeCode(terminal)).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
    expect(written()).toEqual(['first']);
  });
});

describe('a session that ends some other way', () => {
  it('serves nothing on a stream whose session was revoked while the request was handled', async () => {
    const hub = await startHub();
    const victim = await signUp(hub);

    const stream = await openStream(hub, { Cookie: victim.cookie }, '/revoked-while-handling');

    await waitUntil(() => stream.ended, 'the stream to end');
    expect(stream.text).not.toContain('tick');
    expect(lastEvent(stream.text)).toMatchObject({ code: ERROR_CODES.UNAUTHORIZED });
  });

  it('closes a socket when the session expires', async () => {
    const hub = await startHub();
    const { email } = await signUp(hub);
    // Without "remember me" a request does not extend the session, as the socket's own would.
    const victim = await authenticate(hub, 'sign-in/email', email, { rememberMe: false });
    await getDb()
      .updateTable('session')
      .set({ expiresAt: new Date(Date.now() + 700).toISOString() } as never)
      .where('token', '=', victim.token)
      .execute();
    const realtime = await openSocket(hub, '/ws', victim.cookie);

    expect(await closeCode(realtime)).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
    expect(await probeStatus(hub, victim)).toBe(401);
  });
});
