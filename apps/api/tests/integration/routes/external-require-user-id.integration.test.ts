import { afterEach, describe, expect, it } from 'bun:test';

import { Elysia } from 'elysia';

import { createExternalAgentRoutes } from '../../../src/modules/external-agents/http/external-agent-routes';
import { requireUserId } from '../../../src/modules/external-agents/http/require-user-id';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';

const WHO = 'http://localhost/who';

let restoreAuth: (() => void) | undefined;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = undefined;
});

function appFor(id: string, ...plugins: Parameters<typeof createApiTestApp>) {
  const { app, restore } = createAuthenticatedApiTestApp(
    { id, name: 'Test', email: 'test@example.com' },
    ...plugins
  );
  restoreAuth = restore;
  return app;
}

const whoRoute = () => new Elysia().use(requireUserId).get('/who', ({ userId }) => ({ userId }));

describe('requireUserId', () => {
  it('hands the signed-in user to the route', async () => {
    const response = await appFor('user-1', whoRoute()).handle(new Request(WHO));

    expect(await response.json()).toEqual({ userId: 'user-1' });
  });

  it("answers a request with no session with requireAuth's own 401", async () => {
    const response = await createApiTestApp(whoRoute()).handle(new Request(WHO));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: { error: 'Unauthorized', code: 'UNAUTHORIZED' },
    });
  });

  it('refuses an empty user id before it can widen a reap to every user', async () => {
    const reaped: unknown[] = [];
    const routes = createExternalAgentRoutes({
      sessions: {
        reapScope: (scope) => {
          reaped.push(scope);
          return Promise.resolve();
        },
      },
    });

    const response = await appFor('', routes).handle(
      new Request('http://localhost/external-agents/codex/disclosure', { method: 'DELETE' })
    );

    expect({ status: response.status, reaped }).toEqual({ status: 401, reaped: [] });
    expect(await response.json()).toEqual({
      error: 'Authentication required.',
      code: 'UNAUTHORIZED',
    });
  });
});
