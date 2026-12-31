import { afterEach, describe, expect, it } from 'bun:test';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import {
  ACTIVITY_TOPIC,
  CHAT_ACTIVITY_TOPIC,
  CHATS_TOPIC,
  ENVIRONMENTS_TOPIC,
  EXTERNAL_AGENTS_TOPIC,
  gitTopic,
  REALTIME_CLOSE_CODES,
  type RealtimeServerMessage,
  repoTopic,
  SETTINGS_TOPIC,
} from '@mangostudio/shared/realtime';
import type { Elysia } from 'elysia';

import { getApiKeyApi } from '../../../src/auth';
import { getDb } from '../../../src/db/database';
import { loadConfigForTest } from '../../../src/lib/config';
import { createChat } from '../../../src/modules/chats/infrastructure/chat-repository';
import {
  createRealtimeRoutes,
  REALTIME_WEBSOCKET_OPTIONS,
} from '../../../src/modules/realtime/http/realtime-routes';
import { apiKeyGuard } from '../../../src/plugins/api-key-guard';
import { errorHandler } from '../../../src/plugins/error-handler';
import { rateLimit } from '../../../src/plugins/rate-limit';
import type { BrowserSession } from '../../../src/plugins/session-connections';
import { authRoutes } from '../../../src/routes/auth';
import { createRealtimeBus, type RealtimeBus } from '../../../src/services/realtime/realtime-bus';
import { fixtureBrowserSession } from '../../support/browser-session-fixture';
import { createApiTestApp } from '../../support/harness/create-api-test-app';
import { listenOnEphemeralPort } from '../../support/listen-ephemeral';
import { waitUntil } from '../../support/wait-until';

interface TestUser {
  id: string;
  cookie: string;
}

interface SocketClose {
  code: number;
  reason: string;
}

const sockets = new Set<WebSocket>();
let stopServer: (() => void) | undefined;

async function startServer(
  dependencies: Parameters<typeof createRealtimeRoutes>[0] = {},
  options: { withApiKeyGuard?: boolean; limiter?: ReturnType<typeof rateLimit> } = {}
) {
  const bus = dependencies.bus ?? createRealtimeBus();
  const routes = createRealtimeRoutes({ ...dependencies, bus });
  const apiRoutes = (app: Elysia) =>
    app.group('/api', (group) => {
      if (options.withApiKeyGuard) {
        return group
          .use(apiKeyGuard)
          .use(authRoutes)
          .use(routes)
          .get('/realtime-scope-probe', () => ({ ok: true }));
      }
      return group
        .use(authRoutes)
        .use(routes)
        .get('/realtime-scope-probe', () => ({ ok: true }));
    });
  // Transport caps live on the composed root in `app.ts`. This helper omits
  // them so protocol cases can run without the limits; the cap itself is
  // asserted by listening on the exported application.
  const app = options.limiter
    ? createApiTestApp(errorHandler, options.limiter, apiRoutes)
    : createApiTestApp(apiRoutes);
  const port = await listenOnEphemeralPort(app);
  stopServer = () => {
    options.limiter?.teardown();
    // Bun can leave the stop promise pending after a server-initiated close.
    // Trigger abrupt shutdown; the following test starts on a fresh port.
    void app.server?.stop(true);
  };

  return {
    bus,
    httpUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/api/ws`,
  };
}

function resolveRateLimitFixtureSession(): Promise<BrowserSession> {
  return Promise.resolve(fixtureBrowserSession('rate-limit-fixture-user'));
}

async function signUp(httpUrl: string): Promise<TestUser> {
  const response = await fetch(`${httpUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `realtime-${crypto.randomUUID()}@mangostudio.test`,
      password: 'correct-horse-battery-staple',
      name: 'Realtime Tester',
    }),
  });
  const body = (await response.json()) as { user?: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');

  expect(response.status).toBe(200);
  expect(body.user?.id).toBeString();
  expect(cookie).not.toBe('');
  return { id: body.user?.id ?? '', cookie };
}

function connect(url: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket(url, { headers });
  sockets.add(socket);

  const messages: RealtimeServerMessage[] = [];
  const pendingMessages: RealtimeServerMessage[] = [];
  const waiters = new Set<(message: RealtimeServerMessage) => void>();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as RealtimeServerMessage;
    messages.push(message);
    pendingMessages.push(message);
    for (const waiter of waiters) waiter(message);
  });

  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('WebSocket failed to open')), {
      once: true,
    });
  });
  const closed = new Promise<SocketClose>((resolve) => {
    socket.addEventListener(
      'close',
      (event) => {
        sockets.delete(socket);
        resolve({ code: event.code, reason: event.reason });
      },
      { once: true }
    );
  });

  function nextMessage(
    predicate: (message: RealtimeServerMessage) => boolean = () => true
  ): Promise<RealtimeServerMessage> {
    const existingIndex = pendingMessages.findIndex(predicate);
    if (existingIndex !== -1) {
      return Promise.resolve(pendingMessages.splice(existingIndex, 1)[0] as RealtimeServerMessage);
    }

    return new Promise<RealtimeServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(onMessage);
        reject(new Error('Timed out waiting for WebSocket message'));
      }, 2_000);
      const onMessage = (message: RealtimeServerMessage) => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        waiters.delete(onMessage);
        const pendingIndex = pendingMessages.indexOf(message);
        if (pendingIndex !== -1) pendingMessages.splice(pendingIndex, 1);
        resolve(message);
      };
      waiters.add(onMessage);
    });
  }

  return { socket, messages, opened, closed, nextMessage };
}

