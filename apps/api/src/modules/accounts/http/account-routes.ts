/**
 * `/api/account`: what a signed-in person does with their own account besides the
 * password change, which is Better Auth's `POST /api/auth/change-password`. A browser
 * session only; an API key cannot act on the account that issued it.
 */

import { AccountSessionListSchema, EndOtherSessionsResponseSchema } from '@mangostudio/shared/auth';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import { Elysia, status, t } from 'elysia';

import { sessionConnections } from '../../../auth';
import { getDb } from '../../../db/database';
import { requireCookieAuth } from '../../../plugins/auth-middleware';
import {
  deleteAccountSessions,
  listAccountSessions,
  type SessionOwner,
} from '../application/account-sessions';

// No `as const`: it makes Eden type the spread `error` channel as `unknown`.
const errorResponses = {
  401: ApiErrorResponseSchema,
  403: ApiErrorResponseSchema,
};

function ownerOf(user: { id: string } | null, session: { id: string } | null): SessionOwner {
  return { userId: user?.id ?? '', sessionId: session?.id ?? '' };
}

function closeConnections(sessionIds: readonly string[]): void {
  for (const sessionId of sessionIds) sessionConnections.end(sessionId);
}

export const accountRoutes = new Elysia().use(requireCookieAuth).group('/account', (app) =>
  app
    .get(
      '/sessions',
      { response: { 200: AccountSessionListSchema, ...errorResponses } },
      async ({ user, session }) => ({
        sessions: await listAccountSessions(getDb(), ownerOf(user, session)),
      })
    )
    .delete(
      '/sessions',
      { response: { 200: EndOtherSessionsResponseSchema, ...errorResponses } },
      async ({ user, session }) => {
        const ended = await deleteAccountSessions(getDb(), ownerOf(user, session), 'others');
        closeConnections(ended);
        return { ended: ended.length };
      }
    )
    .delete(
      '/sessions/:id',
      {
        params: t.Object({ id: t.String({ minLength: 1 }) }),
        response: {
          204: t.Void(),
          ...errorResponses,
          404: ApiErrorResponseSchema,
          409: ApiErrorResponseSchema,
        },
      },
      async ({ params, user, session, set }) => {
        const owner = ownerOf(user, session);
        if (params.id === owner.sessionId) {
          return status(409, {
            error: 'This is the session you are using. Sign out to end it.',
            code: ERROR_CODES.CONFLICT,
          });
        }
        const ended = await deleteAccountSessions(getDb(), owner, { id: params.id });
        if (ended.length === 0) {
          return status(404, { error: 'Session not found.', code: ERROR_CODES.NOT_FOUND });
        }
        closeConnections(ended);
        set.status = 204;
        return undefined;
      }
    )
);
