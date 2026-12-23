import { ERROR_CODES } from '@mangostudio/shared/errors';
import { Elysia, status } from 'elysia';

import { requireAuth } from '../../../plugins/auth-middleware';

const UNAUTHENTICATED = {
  error: 'Authentication required.',
  code: ERROR_CODES.UNAUTHORIZED,
} as const;

/**
 * `requireAuth`, plus a `userId` in the context that is never empty.
 *
 * `requireAuth` already rejects a request with no user, so this is a second
 * line, but not a redundant one: the value it replaces was `?? ''`, and an empty
 * user id is not merely useless here. `reapScope` treats a falsy `userId` as "no
 * filter" and would close **every live external session for every user on the
 * hub**. A sentinel that widens a scope has to be refused rather than passed on.
 */
export const requireUserId = new Elysia({ name: 'require-user-id' })
  .use(requireAuth)
  .derive('plugin', ({ user }) => (user?.id ? { userId: user.id } : status(401, UNAUTHENTICATED)))
  .as('plugin');