function send(socket: WebSocket, message: unknown): void {
  socket.send(typeof message === 'string' ? message : JSON.stringify(message));
}

afterEach(() => {
  for (const socket of sockets) {
    socket.close();
  }
  sockets.clear();
  stopServer?.();
  stopServer = undefined;
});

describe('realtime WebSocket authentication', () => {
  it('does not resolve realtime sessions for neighboring HTTP routes', async () => {
    let sessionResolutions = 0;
    const { httpUrl } = await startServer({
      resolveSession: () => {
        sessionResolutions += 1;
        return Promise.resolve(null);
      },
    });

    const response = await fetch(`${httpUrl}/api/realtime-scope-probe`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(sessionResolutions).toBe(0);
  });

  it('sends an authentication error and closes missing sessions with 4401', async () => {
    const { wsUrl } = await startServer();
    const client = connect(wsUrl);

    await client.opened;
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Unauthorized',
      code: ERROR_CODES.UNAUTHORIZED,
    });
    expect(await client.closed).toEqual({
      code: REALTIME_CLOSE_CODES.UNAUTHORIZED,
      reason: 'Unauthorized',
    });
    expect(client.messages.some((message) => message.type === 'ready')).toBe(false);
  });

  it('accepts a cookie session and sends ready', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    expect(await client.nextMessage()).toEqual({ type: 'ready' });
  });

  it('rejects API keys without ever sending ready', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const apiKey = await getApiKeyApi().createApiKey({
      body: {
        userId: user.id,
        name: 'Realtime rejection',
        metadata: { scope: 'full' },
      },
    });
    const client = connect(wsUrl, { [API_KEY_HEADER]: apiKey.key });

    await client.opened;
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Unauthorized',
      code: ERROR_CODES.UNAUTHORIZED,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
    expect(client.messages.some((message) => message.type === 'ready')).toBe(false);
  });

  it('keeps the 4401 WebSocket rejection when apiKeyGuard is mounted', async () => {
    const { httpUrl, wsUrl } = await startServer({}, { withApiKeyGuard: true });
    const user = await signUp(httpUrl);
    const apiKey = await getApiKeyApi().createApiKey({
      body: {
        userId: user.id,
        name: 'Realtime guard ordering',
        metadata: { scope: 'full' },
      },
    });
    const invalidKeyClient = connect(wsUrl, { [API_KEY_HEADER]: 'mango_not-a-real-key' });
    const validKeyClient = connect(wsUrl, { [API_KEY_HEADER]: apiKey.key });

    await Promise.all([invalidKeyClient.opened, validKeyClient.opened]);
    expect(await invalidKeyClient.nextMessage()).toEqual({
      type: 'error',
      error: 'Unauthorized',
      code: ERROR_CODES.UNAUTHORIZED,
    });
    expect((await invalidKeyClient.closed).code).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
    expect(await validKeyClient.nextMessage()).toEqual({
      type: 'error',
      error: 'Unauthorized',
      code: ERROR_CODES.UNAUTHORIZED,
    });
    expect((await validKeyClient.closed).code).toBe(REALTIME_CLOSE_CODES.UNAUTHORIZED);
  });
});

