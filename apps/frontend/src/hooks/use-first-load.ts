import { useState } from 'react';

/**
 * Whether the first load is still running. Unlike `isPending` it never turns true
 * again: Better Auth reports a session as pending on every read while nobody is
 * signed in, also when the window gets focus back, and showing the startup spinner
 * for those would unmount the sign-in form and what was typed in it.
 *
 * @example
 * const { data: session, isPending } = authClient.useSession();
 * if (useFirstLoad(isPending)) return <StartupSpinner />;
 */
export function useFirstLoad(isPending: boolean): boolean {
  const [hasLoaded, setHasLoaded] = useState(!isPending);
  if (!isPending && !hasLoaded) setHasLoaded(true);
  return isPending && !hasLoaded;
}
