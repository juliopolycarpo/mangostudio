/**
 * Every route of the real app refuses a caller without a login. A route module that
 * forgets `requireAuth` compiles, works in the browser and is open to the network, so
 * a new route is open by default and only this walk notices.
 *
 * Each request carries input its schemas accept: Elysia validates before the login
 * check, and a 422 would hide a route that has none.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { REALTIME_CLOSE_CODES } from '@mangostudio/shared/realtime';

import { app } from '../../../src/app';
import { FORM_BODY_ROUTES } from '../../support/fixtures/strict-body-routes';
import { listenOnEphemeralPort, stopEphemeralServer } from '../../support/listen-ephemeral';
import {
  baselineBodyFor,
  baselineQueryFor,
  concretePath,
  type RegisteredRoute,
  registeredRoutes,
} from '../../support/route-samples';

interface OpenRoute {
  readonly status: number;
  readonly reason: string;
}

const PREFLIGHT = 'A browser sends a CORS preflight without cookies.';
const API_DOCUMENTATION = 'Describes the API and holds no data of an account.';
const CONTROL = 'For the CLI on this machine: needs the control token and a loopback caller.';

/** The routes that answer without a login, and why. Adding one is a decision to make in review. */
const OPEN_ROUTES: Readonly<Record<string, OpenRoute>> = {
  'OPTIONS /': { status: 204, reason: PREFLIGHT },
  'OPTIONS /*': { status: 204, reason: PREFLIGHT },
  'GET /scalar': { status: 200, reason: API_DOCUMENTATION },
  'GET /scalar/json': { status: 200, reason: API_DOCUMENTATION },
  'GET /api/health': { status: 200, reason: 'Load balancers and the CLI ask whether it runs.' },
  'GET /api/auth/ok': { status: 200, reason: 'Says that the auth routes are mounted.' },
  'GET /api/auth/sign-up-status': {
    status: 200,
    reason: 'The login page asks whether to offer a sign-up.',
  },
  '* /api/auth/*': {
    status: 404,
    reason: 'Better Auth: signing in starts here, and it checks the session where one is needed.',
  },
  'POST /api/control/shutdown': { status: 403, reason: CONTROL },
  'POST /api/control/reset-password': { status: 403, reason: CONTROL },
  'GET /api/control/accounts': { status: 403, reason: CONTROL },
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function formBody(): FormData {
  const form = new FormData();
  form.set('chatId', 'sample');
  for (const field of ['image', 'file']) form.set(field, new File([PNG], 'a.png'));
  return form;
}

function requestFor(route: RegisteredRoute): Request {
  const method = route.method === '*' ? 'GET' : route.method;
  const url = `http://localhost${concretePath(route)}${baselineQueryFor(route)}`;
  if (!route.body) return new Request(url, { method });
  if (FORM_BODY_ROUTES.includes(route.key)) return new Request(url, { method, body: formBody() });
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(baselineBodyFor(route)),
  });
}

const routes = registeredRoutes(app);
const socketRoutes = routes.filter(({ method }) => method === 'WS');
const httpRoutes = routes.filter(({ method }) => method !== 'WS');

describe('a caller without a login', () => {
  let port: number;

  beforeAll(async () => {
    port = await listenOnEphemeralPort(app);
  });

  afterAll(() => stopEphemeralServer(app));

  it('finds the route table', () => {
    expect(httpRoutes.length).toBeGreaterThan(200);
    expect(socketRoutes.length).toBeGreaterThan(2);
  });

  it('gets 401 from every HTTP route except the listed ones', async () => {
    const answered: Record<string, number> = {};
    for (const route of httpRoutes) {
      const { status } = await app.handle(requestFor(route));
      if (status !== 401) answered[route.key] = status;
    }

    const listed = Object.entries(OPEN_ROUTES).map(([key, { status }]) => [key, status]);
    // Add `requireAuth` to a route that appears here. A 422 means the walk sent it input
    // it does not accept: give it a sample in `strict-body-routes.ts`.
    expect(answered).toEqual(Object.fromEntries(listed));
  });

  it('is disconnected by every WebSocket route', async () => {
    const closed: Record<string, number> = {};
    for (const route of socketRoutes) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${concretePath(route)}`);
      closed[route.path] = await new Promise((resolve) => {
        socket.onclose = ({ code }) => resolve(code);
      });
    }

    const refused = socketRoutes.map(({ path }) => [path, REALTIME_CLOSE_CODES.UNAUTHORIZED]);
    expect(closed).toEqual(Object.fromEntries(refused));
  });
});
