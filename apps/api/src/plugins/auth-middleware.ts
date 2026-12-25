import { API_KEY_HEADER, type ApiKeyScope } from '@mangostudio/shared/api-keys';
import { type ApiErrorResponse, ERROR_CODES } from '@mangostudio/shared/errors';
import { type Context, Elysia, status } from 'elysia';

import { getAuth, resolveApiKeyScope, sessionConnections } from '../auth';
import { beginAccountWork, isAccountClosed } from '../lib/account-gate';
import {
  apiKeyAsSession,
  apiKeyConnections,
  runRequest,
  setCallingApiKey,
} from './api-key-connections';
import { apiKeyVerifier } from './api-key-verification';
import { endStreamWithSession, isEventStream } from './session-connections';

type AuthSession = NonNullable<
  Awaited<ReturnType<ReturnType<typeof getAuth>['api']['getSession']>>
>;

/**
 * Better Auth's login-session lifetime (7 days): `auth.ts` sets no
 * `session.expiresIn`, and the api-key hook gives a key without an expiry this
 * lifetime, so the key session mirrors it.
 */
const DEFAULT_SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Resolves an `x-api-key` request to its owner and a session-shaped record, or
 * null when the key does not verify (unknown, disabled, expired, exhausted) or
 * its owner no longer exists.
 *
 * Better Auth would build this same session itself: with the api-key plugin's
 * `enableSessionForAPIKeys` on, `getSession` runs a before-hook that validates
 * the key, then loads the owner. But that hook is a second validation next to
 * the one the rate limiter and `apiKeyGuard` share (api-key-verification.ts), and
 * every validation writes the key row (`lastRequest`, `updatedAt`) and, for a key
 * with a `remaining` quota, consumes one use. Reusing the shared per-request
 * verification keeps it to one validation, so a quota advances by one per request.
 *
 * The session mirrors the hook's, with two deliberate differences: `token` is the
 * key id rather than the raw key (the credential never enters the Elysia context),
 * and `ipAddress` is null (nothing reads it).
 */
async function resolveApiKeySession(
  request: Request,
  rawKey: string
): Promise<(AuthSession & { apiKeyScope: ApiKeyScope }) | null> {
  const verification = await apiKeyVerifier.verify(request, rawKey);
  if (!verification.valid || !verification.key) return null;
  const { key } = verification;

  const { internalAdapter } = await getAuth().$context;
  const user = await internalAdapter.findUserById(key.referenceId);
  if (!user) return null;

  const now = new Date();
  return {
    user,
    apiKeyScope: resolveApiKeyScope(key.metadata),
    session: {
      id: key.id,
      token: key.id,
      userId: key.referenceId,
      userAgent: request.headers.get('user-agent'),
      ipAddress: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: key.expiresAt ?? new Date(now.getTime() + DEFAULT_SESSION_LIFETIME_MS),
    },
  };
}

/**
 * Reads the session of the request's cookie. Once a day Better Auth extends a session that is in
 * use and renews its cookie. The cookie has to reach the browser from whichever request that was:
 * the next ones find the session extended already, and the browser would drop its old cookie a
 * week after the sign-in, in the middle of work.
 *
 * Only for a session that exists. Without one Better Auth deletes the cookie, and an answer that
 * arrives late could delete the cookie of a new sign-in.
 */
async function resolveCookieSession(request: Request, set: Context['set']) {
  const { headers, response } = await getAuth().api.getSession({
    headers: request.headers,
    returnHeaders: true,
  });
  const cookies = headers.getSetCookie();
  if (response && cookies.length > 0) set.headers['set-cookie'] = cookies;
  return response;
}

/** What to call when a request that was counted as work of its account is answered. */
const endOfRequestWork = new WeakMap<Request, () => void>();

