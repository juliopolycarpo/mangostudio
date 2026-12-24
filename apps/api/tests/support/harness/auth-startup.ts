import { afterAll } from 'bun:test';

import type { getAuth } from '../../../src/auth';

const startups = new Set<Promise<unknown>>();

// Hooks need a scope that is still loading, so this one belongs to the file that imports the
// module. A lane without module isolation shares it with the files after that one, which is
// fine: nothing is torn down between them.
afterAll(async () => {
  await Promise.allSettled(startups);
  startups.clear();
});

/**
 * Makes the test file wait, when it ends, for `auth` to finish starting, and returns `auth`.
 * Better Auth goes on importing modules for some milliseconds after it is built. A file that ends
 * first has its module graph disposed under those imports, and Bun reports `ModuleGraph has been
 * disposed` against whichever file runs then. An instance that was awaited needs no tracking.
 *
 * @example
 * const { trustedOrigins } = trackAuthStartup(getAuth()).options;
 */
export function trackAuthStartup<Auth extends Pick<ReturnType<typeof getAuth>, '$context'>>(
  auth: Auth
): Auth {
  startups.add(Promise.resolve(auth.$context));
  return auth;
}
