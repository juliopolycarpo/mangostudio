type AuthNavigateHandler = () => void;

let handler: AuthNavigateHandler | null = null;
let refreshSession: () => Promise<void> = () => Promise.resolve();

/**
 * Registers how to reach the login page, and how to have the session read again
 * first (see `scheduleLoginRedirect`).
 *
 * @example
 * setAuthNavigate(() => void router.navigate({ to: '/login' }), refetchSession);
 */
export function setAuthNavigate(
  fn: AuthNavigateHandler,
  refresh: () => Promise<void> = () => Promise.resolve()
) {
  handler = fn;
  refreshSession = refresh;
}

export function navigateToLoginPage() {
  handler?.();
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
 * without this the two bounce the user between them.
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
    await refreshSession();
    // Recheck: the user may have reached /login or /signup in the meantime.
    if (isAuthRoute(window.location.pathname)) return;
    navigateToLoginPage();
  } finally {
    // Re-arm for future sessions: SPA navigation never reloads the page, so the
    // module-level flag would otherwise stay true and suppress every later 401.
    redirectScheduled = false;
  }
}
