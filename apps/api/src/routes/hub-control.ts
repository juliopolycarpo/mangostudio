/**
 * What the CLI on this machine asks a running hub to do:
 *
 * - `POST /api/control/shutdown`: stop through the same graceful path a SIGTERM takes. It exists
 *   for Windows, where `mangostudio stop` has no catchable signal to send.
 * - `GET /api/control/accounts` and `POST /api/control/reset-password`: `mangostudio
 *   reset-password`. The hub writes the password itself, so it stays the only writer of its
 *   database and closes the account's live connections at once.
 *
 * Two independent checks stand in front of each, and a request must pass both:
 *
 * 1. The caller is a direct loopback peer. The socket address decides, never a forwarded header,
 *    and a request that carries any proxy header is refused: behind nginx or Caddy the peer is
 *    always the proxy on loopback, so the peer alone would let a remote browser through.
 * 2. The caller holds the control token from the state file (`lib/hub-control.ts`).
 *
 * No session or API key is involved; the token is the credential. Without an issued token (a hub
 * run without a state file) every request is refused.
 */

import {
  type HubAccount,
  HubAccountListSchema,
  type HubPasswordResetBody,
  HubPasswordResetBodySchema,
  HubPasswordResetResponseSchema,
  isPasswordLengthValid,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@mangostudio/shared/auth';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { HubShutdownResponseSchema } from '@mangostudio/shared/machine';
import { Elysia, status } from 'elysia';

import { sessionConnections } from '../auth';
import { listAccounts } from '../db/accounts';
import { getDb } from '../db/database';
import {
  currentHubControlToken,
  HUB_CONTROL_TOKEN_HEADER,
  hubControlTokenMatches,
} from '../lib/hub-control';
import { isLoopback } from '../lib/ip-address';
import {
  type PasswordResetResult,
  resetAccountPassword,
} from '../modules/accounts/application/reset-password';
import { requestShutdown } from '../server/shutdown-request';

/** Headers a reverse proxy adds. Any of them means the socket peer is not the real caller. */
const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
] as const;

export interface HubControlDeps {
  /** The token a caller must present; `undefined` refuses every request. */
  readonly token: () => string | undefined;
  /** Starts the graceful stop. Called after the response is on its way. */
  readonly shutdown: () => void;
  readonly listAccounts: () => Promise<HubAccount[]>;
  /** Sets the password and ends every session of the account; null when it does not exist. */
  readonly resetPassword: (body: HubPasswordResetBody) => Promise<PasswordResetResult | null>;
  /** The socket peer's address, for a test that cannot dial from elsewhere. */
  readonly peerAddress?: (request: Request, server: PeerLookup | null) => string | undefined;
}

/** The slice of Bun's server this route reads. */
interface PeerLookup {
  requestIP(request: Request): { address: string } | null;
}

function socketPeer(request: Request, server: PeerLookup | null): string | undefined {
  return server?.requestIP(request)?.address;
}

/** True when the request came straight from this machine, with no proxy in between. */
function isDirectLoopbackCall(request: Request, peer: string | undefined): boolean {
  if (peer === undefined || !isLoopback(peer)) return false;
  return PROXY_HEADERS.every((name) => !request.headers.has(name));
}

const refusalResponses = {
  401: ApiErrorResponseSchema,
  403: ApiErrorResponseSchema,
};

/**
 * Build the control routes.
 * // Usage: app.use(createHubControlRoutes({ token, shutdown, listAccounts, resetPassword }))
 */
export function createHubControlRoutes(deps: HubControlDeps) {
  const peerOf = deps.peerAddress ?? socketPeer;
  const refusal = (request: Request, server: unknown) => {
    if (!isDirectLoopbackCall(request, peerOf(request, server as PeerLookup | null))) {
      return status(403, {
        error: 'Control requests are only accepted from this machine.',
        code: ERROR_CODES.PERMISSION_DENIED,
      });
    }
    if (!hubControlTokenMatches(request.headers.get(HUB_CONTROL_TOKEN_HEADER), deps.token())) {
      return status(401, {
        error: 'Missing or invalid control token.',
        code: ERROR_CODES.UNAUTHORIZED,
      });
    }
    return null;
  };
  // Internal: a person never calls these, so they stay out of the published API document.
  const detail = { hide: true };
  return new Elysia()
    .post(
      '/control/shutdown',
      { detail, response: { 202: HubShutdownResponseSchema, ...refusalResponses } },
      ({ request, server, set }) => {
        const refused = refusal(request, server);
        if (refused) return refused;
        // After the response, so the caller is not left holding a socket the stop closes.
        setTimeout(deps.shutdown, 0);
        set.status = 202;
        return { status: 'stopping' as const };
      }
    )
    .get(
      '/control/accounts',
      { detail, response: { 200: HubAccountListSchema, ...refusalResponses } },
      async ({ request, server }) =>
        refusal(request, server) ?? { accounts: await deps.listAccounts() }
    )
    .post(
      '/control/reset-password',
      {
        detail,
        body: HubPasswordResetBodySchema,
        response: {
          200: HubPasswordResetResponseSchema,
          ...refusalResponses,
          404: ApiErrorResponseSchema,
          422: ApiErrorResponseSchema,
        },
      },
      async ({ request, server, body }) => {
        const refused = refusal(request, server);
        if (refused) return refused;
        if (!isPasswordLengthValid(body.password)) {
          return status(422, {
            error: `A password has ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
            code: ERROR_CODES.VALIDATION,
          });
        }
        const reset = await deps.resetPassword(body);
        if (!reset) {
          return status(404, { error: 'Account not found.', code: ERROR_CODES.NOT_FOUND });
        }
        return { endedSessions: reset.endedSessionIds.length, apiKeys: reset.apiKeys };
      }
    );
}

export const hubControlRoutes = createHubControlRoutes({
  token: currentHubControlToken,
  shutdown: () => requestShutdown(),
  listAccounts: () => listAccounts(getDb()),
  resetPassword: async (body) => {
    const reset = await resetAccountPassword(getDb(), body);
    for (const sessionId of reset?.endedSessionIds ?? []) sessionConnections.end(sessionId);
    return reset;
  },
});