describe('realtime WebSocket origins and liveness', () => {
  it('uses bounded root WebSocket transport settings', () => {
    expect(REALTIME_WEBSOCKET_OPTIONS).toEqual({
      idleTimeout: 60,
      maxPayloadLength: 16 * 1024,
      backpressureLimit: 64 * 1024,
      closeOnBackpressureLimit: true,
    });
  });

  it('handshakes regardless of query parameters on the socket URL', async () => {
    // The browser client connects to a bare `/api/ws` with no query string, so
    // nothing in the handshake may depend on one. Duplicated and unknown keys
    // are the shapes a proxy or a future client would introduce, and a query
    // parser that starts rejecting or reshaping them must not reach this route.
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);

    for (const suffix of ['', '?topic=a&topic=b', '?unexpected=1&unexpected=2&other=']) {
      const client = connect(`${wsUrl}${suffix}`, { Cookie: user.cookie });
      await client.opened;
      expect(await client.nextMessage()).toEqual({ type: 'ready' });
    }
  });

  // The handshake origin check is ours (`realtime-routes.ts`), so a rejection
  // asserted here is a real rejection. Better Auth's trustedOrigins gate reads
  // the same cfg.corsOrigins but is off under NODE_ENV=test — do not model a
  // test of that one on this one. See apps/api/tests/unit/auth.test.ts.
  it('accepts configured and absent origins but rejects other browser origins', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const acceptedOrigins = ['http://localhost:3001', 'http://127.0.0.1:3001'];

    for (const origin of acceptedOrigins) {
      const client = connect(wsUrl, { Cookie: user.cookie, Origin: origin });
      await client.opened;
      expect(await client.nextMessage()).toEqual({ type: 'ready' });
    }

    const diagnosticClient = connect(wsUrl, { Cookie: user.cookie });
    await diagnosticClient.opened;
    expect(await diagnosticClient.nextMessage()).toEqual({ type: 'ready' });

    // `http://localhost:5173` is in the rejected set on purpose: the Vite dev
    // server that owned it is gone, and the API serves the frontend itself.
    for (const origin of ['https://attacker.example', 'http://localhost:5173']) {
      const rejectedClient = connect(wsUrl, { Cookie: user.cookie, Origin: origin });
      await rejectedClient.opened;
      expect(await rejectedClient.nextMessage()).toEqual({
        type: 'error',
        error: 'Origin is not allowed',
        code: ERROR_CODES.PERMISSION_DENIED,
      });
      expect((await rejectedClient.closed).code).toBe(REALTIME_CLOSE_CODES.FORBIDDEN);
    }
  });

  // The handshake reads cfg.corsOrigins per connection, so this asserts only
  // that the origin is reachable because server.allowedOrigins named it. The
  // ordering half — config installed *after* the routes exist — is the test
  // below.
  it('accepts an origin configured through server.allowedOrigins', async () => {
    loadConfigForTest({
      auth: { secret: 'test-secret-at-least-32-characters-long', url: 'http://localhost:3001' },
      server: {
        host: '0.0.0.0',
        port: 3001,
        publicUrl: '',
        allowedOrigins: ['https://split.example.com'],
      },
      security: { trustProxy: false, allowDirectLoopback: true, allowSignUp: true },
    });

    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);

    const configuredClient = connect(wsUrl, {
      Cookie: user.cookie,
      Origin: 'https://split.example.com',
    });
    await configuredClient.opened;
    expect(await configuredClient.nextMessage()).toEqual({ type: 'ready' });

    const rejectedClient = connect(wsUrl, {
      Cookie: user.cookie,
      Origin: 'https://attacker.example',
    });
    await rejectedClient.opened;
    expect(await rejectedClient.nextMessage()).toEqual({
      type: 'error',
      error: 'Origin is not allowed',
      code: ERROR_CODES.PERMISSION_DENIED,
    });
    expect((await rejectedClient.closed).code).toBe(REALTIME_CLOSE_CODES.FORBIDDEN);
  });

  // The snapshot bug, inverted: build the routes first, name the origin second.
  // `realtimeRoutes` in app.ts is a module-scope instance built at first
  // import, long before a split deployment's config file is read — and under
  // the unisolated integration lane, before whichever test file happens to load
  // its own config. A Set captured at construction rejects this handshake.
  it('accepts an origin the config gains after the routes were built', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);

    loadConfigForTest({
      auth: { secret: 'test-secret-at-least-32-characters-long', url: 'http://localhost:3001' },
      server: {
        host: '0.0.0.0',
        port: 3001,
        publicUrl: '',
        allowedOrigins: ['https://late.example.com'],
      },
    });

    const configuredClient = connect(wsUrl, {
      Cookie: user.cookie,
      Origin: 'https://late.example.com',
    });
    await configuredClient.opened;
    expect(await configuredClient.nextMessage()).toEqual({ type: 'ready' });
  });

  // The inverse direction, so "read it per connection" cannot degrade into
  // "trust everything": an origin no config ever named is still rejected after
  // the routes have been serving.
  it('still rejects an origin no config named', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);

    const rejectedClient = connect(wsUrl, {
      Cookie: user.cookie,
      Origin: 'https://attacker.example',
    });
    await rejectedClient.opened;
    expect(await rejectedClient.nextMessage()).toEqual({
      type: 'error',
      error: 'Origin is not allowed',
      code: ERROR_CODES.PERMISSION_DENIED,
    });
    expect((await rejectedClient.closed).code).toBe(REALTIME_CLOSE_CODES.FORBIDDEN);
  });

  it('responds to application-level ping messages', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'ping' });

    expect(await client.nextMessage()).toEqual({ type: 'pong' });
  });
});

