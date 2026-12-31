import { afterEach } from 'bun:test';

import { insertTestChat, insertTestUser } from '../factories';
import { type ApiTestPlugin, createAuthenticatedApiTestApp } from './create-api-test-app';

/**
 * Returns a builder for a fresh user, a chat bound to `workdir` and an app signed in as that user.
 * Call it at module level: it registers the `afterEach` that signs the user out.
 */
export function useChatRouteFixture(...plugins: ApiTestPlugin[]) {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  return async (workdir: string) => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id, { workdir });
    const authenticated = createAuthenticatedApiTestApp(user, ...plugins);
    restore = authenticated.restore;
    return { app: authenticated.app, chatId: chat.id, user };
  };
}
