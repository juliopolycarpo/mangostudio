import { afterAll } from 'bun:test';

import type { getAuth } from '../../../src/auth';

type StartingAuth = Pick<ReturnType<typeof getAuth>, '$context'>;

/**
 * Makes the test file that calls this wait, when it ends, for every auth instance passed to the
 * returned function to finish starting. That function returns the instance it was given.
 * Better Auth goes on importing modules for some milliseconds after it is built. A file that ends
 * first has its module graph disposed under those imports, and Bun reports `ModuleGraph has been
 * disposed` against whichever file runs then. An instance that was awaited needs no tracking.
 *
 * Call it at the top level of the file. A hook registered when this module loads would belong to
 * the first file that imports it, and without module isolation no later file would wait.
 *
 * @example
 * const trackAuthStartup = useAuthStartupTracking();
 * const { trustedOrigins } = trackAuthStartup(getAuth()).options;
 */
export function useAuthStartupTracking(): <Auth extends StartingAuth>(auth: Auth) => Auth {
  const startups = new Set<Promise<unknown>>();

  afterAll(async () => {
    await Promise.allSettled(startups);
  });

  return (auth) => {
    startups.add(Promise.resolve(auth.$context));
    return auth;
  };
}