describe('realtime WebSocket subscriptions', () => {
  it('charges the HTTP limit for upgrades, not for realtime messages', async () => {
    const limiter = rateLimit({ max: 1, windowMs: 60_000 });
    const { httpUrl, wsUrl } = await startServer(
      { resolveSession: resolveRateLimitFixtureSession, now: () => 10_000 },
      { limiter }
    );
    const client = connect(wsUrl);

    await client.opened;
    expect(await client.nextMessage()).toEqual({ type: 'ready' });
    send(client.socket, { type: 'subscribe', topics: [ACTIVITY_TOPIC] });
    expect(await client.nextMessage()).toEqual({ type: 'subscribed', topics: [ACTIVITY_TOPIC] });
    send(client.socket, { type: 'ping' });
    expect(await client.nextMessage()).toEqual({ type: 'pong' });

    const response = await fetch(`${httpUrl}/api/realtime-scope-probe`);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: 'Too many requests, please try again later.',
      code: ERROR_CODES.RATE_LIMITED,
    });

    const rejectedUpgrade = await fetch(`${httpUrl}/api/ws`, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
      },
    });
    expect(rejectedUpgrade.status).toBe(429);
    expect(await rejectedUpgrade.json()).toEqual({
      error: 'Too many requests, please try again later.',
      code: ERROR_CODES.RATE_LIMITED,
    });

    // The route's own message budget remains active after the HTTP upgrade.
    for (let index = 0; index < 18; index += 1) {
      send(client.socket, { type: 'ping' });
      expect(await client.nextMessage()).toEqual({ type: 'pong' });
    }
    send(client.socket, { type: 'ping' });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime message rate exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.RATE_LIMITED);
  });

  it('delivers user-scoped environment invalidations without a resource ownership lookup', async () => {
    const { bus, httpUrl, wsUrl } = await startServer();
    const firstUser = await signUp(httpUrl);
    const secondUser = await signUp(httpUrl);
    const firstClient = connect(wsUrl, { Cookie: firstUser.cookie });
    const secondClient = connect(wsUrl, { Cookie: secondUser.cookie });

    await Promise.all([firstClient.opened, secondClient.opened]);
    await Promise.all([firstClient.nextMessage(), secondClient.nextMessage()]);
    send(firstClient.socket, { type: 'subscribe', topics: [ENVIRONMENTS_TOPIC] });
    send(secondClient.socket, { type: 'subscribe', topics: [ENVIRONMENTS_TOPIC] });
    expect(await firstClient.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [ENVIRONMENTS_TOPIC],
    });
    expect(await secondClient.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [ENVIRONMENTS_TOPIC],
    });

    bus.publish(firstUser.id, { type: 'invalidate', topic: ENVIRONMENTS_TOPIC });
    expect(await firstClient.nextMessage()).toEqual({
      type: 'invalidate',
      topic: ENVIRONMENTS_TOPIC,
    });
    await Bun.sleep(50);
    expect(secondClient.messages.some((message) => message.type === 'invalidate')).toBe(false);

    bus.publish(secondUser.id, { type: 'invalidate', topic: ENVIRONMENTS_TOPIC });
    expect(await secondClient.nextMessage()).toEqual({
      type: 'invalidate',
      topic: ENVIRONMENTS_TOPIC,
    });
  });

  it('carries external-agent refreshes on their own topic, not the environments one', async () => {
    // The two must stay distinct on the wire. Environment invalidation drops the
    // hub's discovery cache; a background probe announcing itself through that
    // topic would delete the answer it had just written and induce the next
    // probe. A subscriber to one must therefore not receive the other.
    const { bus, httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [EXTERNAL_AGENTS_TOPIC] });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [EXTERNAL_AGENTS_TOPIC],
    });

    bus.publish(user.id, { type: 'invalidate', topic: ENVIRONMENTS_TOPIC });
    await Bun.sleep(50);
    expect(client.messages.some((message) => message.type === 'invalidate')).toBe(false);

    bus.publish(user.id, { type: 'invalidate', topic: EXTERNAL_AGENTS_TOPIC });
    expect(await client.nextMessage()).toEqual({
      type: 'invalidate',
      topic: EXTERNAL_AGENTS_TOPIC,
    });

    send(client.socket, { type: 'unsubscribe', topics: [EXTERNAL_AGENTS_TOPIC] });
    await Bun.sleep(50);
    bus.publish(user.id, { type: 'invalidate', topic: EXTERNAL_AGENTS_TOPIC });
    await Bun.sleep(50);
    expect(client.messages.filter((message) => message.type === 'invalidate')).toHaveLength(1);
  });

  it('carries chat-list refreshes on the chats topic, not the activity one', async () => {
    // The chat list and the activity feed each refetch on every frame they get,
    // so a subscriber to one must not receive the other's frames.
    const { bus, httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [CHATS_TOPIC] });
    expect(await client.nextMessage()).toEqual({ type: 'subscribed', topics: [CHATS_TOPIC] });

    bus.publish(user.id, { type: 'invalidate', topic: ACTIVITY_TOPIC });
    await Bun.sleep(50);
    expect(client.messages.some((message) => message.type === 'invalidate')).toBe(false);

    bus.publish(user.id, { type: 'invalidate', topic: CHATS_TOPIC });
    expect(await client.nextMessage()).toEqual({ type: 'invalidate', topic: CHATS_TOPIC });
  });

  it('lets a signed-in tab subscribe to chat activity', async () => {
    const { bus, httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [CHAT_ACTIVITY_TOPIC] });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [CHAT_ACTIVITY_TOPIC],
    });

    bus.publish(user.id, { type: 'invalidate', topic: CHAT_ACTIVITY_TOPIC });
    expect(await client.nextMessage()).toEqual({ type: 'invalidate', topic: CHAT_ACTIVITY_TOPIC });
  });

  it('delivers settings invalidations only to subscribed sockets for the same user', async () => {
    const { bus, httpUrl, wsUrl } = await startServer();
    const firstUser = await signUp(httpUrl);
    const secondUser = await signUp(httpUrl);
    const firstClient = connect(wsUrl, { Cookie: firstUser.cookie });
    const secondClient = connect(wsUrl, { Cookie: secondUser.cookie });

    await Promise.all([firstClient.opened, secondClient.opened]);
    await Promise.all([firstClient.nextMessage(), secondClient.nextMessage()]);
    send(firstClient.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    send(secondClient.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    expect(await firstClient.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [SETTINGS_TOPIC],
    });
    expect(await secondClient.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [SETTINGS_TOPIC],
    });

    bus.publish(firstUser.id, {
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['app'],
    });
    expect(await firstClient.nextMessage()).toEqual({
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['app'],
    });
    await Bun.sleep(50);
    expect(secondClient.messages.some((message) => message.type === 'invalidate')).toBe(false);

    bus.publish(secondUser.id, {
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['provider'],
    });
    expect(await secondClient.nextMessage()).toEqual({
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['provider'],
    });
  });

  it('relays the writer id of a settings invalidation to every socket of the same user', async () => {
    const { bus, httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    // Two tabs of one account: the id is what lets each tell its own echo apart.
    const writerTab = connect(wsUrl, { Cookie: user.cookie });
    const otherTab = connect(wsUrl, { Cookie: user.cookie });

    await Promise.all([writerTab.opened, otherTab.opened]);
    await Promise.all([writerTab.nextMessage(), otherTab.nextMessage()]);
    send(writerTab.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    send(otherTab.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    await Promise.all([writerTab.nextMessage(), otherTab.nextMessage()]);

    bus.publish(user.id, {
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['app'],
      writerId: 'tab-writer-1',
    });

    const expected: RealtimeServerMessage = {
      type: 'invalidate',
      topic: SETTINGS_TOPIC,
      scopes: ['app'],
      writerId: 'tab-writer-1',
    };
    expect(await writerTab.nextMessage()).toEqual(expected);
    expect(await otherTab.nextMessage()).toEqual(expected);
  });

  it('authorizes owned git topics without revealing foreign chats', async () => {
    const { bus, httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const otherUser = await signUp(httpUrl);
    const ownedChat = await createChat({ title: 'Owned', userId: user.id }, getDb());
    const foreignChat = await createChat({ title: 'Foreign', userId: otherUser.id }, getDb());
    const ownedTopic = gitTopic(ownedChat.id);
    const foreignTopic = gitTopic(foreignChat.id);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, {
      type: 'subscribe',
      topics: [ownedTopic, foreignTopic],
    });

    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime topic is unavailable',
      code: ERROR_CODES.NOT_FOUND,
    });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [ownedTopic],
    });
    bus.publish(user.id, {
      type: 'invalidate',
      topic: ownedTopic,
      scopes: ['state'],
    });
    expect(await client.nextMessage()).toEqual({
      type: 'invalidate',
      topic: ownedTopic,
      scopes: ['state'],
    });

    const beforeForeignPublish = client.messages.length;
    bus.publish(user.id, {
      type: 'invalidate',
      topic: foreignTopic,
      scopes: ['state'],
    });
    await Bun.sleep(50);
    expect(client.messages).toHaveLength(beforeForeignPublish);
  });

  it('delivers repo frames to every socket of the owner and to no other user, with no ownership lookup', async () => {
    // A repo key is an opaque digest and the bus is user-scoped, so a stranger
    // who subscribes to a key they guessed still receives only their own frames.
    const { bus, httpUrl, wsUrl } = await startServer({
      ownsChat: () => Promise.reject(new Error('repo topics must not look up chat ownership')),
    });
    const owner = await signUp(httpUrl);
    const stranger = await signUp(httpUrl);
    const topic = repoTopic('Ab3_-sharedKey');
    const ownerFirstTab = connect(wsUrl, { Cookie: owner.cookie });
    const ownerSecondTab = connect(wsUrl, { Cookie: owner.cookie });
    const strangerTab = connect(wsUrl, { Cookie: stranger.cookie });

    await Promise.all([ownerFirstTab.opened, ownerSecondTab.opened, strangerTab.opened]);
    await Promise.all([
      ownerFirstTab.nextMessage(),
      ownerSecondTab.nextMessage(),
      strangerTab.nextMessage(),
    ]);
    for (const client of [ownerFirstTab, ownerSecondTab, strangerTab]) {
      send(client.socket, { type: 'subscribe', topics: [topic] });
      expect(await client.nextMessage()).toEqual({ type: 'subscribed', topics: [topic] });
    }

    bus.publish(owner.id, { type: 'invalidate', topic, scopes: ['state', 'github'] });
    const frame: RealtimeServerMessage = {
      type: 'invalidate',
      topic,
      scopes: ['state', 'github'],
    };
    expect(await ownerFirstTab.nextMessage()).toEqual(frame);
    expect(await ownerSecondTab.nextMessage()).toEqual(frame);
    await Bun.sleep(50);
    expect(strangerTab.messages.some((message) => message.type === 'invalidate')).toBe(false);

    // Unsubscribing stops delivery for that socket only.
    send(ownerFirstTab.socket, { type: 'unsubscribe', topics: [topic] });
    await Bun.sleep(50);
    bus.publish(owner.id, { type: 'invalidate', topic });
    expect(await ownerSecondTab.nextMessage()).toEqual({ type: 'invalidate', topic });
    await Bun.sleep(50);
    expect(ownerFirstTab.messages.filter((message) => message.type === 'invalidate')).toHaveLength(
      1
    );
  });

  it('rejects a malformed repo topic as unsupported and keeps the socket open', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: ['repo:/home/user/project'] });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Unsupported realtime topic',
      code: ERROR_CODES.UNSUPPORTED,
    });

    send(client.socket, { type: 'ping' });
    expect(await client.nextMessage()).toEqual({ type: 'pong' });
  });

  it('acknowledges idempotent re-subscribe of already-active topics', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [SETTINGS_TOPIC],
    });

    send(client.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [SETTINGS_TOPIC],
    });
  });

  it('acknowledges topic activation only after ownership commits', async () => {
    let releaseOwnership: (() => void) | undefined;
    const ownershipGate = new Promise<void>((resolve) => {
      releaseOwnership = resolve;
    });
    const { bus, httpUrl, wsUrl } = await startServer({
      ownsChat: async () => {
        await ownershipGate;
        return true;
      },
    });
    const user = await signUp(httpUrl);
    const topic = gitTopic('gated-ack');
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [topic] });
    await Bun.sleep(20);

    bus.publish(user.id, { type: 'invalidate', topic, scopes: ['state'] });
    await Bun.sleep(20);
    expect(client.messages.some((message) => message.type === 'invalidate')).toBe(false);
    expect(client.messages.some((message) => message.type === 'subscribed')).toBe(false);

    releaseOwnership?.();
    expect(await client.nextMessage()).toEqual({ type: 'subscribed', topics: [topic] });

    bus.publish(user.id, { type: 'invalidate', topic, scopes: ['branches'] });
    expect(await client.nextMessage()).toEqual({
      type: 'invalidate',
      topic,
      scopes: ['branches'],
    });
  });

  it('makes unsubscribe idempotent and removes the bus listener on close', async () => {
    const underlyingBus = createRealtimeBus();
    let activeListeners = 0;
    const trackingBus: RealtimeBus = {
      publish: underlyingBus.publish,
      broadcast: underlyingBus.broadcast,
      subscribe(userId, listener) {
        activeListeners += 1;
        const unsubscribe = underlyingBus.subscribe(userId, listener);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          activeListeners -= 1;
          unsubscribe();
        };
      },
    };
    const { bus, httpUrl, wsUrl } = await startServer({ bus: trackingBus });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    expect(activeListeners).toBe(1);
    send(client.socket, { type: 'subscribe', topics: [SETTINGS_TOPIC] });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: [SETTINGS_TOPIC],
    });
    send(client.socket, { type: 'unsubscribe', topics: [SETTINGS_TOPIC] });
    send(client.socket, { type: 'unsubscribe', topics: [SETTINGS_TOPIC] });
    // The server answers frames in order, so this reply follows both unsubscribes.
    const unsupported = { type: 'error', error: 'Unsupported realtime topic' };
    send(client.socket, { type: 'subscribe', topics: ['barrier'] });
    expect(await client.nextMessage()).toMatchObject(unsupported);

    const beforePublish = client.messages.length;
    bus.publish(user.id, { type: 'invalidate', topic: SETTINGS_TOPIC });
    // A delivered invalidation would be sent before the reply to this frame.
    send(client.socket, { type: 'subscribe', topics: ['barrier'] });
    expect(await client.nextMessage()).toMatchObject(unsupported);
    expect(client.messages).toHaveLength(beforePublish + 1);

    client.socket.close();
    await client.closed;
    await waitUntil(() => activeListeners === 0, 'no bus listener after the socket closed');
    expect(() => bus.publish(user.id, { type: 'invalidate', topic: SETTINGS_TOPIC })).not.toThrow();
  });
});

