import { createHmac } from 'node:crypto';

import { apiKey } from '@better-auth/api-key';
import {
  API_KEY_HEADER,
  API_KEY_NAME_MAX_LENGTH,
  API_KEY_PREFIX,
  type ApiKeyScope,
} from '@mangostudio/shared/api-keys';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@mangostudio/shared/auth';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import type { Kysely } from 'kysely';

import { hadAccounts, hasAnyAccount } from './db/accounts';
import { getDb } from './db/database';
import { KeepExpiredApiKeys } from './db/keep-expired-api-keys';
import type { Database } from './db/types';
import { allowedBrowserOrigins } from './lib/browser-origins';
import { assertValidAuthSecret, getConfig } from './lib/config';
import { isStandaloneExecutable } from './lib/runtime-paths';
import { isOnlyReachableLocally } from './lib/unclaimed-hub';
import { SessionConnections } from './plugins/session-connections';

/** More rows than one account can have in any of Better Auth's tables. */
const ALL_ROWS = 1_000_000;

/** Where Better Auth serves its endpoints; the route mounts the handler under it. */
export const AUTH_BASE_PATH = '/api/auth';

/**
 * Carries the caller's address to Better Auth, which reads one from headers only.
 * The auth route overwrites it on every request (`routes/auth.ts`), so a value the
 * client sent never arrives.
 */
export const AUTH_CLIENT_IP_HEADER = 'x-mangostudio-client-ip';

/**
 * True for an endpoint of Better Auth that this hub does not serve over HTTP: every one
 * that writes an API key. `/api/api-keys` is the one way to manage them, because it also
 * limits how many a user has and ends what a revoked key has running.
 */
export function isRefusedAuthEndpoint(method: string, path: string): boolean {
  return method !== 'GET' && path.startsWith('/api-key/');
}

/**
 * The first part of this hub's cookie names. Cookies ignore the port, so two hubs on one
 * host name (an installed one and a checkout, or a tunnel to another machine) would share
 * Better Auth's default names and sign each other out. Derived from the auth secret, one
 * way, so it is stable for a hub and differs between hubs.
 */
export function sessionCookiePrefix(authSecret: string): string {
  const digest = createHmac('sha256', authSecret)
    .update('mangostudio.session-cookie-prefix.v1')
    .digest('hex');
  return `mango-${digest.slice(0, 16)}`;
}

/**
 * Builds a Better Auth instance over `db`. The app uses the memoized `getAuth()`
 * over the shared database; a test passes its own database to look at how the
 * library commits to it.
 */
export function createAuthInstance(db: Kysely<Database> = getDb()) {
  const config = getConfig();
  assertValidAuthSecret(config.auth.secret);

  return betterAuth({
    database: {
      db: db.withPlugin(new KeepExpiredApiKeys()),
      type: 'sqlite',
    },

    basePath: AUTH_BASE_PATH,

    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      autoSignIn: true,
    },

    // A function, not `config.corsOrigins`: `getAuth()` memoizes this instance,
    // so an array captured here binds Better Auth's origin gate to whatever
    // config was live at the first call — under the shared-module-graph
    // integration lane, whichever test file reached `getAuth()` first. Better
    // Auth re-invokes this per request (dist/auth/base.mjs resolves the handler
    // context's trusted origins from it), so an origin the config gains after
    // initialization is honoured. Note the narrowing direction is weaker: the
    // origin-check middleware unions this result with the list it resolved at
    // context creation, so an origin *removed* after init stays trusted on that
    // path until the process restarts.
    trustedOrigins: (request) => [...allowedBrowserOrigins(request?.headers)],

    advanced: {
      cookiePrefix: sessionCookiePrefix(config.auth.secret),
      // Better Auth reads at most 100 rows by default, the oldest first. Listing or revoking the
      // sessions of an account with more of them would silently leave out the newest.
      database: { defaultFindManyLimit: ALL_ROWS },
      // Without an address every caller shares one counter per path, and a few wrong
      // passwords from anywhere lock everybody out of sign-in.
      ipAddress: { ipAddressHeaders: [AUTH_CLIENT_IP_HEADER] },
    },

    // Better Auth limits attempts only when `NODE_ENV` is "production", which it reads
    // while running. Nobody sets that for an installed hub, so the hub says it itself.
    rateLimit: { enabled: isStandaloneExecutable() || undefined },

    // No `session.cookieCache`: a session cached in the cookie is accepted without
    // looking at the database, so a revoked one kept working until the copy expired.
    databaseHooks: {
      session: {
        delete: {
          after: (session) => {
            sessionConnections.end(session.id);
            return Promise.resolve();
          },
        },
      },
    },

    secret: config.auth.secret,
    baseURL: config.auth.url,

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // `ctx.path` is the endpoint Better Auth matched, whatever spelling of the URL
        // reached it. Only a call over HTTP has a request; `/api/api-keys` has none here.
        if (ctx.request && isRefusedAuthEndpoint(ctx.request.method, ctx.path)) {
          const message = 'Manage API keys through /api/api-keys.';
          throw new APIError('NOT_FOUND', { error: message, message, code: ERROR_CODES.NOT_FOUND });
        }
        // Asked before the endpoint runs, so a closed hub neither hashes a password
        // nor says whether the email is taken. The route runs sign-ups one at a time,
        // so two first ones cannot both pass (`routes/auth.ts`).
        if (!ctx.path.startsWith('/sign-up/') || (await isSignUpOpen(db, ctx.headers))) return;
        const message = 'This hub is not accepting new accounts.';
        // `message` is what Better Auth's client reads, `error` the hub's own contract.
        throw new APIError('FORBIDDEN', {
          error: message,
          message,
          code: ERROR_CODES.SIGN_UP_CLOSED,
        });
      }),
    },

    plugins: [
      apiKey({
        apiKeyHeaders: API_KEY_HEADER,
        defaultPrefix: API_KEY_PREFIX,
        maximumNameLength: API_KEY_NAME_MAX_LENGTH,
        // The scope (read-only | full) is carried in key metadata.
        enableMetadata: true,
        // Installs a `before` hook that resolves the key header into a session
        // and short-circuits /get-session. requireAuth no longer goes through it:
        // it builds a key's session from the shared per-request verification
        // (plugins/auth-middleware.ts), because this hook validates the key, and
        // consumes quota, a second time. Left on so a stray getSession call that
        // carries a key header still authenticates the key instead of ignoring it.
        enableSessionForAPIKeys: true,
        // Defaults to on at 10 requests/day, which would break keys
        // immediately. plugins/rate-limit.ts's IP-based limiter stays the
        // only limiter.
        rateLimit: { enabled: false },
      }),
    ],
  });
}

