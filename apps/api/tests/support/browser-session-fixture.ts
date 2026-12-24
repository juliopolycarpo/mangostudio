import type { BrowserSession } from '../../src/plugins/session-connections';

/**
 * A live browser session of `userId` for a socket route's `resolveSession`,
 * where no test user signs in.
 *
 * @example
 * createTerminalSocketRoutes({ resolveSession: () => Promise.resolve(fixtureBrowserSession(user.id)) });
 */
export function fixtureBrowserSession(userId: string): BrowserSession {
  return {
    id: `fixture-session-${crypto.randomUUID()}`,
    userId,
    expiresAt: new Date(Date.now() + 86_400_000),
  };
}