describe('realtime WebSocket protocol errors', () => {
  it('reports unknown topics without closing the socket', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: ['unknown'] });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Unsupported realtime topic',
      code: ERROR_CODES.UNSUPPORTED,
    });

    send(client.socket, { type: 'ping' });
    expect(await client.nextMessage()).toEqual({ type: 'pong' });
  });

  it('returns validation once and closes the second malformed message with 4400', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [] });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Invalid realtime message',
      code: ERROR_CODES.VALIDATION,
    });

    send(client.socket, '{malformed-json');
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Invalid realtime message',
      code: ERROR_CODES.VALIDATION,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.INVALID_MESSAGE);
  });

  it('closes unexpected handler failures with 1011', async () => {
    const { httpUrl, wsUrl } = await startServer({
      ownsChat: () => Promise.reject(new Error('database unavailable')),
    });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: [gitTopic('chat-1')] });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Unexpected realtime server error',
      code: ERROR_CODES.INTERNAL,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.INTERNAL_ERROR);
  });
});

describe('realtime WebSocket limits', () => {
  it('caps user connections at eight and recovers the released slot', async () => {
    const { httpUrl, wsUrl } = await startServer();
    const user = await signUp(httpUrl);
    const accepted = Array.from({ length: 8 }, () => connect(wsUrl, { Cookie: user.cookie }));

    for (const client of accepted) {
      await client.opened;
      expect(await client.nextMessage()).toEqual({ type: 'ready' });
    }

    const rejected = connect(wsUrl, { Cookie: user.cookie });
    await rejected.opened;
    expect(await rejected.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime connection limit exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });
    expect((await rejected.closed).code).toBe(REALTIME_CLOSE_CODES.RATE_LIMITED);

    accepted[0]?.socket.close();
    await accepted[0]?.closed;
    const replacement = connect(wsUrl, { Cookie: user.cookie });
    await replacement.opened;
    expect(await replacement.nextMessage()).toEqual({ type: 'ready' });
  });

  it('rejects subscription operations atomically above 64 active topics', async () => {
    const { bus, httpUrl, wsUrl } = await startServer({
      ownsChat: () => Promise.resolve(true),
    });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });
    const topics = Array.from({ length: 64 }, (_, index) => gitTopic(`chat-${index}`));

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: topics.slice(0, 32) });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: topics.slice(0, 32),
    });
    send(client.socket, { type: 'subscribe', topics: topics.slice(32) });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: topics.slice(32),
    });

    const overflowTopics = [gitTopic('overflow-a'), gitTopic('overflow-b')];
    send(client.socket, { type: 'subscribe', topics: overflowTopics });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime subscription limit exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });

    const beforeOverflowPublish = client.messages.length;
    bus.publish(user.id, {
      type: 'invalidate',
      topic: overflowTopics[0] as string,
      scopes: ['state'],
    });
    await Bun.sleep(50);
    expect(client.messages).toHaveLength(beforeOverflowPublish);

    bus.publish(user.id, {
      type: 'invalidate',
      topic: topics[63] as string,
      scopes: ['state'],
    });
    expect(await client.nextMessage()).toEqual({
      type: 'invalidate',
      topic: topics[63],
      scopes: ['state'],
    });
  });

  it('serializes overlapping subscribe frames so jointly overflowing batches stay under 64', async () => {
    let ownershipGate: Promise<void> = Promise.resolve();
    let releaseOwnership: (() => void) | undefined;
    let gateOwnership = false;
    let ownershipStarted = 0;

    const { bus, httpUrl, wsUrl } = await startServer({
      ownsChat: async () => {
        ownershipStarted += 1;
        if (gateOwnership) await ownershipGate;
        return true;
      },
    });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });
    const seeded = Array.from({ length: 16 }, (_, index) => gitTopic(`seed-${index}`));
    const firstBatch = Array.from({ length: 32 }, (_, index) => gitTopic(`first-${index}`));
    const secondBatch = Array.from({ length: 32 }, (_, index) => gitTopic(`second-${index}`));

    await client.opened;
    await client.nextMessage();
    send(client.socket, { type: 'subscribe', topics: seeded });
    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: seeded,
    });

    ownershipGate = new Promise<void>((resolve) => {
      releaseOwnership = resolve;
    });
    gateOwnership = true;
    ownershipStarted = 0;

    send(client.socket, { type: 'subscribe', topics: firstBatch });
    send(client.socket, { type: 'subscribe', topics: secondBatch });

    // Without per-socket serialization both frames would start ownership work
    // against the seeded topic set and both commit past 64 active topics.
    const deadline = Date.now() + 2_000;
    while (ownershipStarted < 1 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(ownershipStarted).toBeGreaterThanOrEqual(1);
    expect(ownershipStarted).toBeLessThanOrEqual(32);
    releaseOwnership?.();

    expect(await client.nextMessage()).toEqual({
      type: 'subscribed',
      topics: firstBatch,
    });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime subscription limit exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });

    const beforeSecondPublish = client.messages.length;
    bus.publish(user.id, {
      type: 'invalidate',
      topic: secondBatch[0] as string,
      scopes: ['state'],
    });
    await Bun.sleep(50);
    expect(client.messages).toHaveLength(beforeSecondPublish);

    bus.publish(user.id, {
      type: 'invalidate',
      topic: firstBatch[0] as string,
      scopes: ['state'],
    });
    expect(await client.nextMessage()).toEqual({
      type: 'invalidate',
      topic: firstBatch[0],
      scopes: ['state'],
    });
  });

  it('closes the twenty-first message in one second and releases the connection slot', async () => {
    const fixedTime = 10_000;
    const { httpUrl, wsUrl } = await startServer({ now: () => fixedTime });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();
    for (let index = 0; index < 20; index += 1) {
      send(client.socket, { type: 'ping' });
    }
    for (let index = 0; index < 20; index += 1) {
      expect(await client.nextMessage()).toEqual({ type: 'pong' });
    }

    send(client.socket, { type: 'ping' });
    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime message rate exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.RATE_LIMITED);

    const replacement = connect(wsUrl, { Cookie: user.cookie });
    await replacement.opened;
    expect(await replacement.nextMessage()).toEqual({ type: 'ready' });
  });

  it('rate-limits on admission so slow subscribe work cannot bypass the window', async () => {
    let clock = 10_000;
    let ownershipGate: Promise<void> = Promise.resolve();
    let releaseOwnership: (() => void) | undefined;
    let gateOwnership = false;
    let ownershipCalls = 0;

    const { httpUrl, wsUrl } = await startServer({
      now: () => clock,
      ownsChat: async () => {
        ownershipCalls += 1;
        if (gateOwnership) await ownershipGate;
        // Advance the clock only after a frame finishes authorization. Rate
        // checks that run after enqueue would see a fresh window per frame.
        clock += 60;
        return true;
      },
    });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();

    ownershipGate = new Promise<void>((resolve) => {
      releaseOwnership = resolve;
    });
    gateOwnership = true;
    ownershipCalls = 0;

    for (let index = 0; index < 25; index += 1) {
      send(client.socket, { type: 'subscribe', topics: [gitTopic(`burst-${index}`)] });
    }

    const deadline = Date.now() + 2_000;
    while (ownershipCalls < 1 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(ownershipCalls).toBe(1);

    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime message rate exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.RATE_LIMITED);

    releaseOwnership?.();
    await Bun.sleep(50);
    // Queued frames after cleanup must not start more ownership work.
    expect(ownershipCalls).toBe(1);
  });

  it('closes when pending messages already fill the per-socket queue', async () => {
    let clock = 10_000;
    let ownershipGate: Promise<void> = Promise.resolve();
    let releaseOwnership: (() => void) | undefined;
    let gateOwnership = false;
    let ownershipCalls = 0;

    const { httpUrl, wsUrl } = await startServer({
      now: () => clock,
      ownsChat: async () => {
        ownershipCalls += 1;
        if (gateOwnership) await ownershipGate;
        return true;
      },
    });
    const user = await signUp(httpUrl);
    const client = connect(wsUrl, { Cookie: user.cookie });

    await client.opened;
    await client.nextMessage();

    ownershipGate = new Promise<void>((resolve) => {
      releaseOwnership = resolve;
    });
    gateOwnership = true;
    ownershipCalls = 0;

    for (let index = 0; index < 20; index += 1) {
      send(client.socket, { type: 'subscribe', topics: [gitTopic(`queued-${index}`)] });
    }

    const deadline = Date.now() + 2_000;
    while (ownershipCalls < 1 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(ownershipCalls).toBe(1);

    clock += 1_000;
    send(client.socket, { type: 'subscribe', topics: [gitTopic('overflow-queue')] });

    expect(await client.nextMessage()).toEqual({
      type: 'error',
      error: 'Realtime message queue limit exceeded',
      code: ERROR_CODES.RATE_LIMITED,
    });
    expect((await client.closed).code).toBe(REALTIME_CLOSE_CODES.RATE_LIMITED);

    releaseOwnership?.();
  });
});