/**
 * Whether a sign-up would be admitted now: always for the first account of a new
 * hub, after that only when the hub's configuration opens it, or when the last
 * account was deleted and {@link isSignUpOpenWithoutAccounts} says so.
 */
export async function isSignUpOpen(
  db: Kysely<Database> = getDb(),
  headers: Headers = new Headers()
): Promise<boolean> {
  if (getConfig().security.allowSignUp) return true;
  if (await hasAnyAccount(db)) return false;
  return isSignUpOpenWithoutAccounts(headers) || !(await hadAccounts(db));
}

/**
 * Whether the sender of a request with these headers may sign up after the last
 * account of this hub was deleted. A new account can run commands on the hub's
 * machine, and nobody may be watching a hub that was left empty, so sign-up stays
 * closed until the configuration opens it unless only this machine reaches the hub.
 */
export function isSignUpOpenWithoutAccounts(headers: Headers): boolean {
  const config = getConfig();
  return config.security.allowSignUp || isOnlyReachableLocally(config, headers);
}

type AuthInstance = ReturnType<typeof createAuthInstance>;

let authInstance: AuthInstance | null = null;

/**
 * Returns the cached Better Auth instance.
 * Lazy-initialized on first call to avoid module-level config reads.
 */
export function getAuth(): AuthInstance {
  if (!authInstance) {
    authInstance = createAuthInstance();
  }
  return authInstance;
}

async function readSessionExpiry(sessionId: string): Promise<Date | null> {
  const { adapter } = await getAuth().$context;
  const session = await adapter.findOne<{ expiresAt: Date }>({
    model: 'session',
    where: [{ field: 'id', value: sessionId }],
  });
  return session?.expiresAt ?? null;
}

/** The open sockets and event streams of every browser session of this hub. */
export const sessionConnections = new SessionConnections(readSessionExpiry);

/**
 * Resets the auth singleton (for tests).
 */
export function resetAuth(): void {
  authInstance = null;
}

/**
 * Narrow port over the four @better-auth/api-key endpoints this codebase
 * calls, so services can take an injectable fake instead of the whole auth
 * instance. `getApiKeyApi` delegates to the plugin-augmented `auth.api`, so
 * the compiler checks this shape against Better Auth's own endpoint types.
 * Kept intentionally narrow to the fields callers actually read.
 *
 * @example
 * const { valid, key } = await getApiKeyApi().verifyApiKey({ body: { key: raw } });
 */
export interface ApiKeyPluginApi {
  createApiKey(options: {
    body: {
      userId?: string;
      name?: string;
      expiresIn?: number | null;
      metadata?: { scope: ApiKeyScope };
    };
    headers?: Headers;
  }): Promise<ApiKeyPluginRecord & { key: string }>;
  listApiKeys(options: {
    headers: Headers;
    query?: {
      sortBy?: string;
      sortDirection?: 'asc' | 'desc';
    };
  }): Promise<{
    apiKeys: ApiKeyPluginRecord[];
    total: number;
    limit?: number;
    offset?: number;
  }>;
  deleteApiKey(options: {
    body: { keyId: string };
    headers: Headers;
  }): Promise<{ success: boolean }>;
  verifyApiKey(options: { body: { key: string } }): Promise<{
    valid: boolean;
    // `message` is omitted: Better Auth returns a string for some failures and
    // a `{ code, message }` object for others, and no caller reads it.
    error: { code: string } | null;
    key: ApiKeyPluginRecord | null;
  }>;
}

/**
 * Narrow projection of Better Auth's API key record. The key hash is omitted:
 * only the create endpoint's intersection above may expose plaintext `key`.
 */
export interface ApiKeyPluginRecord {
  id: string;
  name: string | null;
  start: string | null;
  referenceId: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastRequest: Date | null;
  metadata: unknown;
}

/** Read the product scope from plugin metadata, defaulting unknown keys to least privilege. */
export function resolveApiKeyScope(metadata: unknown): ApiKeyScope {
  if (
    typeof metadata === 'object' &&
    metadata !== null &&
    'scope' in metadata &&
    metadata.scope === 'full'
  ) {
    return 'full';
  }
  return 'read-only';
}

/**
 * Returns the api-key plugin's endpoints behind the narrow ApiKeyPluginApi port.
 * Each method delegates to `getAuth().api`; no cast, so a Better Auth upgrade
 * that drifts from the port fails typecheck here.
 *
 * @example
 * await getApiKeyApi().deleteApiKey({ body: { keyId }, headers });
 */
export function getApiKeyApi(): ApiKeyPluginApi {
  const api = getAuth().api;
  return {
    createApiKey: (options) => api.createApiKey(options),
    listApiKeys: (options) => api.listApiKeys(options),
    deleteApiKey: (options) => api.deleteApiKey(options),
    verifyApiKey: (options) => api.verifyApiKey(options),
  };
}
