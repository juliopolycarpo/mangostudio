import { Elysia } from 'elysia';
import { websocket } from 'elysia/websocket';

import { getAuth, resetAuth } from '../../../src/auth';
import { getDb } from '../../../src/db/database';
import { getAuthSecretValidationMessage, getConfig } from '../../../src/lib/config';
import { REALTIME_WEBSOCKET_OPTIONS } from '../../../src/modules/realtime/http/realtime-routes';
import { closedBodies } from '../../../src/plugins/closed-bodies';
import { assertTestEnvironmentReady } from '../setup/test-environment';
import { useAuthStartupTracking } from './auth-startup';
import { closedResponses } from './closed-responses';
import { fakeGetSession } from './fake-get-session';
export type ApiTestPlugin = Parameters<Elysia['use']>[0];

// Belongs to the file that imports this module first. A lane without module isolation shares it
// with the files after that one, which is fine: nothing is torn down between them.
const trackAuthStartup = useAuthStartupTracking();

/**
 * Creates a minimal Elysia app with the given plugins for route tests.
 *
 * @param plugins - Plugins to register on the test app instance.
 * @returns An Elysia app configured for request handling in tests.
 */
export function createApiTestApp(...plugins: ApiTestPlugin[]) {
  assertTestEnvironmentReady('createApiTestApp');

  // WebSocket support is a plugin in Elysia 2, and both socket protocols are
  // built as independent route plugins. Registering it here keeps one builder
  // for every route test instead of a second, divergent socket-only one; it is
  // inert for the suites that never open a socket.
  // `closedBodies` is the body-strictness `app.ts` mounts on `/api`; it has to be
  // here, ahead of the plugins, or a route test would see Elysia's stripping.
  // `closedResponses` is test-only: an undeclared response key fails the test, as
  // it did on rc.4, where production now strips it.
  const app = new Elysia()
    .use(websocket(REALTIME_WEBSOCKET_OPTIONS))
    .use(closedBodies)
    .use(closedResponses);

  for (const plugin of plugins) {
    app.use(plugin);
  }

  return app;
}

/**
 * A real Kysely instance has `withoutPlugins`; the stream suites' fake databases
 * (`createTestStreamDb`, a bare `{ selectFrom }`) do not. Better Auth's schema check
 * calls it, so the method is the line between the two.
 */
function isRealKysely(candidate: unknown): boolean {
  return (
    typeof (candidate as { withoutPlugins?: unknown } | undefined)?.withoutPlugins === 'function'
  );
}

/**
 * Whether `auth` runs over the real database. `getAuth()` memoizes the first instance for the
 * whole process, so one built while a test had `getDb` faked (`spyOn` or `mockModule` of
 * `src/db/database`) keeps that fake for every later file in the unisolated integration lane.
 * Every route that reaches Better Auth then fails with `db.withoutPlugins is not a function`.
 * // Usage: if (!authRunsOverRealDatabase(getAuth())) resetAuth();
 */
export function authRunsOverRealDatabase(auth: ReturnType<typeof getAuth>): boolean {
  const database = auth.options.database as { db?: unknown } | undefined;
  return isRealKysely(database?.db);
}

/** The unpatched `getSession` of each `auth.api` while any mock session is installed on it. */
const realGetSessions = new WeakMap<object, unknown>();

interface MockUser {
  id: string;
  name: string;
  email: string;
}

/**
 * Creates a test app that bypasses auth (see `mockSignedInUser`).
 *
 * @param mockUser - User object to return from the mock session.
 * @param plugins  - Route plugins to mount on the test app.
 */
export function createAuthenticatedApiTestApp(mockUser: MockUser, ...plugins: ApiTestPlugin[]) {
  const restore = mockSignedInUser(mockUser);
  return { app: createApiTestApp(...plugins), restore };
}

/**
 * Signs every request of the test in as `mockUser` by temporarily monkey-patching
 * `auth.api.getSession`, for a test that builds its app itself.
 *
 * Returns a `restore()` function. Always call `restore()` in
 * `afterEach`/`finally` to prevent the mock from leaking into other tests.
 * `restore()` reinstates the real `getSession`, not the previous mount's mock, so one call
 * undoes every mount in the test; a later mount still wins while it is live.
 */
export function mockSignedInUser(mockUser: MockUser): () => void {
  assertTestEnvironmentReady('mockSignedInUser');

  // `getAuth()` memoizes on first call, so a config without a usable secret only
  // fails for whichever test reaches it first — an order dependence. Fail every
  // time instead, naming the cause.
  const secretProblem = getAuthSecretValidationMessage(getConfig().auth.secret);
  if (secretProblem) {
    throw new Error(
      `(mockSignedInUser): expected config.auth.secret to be a valid test secret | received: ${secretProblem} ` +
        'A loadConfigForTest(...) call without `auth: BASE_TEST_AUTH` replaced the base test config.'
    );
  }

  const auth = trackAuthStartup(getAuth());
  if (!authRunsOverRealDatabase(auth) && isRealKysely(getDb())) {
    // The database is real again, so this instance was memoized under a fake by an earlier test
    // that never called its `restore()`. Drop it so the next caller rebuilds, and fail here
    // with the cause instead of in whichever later file first signs a user up.
    resetAuth();
    throw new Error(
      "(mockSignedInUser): expected Better Auth to run over the real database | received: an instance memoized while 'src/db/database' getDb was faked (spyOn or mockModule) and never restored; it was dropped, so re-run. Call the returned restore() in afterEach."
    );
  }
  const api = auth.api as Record<string, unknown>;
  // Remember the real getSession the first time this `auth.api` is patched and always restore
  // to it. Restoring to "whatever was installed before this mount" chains mounts: a test that
  // mounts twice and keeps only the last restore() would reinstate the first mount's mock.
  const originalGetSession = realGetSessions.get(api) ?? auth.api.getSession;
  realGetSessions.set(api, originalGetSession);

  api.getSession = fakeGetSession({
    user: {
      id: mockUser.id,
      name: mockUser.name,
      email: mockUser.email,
      createdAt: new Date(),
      updatedAt: new Date(),
      image: null,
      emailVerified: false,
    },
    session: {
      id: 'test-session-id',
      userId: mockUser.id,
      token: 'test-token',
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
      updatedAt: new Date(),
      ipAddress: null,
      userAgent: null,
    },
  });

  return () => {
    api.getSession = originalGetSession;
    realGetSessions.delete(api);
    // A suite that fakes `getDb` before building its app can be the first caller of
    // `getAuth()`, which memoizes an instance over the fake. Dropping it here keeps the fake
    // from outliving the test; an instance already over the real database stays.
    if (!authRunsOverRealDatabase(auth)) resetAuth();
  };
}
