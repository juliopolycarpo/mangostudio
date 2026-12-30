import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import type { HubPasswordResetBody } from '@mangostudio/shared/auth';
import { Elysia } from 'elysia';

import { app } from '../../../src/app';
import {
  createHubControlToken,
  currentHubControlToken,
  HUB_ACCOUNTS_PATH,
  HUB_CONTROL_TOKEN_HEADER,
  HUB_PASSWORD_RESET_PATH,
  HUB_SHUTDOWN_PATH,
  hubControlTokenMatches,
  issueHubControlToken,
  resetHubControlTokenForTest,
} from '../../../src/lib/hub-control';
import { createHubControlRoutes } from '../../../src/routes/hub-control';
import {
  registerShutdownHandler,
  resetShutdownRequestForTest,
} from '../../../src/server/shutdown-request';
import { listenOnEphemeralPort } from '../../support/listen-ephemeral';

const TOKEN = 'a-control-token-only-the-state-file-holds';

/** A hub without accounts, for the tests that only ask it to stop. */
const NO_ACCOUNTS = {
  listAccounts: () => Promise.resolve([]),
  resetPassword: () => Promise.resolve(null),
};

/** Builds the route with a recording shutdown and a scripted socket peer. */
function routeUnderTest(options: { token?: string; peer?: string } = {}) {
  const shutdowns: number[] = [];
  const routes = createHubControlRoutes({
    ...NO_ACCOUNTS,
    token: () => ('token' in options ? options.token : TOKEN),
    shutdown: () => shutdowns.push(Date.now()),
    peerAddress: () => options.peer ?? '127.0.0.1',
  });
  const handle = (headers: Record<string, string>) =>
    new Elysia({ prefix: '/api' })
      .use(routes)
      .handle(new Request(`http://localhost${HUB_SHUTDOWN_PATH}`, { method: 'POST', headers }));
  /** The route schedules the stop after it answers; let that timer run. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  return { handle, shutdowns, settle };
}

describe('POST /api/control/shutdown', () => {
  it('starts the shutdown for a loopback peer that presents the token', async () => {
    const { handle, shutdowns, settle } = routeUnderTest();

    const response = await handle({ [HUB_CONTROL_TOKEN_HEADER]: TOKEN });
    await settle();

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'stopping' });
    expect(shutdowns.length, 'expected exactly one shutdown after an accepted request').toBe(1);
  });

  it('answers a loopback peer with no token 401 and does not shut down', async () => {
    const { handle, shutdowns, settle } = routeUnderTest();

    const response = await handle({});
    await settle();

    expect(response.status).toBe(401);
    expect(shutdowns).toEqual([]);
  });

  it('answers a wrong token 401 and does not shut down', async () => {
    const { handle, shutdowns, settle } = routeUnderTest();

    const response = await handle({ [HUB_CONTROL_TOKEN_HEADER]: `${TOKEN}-but-wrong` });
    await settle();

    expect(response.status).toBe(401);
    expect(shutdowns).toEqual([]);
  });

  it('refuses every request while no token has been issued, even one carrying a header', async () => {
    const { handle, shutdowns, settle } = routeUnderTest({ token: undefined });

    const response = await handle({ [HUB_CONTROL_TOKEN_HEADER]: TOKEN });
    await settle();

    expect(response.status).toBe(401);
    expect(shutdowns).toEqual([]);
  });

  it('refuses a valid token from a non-loopback peer with 403', async () => {
    const { handle, shutdowns, settle } = routeUnderTest({ peer: '203.0.113.5' });

    const response = await handle({ [HUB_CONTROL_TOKEN_HEADER]: TOKEN });
    await settle();

    expect(response.status).toBe(403);
    expect(shutdowns, 'expected no shutdown for a peer at 203.0.113.5').toEqual([]);
  });

  it('refuses a valid token when the socket peer is unknown', async () => {
    const shutdowns: number[] = [];
    const routes = createHubControlRoutes({
      ...NO_ACCOUNTS,
      token: () => TOKEN,
      shutdown: () => shutdowns.push(1),
      peerAddress: () => undefined,
    });

    const response = await new Elysia({ prefix: '/api' }).use(routes).handle(
      new Request(`http://localhost${HUB_SHUTDOWN_PATH}`, {
        method: 'POST',
        headers: { [HUB_CONTROL_TOKEN_HEADER]: TOKEN },
      })
    );

    expect(response.status).toBe(403);
    expect(shutdowns).toEqual([]);
  });

  for (const proxyHeader of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip']) {
    it(`refuses a loopback peer that carries ${proxyHeader}: a reverse proxy on loopback fronts a remote caller`, async () => {
      const { handle, shutdowns, settle } = routeUnderTest();

      const response = await handle({
        [HUB_CONTROL_TOKEN_HEADER]: TOKEN,
        [proxyHeader]: '203.0.113.5',
      });
      await settle();

      expect(response.status).toBe(403);
      expect(shutdowns).toEqual([]);
    });
  }
});

describe('the account routes of /api/control', () => {
  const ADA = { id: 'ada', name: 'Ada', email: 'ada@example.test' };

  function accountRoutes(options: { peer?: string } = {}) {
    const resets: HubPasswordResetBody[] = [];
    const app = new Elysia({ prefix: '/api' }).use(
      createHubControlRoutes({
        token: () => TOKEN,
        shutdown: () => undefined,
        peerAddress: () => options.peer ?? '127.0.0.1',
        listAccounts: () => Promise.resolve([ADA]),
        resetPassword: (body) => {
          resets.push(body);
          return Promise.resolve(
            body.userId === ADA.id ? { endedSessionIds: ['one', 'two'], apiKeys: 3 } : null
          );
        },
      })
    );
    const request = (path: string, headers: Record<string, string>, body?: unknown) =>
      app.handle(
        new Request(`http://localhost${path}`, {
          method: body ? 'POST' : 'GET',
          headers: { ...headers, 'Content-Type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        })
      );
    return { request, resets };
  }

  const TOKEN_HEADER = { [HUB_CONTROL_TOKEN_HEADER]: TOKEN };
  const RESET = { userId: 'ada', password: 'a-new-password' };

  it('names the accounts and resets one for the token holder on this machine', async () => {
    const { request, resets } = accountRoutes();

    const listed = await request(HUB_ACCOUNTS_PATH, TOKEN_HEADER);
    const reset = await request(HUB_PASSWORD_RESET_PATH, TOKEN_HEADER, RESET);

    expect(await listed.json()).toEqual({ accounts: [ADA] });
    expect(await reset.json()).toEqual({ endedSessions: 2, apiKeys: 3 });
    expect(resets).toEqual([RESET]);
  });

  it.each<[string, { peer?: string }, Record<string, string>, number]>([
    ['without the token', {}, {}, 401],
    ['with a wrong token', {}, { [HUB_CONTROL_TOKEN_HEADER]: 'guessed' }, 401],
    ['from another machine', { peer: '203.0.113.5' }, TOKEN_HEADER, 403],
    ['through a proxy', {}, { ...TOKEN_HEADER, 'x-forwarded-for': '203.0.113.5' }, 403],
  ])('does nothing for a caller %s', async (_name, options, headers, status) => {
    const { request, resets } = accountRoutes(options);

    const listed = await request(HUB_ACCOUNTS_PATH, headers);
    const reset = await request(HUB_PASSWORD_RESET_PATH, headers, RESET);

    expect([listed.status, reset.status]).toEqual([status, status]);
    expect(await listed.text()).not.toContain(ADA.email);
    expect(resets).toEqual([]);
  });

  it('answers 404 for an unknown account and refuses a short password without echoing it', async () => {
    const { request, resets } = accountRoutes();

    const unknown = await request(HUB_PASSWORD_RESET_PATH, TOKEN_HEADER, {
      ...RESET,
      userId: 'nobody',
    });
    const short = await request(HUB_PASSWORD_RESET_PATH, TOKEN_HEADER, {
      ...RESET,
      password: 'tiny-pw',
    });

    expect([unknown.status, short.status]).toEqual([404, 422]);
    expect(await short.text()).not.toContain('tiny-pw');
    expect(resets.map(({ userId }) => userId)).toEqual(['nobody']);
  });
});

describe('POST /api/control/shutdown over a real socket', () => {
  const stops: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  /** Listens on an ephemeral port with the real socket-peer lookup (no injected peer). */
  async function listen(shutdowns: number[]) {
    const server = new Elysia({ prefix: '/api' }).use(
      createHubControlRoutes({
        ...NO_ACCOUNTS,
        token: () => TOKEN,
        shutdown: () => shutdowns.push(1),
      })
    );
    const port = await listenOnEphemeralPort(server);
    stops.push(() => server.stop(true));
    return `http://127.0.0.1:${port}${HUB_SHUTDOWN_PATH}`;
  }

  it('accepts the token from the loopback peer the socket reports', async () => {
    const shutdowns: number[] = [];
    const url = await listen(shutdowns);

    const response = await fetch(url, {
      method: 'POST',
      headers: { [HUB_CONTROL_TOKEN_HEADER]: TOKEN },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(response.status).toBe(202);
    expect(shutdowns.length).toBe(1);
  });

  it('refuses the same loopback request once it carries a proxy header', async () => {
    const shutdowns: number[] = [];
    const url = await listen(shutdowns);

    const response = await fetch(url, {
      method: 'POST',
      headers: { [HUB_CONTROL_TOKEN_HEADER]: TOKEN, 'x-forwarded-for': '203.0.113.5' },
    });

    expect(response.status).toBe(403);
    expect(shutdowns).toEqual([]);
  });
});

describe('the hub control route inside the application', () => {
  afterEach(() => {
    resetHubControlTokenForTest();
    resetShutdownRequestForTest();
  });

  /**
   * The real `app` on a real socket: every global hook (rate limit, API-key guard, error
   * handler, session middleware) sits in front of the route, and the peer is a true loopback
   * address. The shutdown it triggers ends in `process.exit`, which is replaced for the test.
   */
  async function listenRealApp() {
    const exits: (string | number | null | undefined)[] = [];
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exits.push(code);
    }) as typeof process.exit);
    const port = await listenOnEphemeralPort(app);
    return {
      url: `http://127.0.0.1:${port}${HUB_SHUTDOWN_PATH}`,
      exits,
      close: async () => {
        await app.stop(true);
        exitSpy.mockRestore();
      },
    };
  }

  it('answers 202 to the token holder with no session, and runs the registered graceful stop', async () => {
    const stops: string[] = [];
    registerShutdownHandler(() => {
      stops.push('graceful stop ran');
      return Promise.resolve();
    });
    const token = issueHubControlToken();
    const live = await listenRealApp();
    try {
      const response = await fetch(live.url, {
        method: 'POST',
        headers: { [HUB_CONTROL_TOKEN_HEADER]: token },
      });
      // The stop runs after the response, then exits.
      await new Promise<void>((resolve) => setTimeout(resolve, 50));

      expect(
        response.status,
        `expected 202 through the global middleware | received: ${response.status} ${await response.clone().text()}`
      ).toBe(202);
      expect(await response.json()).toEqual({ status: 'stopping' });
      expect(stops).toEqual(['graceful stop ran']);
      expect(live.exits).toEqual([0]);
    } finally {
      await live.close();
    }
  });

  it('answers 401, not a session error, to a loopback caller with no token', async () => {
    issueHubControlToken();
    const live = await listenRealApp();
    try {
      const response = await fetch(live.url, { method: 'POST' });

      expect(response.status).toBe(401);
      expect(((await response.json()) as { code: string }).code).toBe('UNAUTHORIZED');
      expect(live.exits).toEqual([]);
    } finally {
      await live.close();
    }
  });

  it('is mounted, needs no session, and refuses a caller without the token', async () => {
    issueHubControlToken();

    // `app.handle` carries no socket, so the peer is unknown and the request is refused as remote.
    const response = await app.handle(
      new Request(`http://localhost${HUB_SHUTDOWN_PATH}`, {
        method: 'POST',
        headers: { [HUB_CONTROL_TOKEN_HEADER]: currentHubControlToken() ?? '' },
      })
    );

    expect(response.status, 'expected 403 (route reached, peer not loopback), not 404 or 401').toBe(
      403
    );
  });
});

describe('hub control token', () => {
  afterEach(resetHubControlTokenForTest);

  it('mints 256-bit hex tokens that differ each time', () => {
    const first = createHubControlToken();
    const second = createHubControlToken();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
  });

  it('keeps the issued token for the route and nothing before it', () => {
    expect(currentHubControlToken()).toBeUndefined();

    const issued = issueHubControlToken();

    expect(currentHubControlToken()).toBe(issued);
  });

  it('matches only the identical token', () => {
    expect(hubControlTokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(hubControlTokenMatches(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(hubControlTokenMatches(TOKEN.slice(0, -1), TOKEN)).toBe(false);
    expect(hubControlTokenMatches('', TOKEN)).toBe(false);
    expect(hubControlTokenMatches(null, TOKEN)).toBe(false);
    expect(hubControlTokenMatches(TOKEN, undefined)).toBe(false);
    expect(hubControlTokenMatches(undefined, undefined)).toBe(false);
  });
});
