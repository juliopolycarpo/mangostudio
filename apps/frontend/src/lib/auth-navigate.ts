type AuthNavigateHandler = () => void;
/** Reads the session again. Resolves to whether the browser holds one that works. */
type RefreshSession = () => Promise<boolean>;

const assumeSignedOut: RefreshSession = () => Promise.resolve(false);

let handler: AuthNavigateHandler | null = null;
let refreshSession: RefreshSession = assumeSignedOut;

/**
 * Registers how to reach the login page, and how to have the session read again
 * first (see `scheduleLoginRedirect`).
 *
 * @example
 * setAuthNavigate(() => void router.navigate({ to: '/login' }), refetchSession);
 */
export function setAuthNavigate(
  fn: AuthNavigateHandler,
  refresh: RefreshSession = assumeSignedOut
) {
  handler = fn;
  refreshSession = refresh;
}

export function navigateToLoginPage() {
  handler?.();
}

const sessionReplacedListeners = new Set<() => void>();
/** The request that is replacing the session right now, if any. */
let sessionReplacement: Promise<unknown> = Promise.resolve();
/** Two notices closer than this mean the new session is refused too. */
const REPLACED_NOTICE_INTERVAL_MS = 10_000;
let lastReplacedNoticeAt = Number.NEGATIVE_INFINITY;

/**
 * Calls `listener` when the hub rejected this tab's session and the browser turned
 * out to hold another one that works: whatever the rejection closed can be opened
 * again. Returns the unsubscribe.
 *
 * @example
 * const release = onSessionReplaced(() => socket.reconnect());
 */
export function onSessionReplaced(listener: () => void): () => void {
  sessionReplacedListeners.add(listener);
  return () => sessionReplacedListeners.delete(listener);
}

/**
 * Runs a request whose answer carries a new session cookie, such as a password
 * change. The hub ends the old session before that answer arrives, so a rejection
 * seen meanwhile waits for it instead of judging by the old cookie.
 *
 * @example
 * await replaceSession(() => authClient.changePassword(input));
 */
export function replaceSession<Result>(request: () => Promise<Result>): Promise<Result> {
  const result = request();
  sessionReplacement = result.catch(() => undefined);
  return result;
}

/** Debounced 401 redirect — prevents multiple simultaneous redirects from
 *  parallel queries and avoids redirecting when already on the login page. */
let redirectScheduled = false;

function isAuthRoute(pathname: string): boolean {
  return pathname === '/login' || pathname === '/signup';
}

/**
 * Sends the user back to the auth flow after credentials stop working. Shared by
 * every rejected-session path (HTTP 401s and the realtime `4401` close code) so
 * they cannot each queue their own redirect.
 *
 * The session is read again first. The client still holds the one that was just
 * rejected, and `/login` sends a signed-in user straight back into the app, so
 * without this the two bounce the user between them. When the browser holds a new
 * session, as after a password change, the user stays on the page instead.
 */
export function scheduleLoginRedirect(): void {
  if (redirectScheduled) return;
  if (isAuthRoute(window.location.pathname)) return;
  redirectScheduled = true;
  // Small delay so in-flight parallel requests don't each trigger a redirect
  setTimeout(() => void redirectToLogin(), 100);
}

async function redirectToLogin(): Promise<void> {
  try {
    await sessionReplacement;
    if (await refreshSession()) {
      announceReplacedSession();
      return;
    }
    // Recheck: the user may have reached /login or /signup in the meantime.
    if (isAuthRoute(window.location.pathname)) return;
    navigateToLoginPage();
  } finally {
    // Re-arm for future sessions: SPA navigation never reloads the page, so the
    // module-level flag would otherwise stay true and suppress every later 401.
    redirectScheduled = false;
  }
}

function announceReplacedSession(): void {
  const tooSoon = Date.now() - lastReplacedNoticeAt < REPLACED_NOTICE_INTERVAL_MS;
  lastReplacedNoticeAt = Date.now();
  const announce = () => {
    for (const listener of [...sessionReplacedListeners]) listener();
  };
  // A hub that refuses the session it reports as valid must not be asked in a loop.
  if (tooSoon) setTimeout(announce, REPLACED_NOTICE_INTERVAL_MS);
  else announce();
}
