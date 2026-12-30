/**
 * Shared browser-socket handshake: cookie session plus Origin check.
 *
 * Every WebSocket route a signed-in browser opens directly — `/api/ws` and
 * `/api/terminal/:id` — authenticates the same way and shares the same close
 * codes. A paired runtime's own `/api/runtime` socket authenticates with a
 * machine credential instead and has no use for this.
 *
 * See docs/architecture/realtime.md ("Authentication And Origins"): a
 * disallowed browser Origin closes `4403`; a missing, disallowed, or
 * `x-api-key`-carrying session closes `4401` even when the key could resolve
 * to a user.
 */

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';

import { getAuth } from '../auth';
import { isAccountClosed } from '../lib/account-gate';
import { allowedBrowserOrigins } from '../lib/browser-origins';
import { getConfig } from '../lib/config';
import type { BrowserSession } from './session-connections';

export type BrowserSocketRejection = 'unauthorized' | 'forbidden' | 'internal' | null;

export interface BrowserSocketHandshakeResult {
  /** Never null when `rejection` is; the route ties the socket to it. */
  readonly session: BrowserSession | null;
  readonly rejection: BrowserSocketRejection;
}

export interface BrowserSocketHandshakeDependencies {
  readonly resolveSession?: (headers: Headers) => Promise<BrowserSession | null>;
  /** Static override for tests; production reads the live CORS + auth origins per handshake. */
  readonly allowedOrigins?: readonly string[];
  /** Called, not thrown, on a session-resolution failure — each route logs with its own tag. */
  readonly onSessionResolutionError?: (error: unknown) => void;
}

async function resolveCookieSession(headers: Headers): Promise<BrowserSession | null> {
  // A socket cannot hand a renewed cookie to the browser, so it leaves the renewal to a request.
  const resolved = await getAuth().api.getSession({ headers, query: { disableRefresh: true } });
  if (!resolved) return null;
  const { id, expiresAt } = resolved.session;
  return { id, userId: resolved.user.id, expiresAt };
}

/** Every origin the hub answers, plus the Better Auth origin when it parses. */
function configuredAllowedOrigins(headers: Headers): string[] {
  const origins = new Set(allowedBrowserOrigins(headers));
  try {
    origins.add(new URL(getConfig().auth.url).origin);
  } catch {
    // Invalid auth URLs fail Better Auth initialization; keep route setup fail-soft.
  }
  return [...origins];
}

/**
 * Builds a per-route handshake resolver.
 *
 * The origin allowlist is read fresh on every call rather than captured at
 * construction: this module is evaluated once per process, and a Set built
 * here would bind the gate to whatever config happened to be live at first
 * import — under the shared-module-graph integration lane, that is whichever
 * test file imported the route first. An injected list stays static: a caller
 * that passes one is pinning an explicit set, not asking for the configured
 * one.
 * // Usage: const handshake = createBrowserSocketHandshake();
 * //        const { session, rejection } = await handshake(request.headers);
 */
export function createBrowserSocketHandshake(
  dependencies: BrowserSocketHandshakeDependencies = {}
): (headers: Headers) => Promise<BrowserSocketHandshakeResult> {
  const resolveSession = dependencies.resolveSession ?? resolveCookieSession;
  const injectedOrigins = dependencies.allowedOrigins ? new Set(dependencies.allowedOrigins) : null;
  const isAllowedOrigin = (origin: string, headers: Headers): boolean =>
    injectedOrigins
      ? injectedOrigins.has(origin)
      : configuredAllowedOrigins(headers).includes(origin);

  return async (headers: Headers): Promise<BrowserSocketHandshakeResult> => {
    const origin = headers.get('origin');
    if (origin && !isAllowedOrigin(origin, headers))
      return { session: null, rejection: 'forbidden' };
    if (headers.has(API_KEY_HEADER)) return { session: null, rejection: 'unauthorized' };

    try {
      const session = await resolveSession(headers);
      if (!session || isAccountClosed(session.userId)) {
        return { session: null, rejection: 'unauthorized' };
      }
      return { session, rejection: null };
    } catch (error) {
      dependencies.onSessionResolutionError?.(error);
      return { session: null, rejection: 'internal' };
    }
  };
}