/**
 * Plugin Elysia que resolve a sessão do usuário a partir dos cookies, ou, num
 * request com `x-api-key`, a partir da chave (ver resolveApiKeySession).
 * Disponibiliza `user` e `session` no contexto de todas as rotas descendentes.
 *
 * Named so Elysia dedupes it: dozens of route modules `.use(requireAuth)`,
 * and without plugin identity the async derive would re-register and re-run
 * once per module instead of once per request.
 */
const authMiddleware = new Elysia({ name: 'auth-middleware' })
  // Around the whole request, because no lifecycle hook runs after the handler of a
  // request whose client went away.
  .wrap((handle) => async (request, ...rest) => {
    try {
      return await runRequest(() => handle(request, ...rest));
    } finally {
      endOfRequestWork.get(request)?.();
    }
  })
  .derive('plugin', async ({ request, set }) => {
    const apiKey = request.headers.get(API_KEY_HEADER);
    const keySession = apiKey ? await resolveApiKeySession(request, apiKey) : null;
    const session = apiKey ? keySession : await resolveCookieSession(request, set);
    if (keySession) setCallingApiKey({ id: keySession.session.id, userId: keySession.user.id });
    // Counted from here, so a deletion that begins while the request is handled waits
    // for what it writes. `requireAuth` turns away the ones that come later.
    if (session && !isAccountClosed(session.user.id)) {
      endOfRequestWork.set(request, beginAccountWork(session.user.id, request));
    }

    return {
      user: session?.user ?? null,
      session: session?.session ?? null,
      authenticationMethod: session ? (apiKey ? ('api-key' as const) : ('session' as const)) : null,
      /** What the caller's key may do; null for a browser session, which has no scope. */
      apiKeyScope: keySession?.apiKeyScope ?? null,
    };
  });

/**
 * Guard que rejeita requests não autenticados com 401.
 * Usar com .use(requireAuth) nas rotas que precisam de proteção.
 *
 * Um event stream aberto por uma sessão ou por uma chave de API termina junto com
 * ela (ver session-connections.ts e api-key-connections.ts).
 */
export const requireAuth = new Elysia({ name: 'require-auth' })
  .use(authMiddleware)
  .onBeforeHandle('plugin', ({ user }) => {
    if (!user) {
      return status(401, {
        error: 'Unauthorized',
        code: ERROR_CODES.UNAUTHORIZED,
      } satisfies ApiErrorResponse);
    }
    if (isAccountClosed(user.id)) {
      const refusal = status(409, {
        error: 'This account is being deleted.',
        code: ERROR_CODES.CONFLICT,
      } satisfies ApiErrorResponse);
      // Typed as no return value, for the reason given at the stream below.
      return refusal as unknown as undefined;
    }
  })
  .onAfterHandle('plugin', ({ responseValue, session, authenticationMethod }) => {
    if (!session || !isEventStream(responseValue)) return;
    const stream =
      authenticationMethod === 'api-key'
        ? endStreamWithSession(
            responseValue,
            apiKeyAsSession(session),
            apiKeyConnections,
            'The API key is no longer valid.'
          )
        : endStreamWithSession(responseValue, session, sessionConnections);
    // Typed as no return value: Elysia adds a hook's `Response` to the response type of
    // every route below, and the frontend's Eden client then loses the declared ones.
    return stream as unknown as undefined;
  })
  .as('plugin');

/**
 * Stronger authenticated-route guard for credential-management surfaces.
 * Valid API keys resolve through Better Auth like sessions, so the derived
 * authentication method is the reliable distinction after authentication.
 */
export const requireCookieAuth = new Elysia({ name: 'require-cookie-auth' })
  .use(requireAuth)
  .onBeforeHandle('plugin', ({ authenticationMethod }) => {
    if (authenticationMethod === 'api-key') {
      return status(403, {
        error: 'API keys cannot manage the account or its API keys',
        code: ERROR_CODES.API_KEY_SCOPE_FORBIDDEN,
      } satisfies ApiErrorResponse);
    }
  })
  .as('plugin');
