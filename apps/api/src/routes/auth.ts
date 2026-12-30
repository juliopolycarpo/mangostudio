/**
 * Auth routes: bridge between Elysia and Better Auth.
 */

import { SignUpStatusSchema } from '@mangostudio/shared/auth';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { type Elysia, status } from 'elysia';
import type { Kysely } from 'kysely';

import { AUTH_BASE_PATH, AUTH_CLIENT_IP_HEADER, getAuth, isSignUpOpen } from '../auth';
import { getDb } from '../db/database';
import { withFullDurability } from '../db/durability';
import type { Database } from '../db/types';
import { resolveClientIp } from '../lib/client-ip';
import { getConfig } from '../lib/config';
import { createKeyedLock } from '../lib/keyed-lock';
import { createDiagnosticLogger } from '../lib/logger';

const BETTER_AUTH_ACCEPT_METHODS = ['GET', 'POST'];
const ALLOWED_AUTH_METHODS = BETTER_AUTH_ACCEPT_METHODS.join(', ');
const authLogger = createDiagnosticLogger('auth-plugin');

/**
 * The Better Auth POST endpoints (paths after the base path) that delete or rotate
 * a credential: a session or a password. A power loss must not bring one back after
 * the user was told it was gone, so these commit at `FULL`. API keys are revoked at
 * `/api/api-keys`; their endpoints here are refused (`isRefusedAuthEndpoint`).
 *
 * Every other endpoint stays at the connection's level. Sign-in and sign-up hash a
 * password for a long time, `get-session` runs on every authenticated page load,
 * and a session as created is not a revocation. `tests/unit/routes/auth-durability.test.ts`
 * lists every endpoint of the installed Better Auth and its plugins against this set
 * and fails when one is not in it, not refused and not listed as revoking nothing,
 * so an upgrade that adds a revoking endpoint cannot slip past unwrapped.
 */
export const CREDENTIAL_REVOKING_AUTH_PATHS: ReadonlySet<string> = new Set([
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/change-password',
  '/reset-password',
  '/delete-user',
  '/unlink-account',
]);

/** The Better Auth endpoint a POST names, as a path after the base path, or null for another request. */
function postedAuthEndpoint(request: Request): string | null {
  if (request.method !== 'POST') return null;
  const { pathname } = new URL(request.url);
  if (!pathname.toLowerCase().startsWith(`${AUTH_BASE_PATH}/`)) return null;
  // Doubled and trailing slashes reach the same endpoint, so they must not dodge the match.
  return pathname
    .slice(AUTH_BASE_PATH.length)
    .toLowerCase()
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

/** True for a POST to an endpoint in {@link CREDENTIAL_REVOKING_AUTH_PATHS}. */
export function isCredentialRevokingRequest(request: Request): boolean {
  const endpoint = postedAuthEndpoint(request);
  return endpoint !== null && CREDENTIAL_REVOKING_AUTH_PATHS.has(endpoint);
}

/**
 * Runs sign-ups one at a time. Better Auth checks and inserts in separate
 * statements, so two first sign-ups at once would each find a hub with no
 * account and both be admitted. One hub owns a database, so a lock in this
 * process is enough.
 */
const signUpLock = createKeyedLock();

/**
 * Hands a request to Better Auth. A credential-revoking one runs with the database
 * at `FULL` (see {@link CREDENTIAL_REVOKING_AUTH_PATHS}); the rest do not touch it.
 *
 * A sign-up waits for the one before it (see `signUpLock`).
 *
 * The body is read before the window opens or the lock is taken. The route skips
 * Elysia's parse, so Better Auth reads the body itself, and a client that trickles
 * it in would hold every other write at `FULL`, or every other sign-up, for as
 * long as it likes. The handler gets the buffered copy.
 */
export async function handleAuthRequest(
  request: Request,
  deps: {
    readonly db: Kysely<Database>;
    readonly handler: (request: Request) => Promise<Response>;
  } = { db: getDb(), handler: (incoming) => getAuth().handler(incoming) }
): Promise<Response> {
  const revoking = isCredentialRevokingRequest(request);
  const signingUp = postedAuthEndpoint(request)?.startsWith('/sign-up/') ?? false;
  if (!revoking && !signingUp) return deps.handler(request);
  const body = await request.arrayBuffer();
  const buffered = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
  });
  if (signingUp) return signUpLock.runExclusive('sign-up', () => deps.handler(buffered));
  return withFullDurability(deps.db, 'auth_request', () => deps.handler(buffered));
}

/**
 * Tells Better Auth who is calling, over anything the client claimed. It counts
 * sign-in attempts per address, so this takes the hop the trusted proxy wrote and
 * not the first one: a client that could pick its address would never be stopped,
 * or could use up the attempts of somebody else's.
 */
function stampClientAddress(request: Request, peerIp: string | undefined): void {
  const address = resolveClientIp(request.headers, peerIp, getConfig().security);
  request.headers.set(AUTH_CLIENT_IP_HEADER, address);
}

// O Better Auth Elysia adapter precisa tratar chamadas em /api/auth
export const authRoutes = (app: Elysia) =>
  app.group('/auth', (app) =>
    app
      .get('/ok', () => ({ ok: true }))
      .get('/sign-up-status', { response: { 200: SignUpStatusSchema } }, async ({ request }) => ({
        open: await isSignUpOpen(getDb(), request.headers),
      }))
      // `parse: 'none'` keeps Elysia from reading the body, because Better Auth
      // is handed the untouched `Request` and reads it itself. Registering any
      // globally scoped error handler makes the framework materialise the body
      // before the handler runs, which consumes the stream and leaves every
      // sign-up and sign-in failing with `Invalid JSON in request body`. Handing
      // over a re-created `Request` instead would be lossy, so the parse is
      // skipped rather than replayed.
      .all(
        '/*',
        {
          parse: 'none',
          // Only the route's own 405 is declared. Better Auth answers with a
          // `Response`, which Elysia hands back untouched, whatever its status.
          response: { 405: ApiErrorResponseSchema },
        },
        (context) => {
          authLogger.info('request', { method: context.request.method, path: context.path });

          if (BETTER_AUTH_ACCEPT_METHODS.includes(context.request.method)) {
            stampClientAddress(
              context.request,
              context.server?.requestIP(context.request)?.address
            );
            return handleAuthRequest(context.request);
          }
          context.set.headers ??= {};
          context.set.headers.Allow = ALLOWED_AUTH_METHODS;
          return status(405, {
            error: 'Method not allowed',
            code: ERROR_CODES.METHOD_NOT_ALLOWED,
          });
        }
      )
  );
