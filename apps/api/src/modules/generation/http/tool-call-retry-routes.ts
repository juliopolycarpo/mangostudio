/**
 * `POST /chats/:id/messages/:messageId/tool-calls/:callId/retry`
 *
 * The user's retry of one settled tool call. Refusals are plain HTTP errors
 * decided before the stream opens; an accepted retry answers as SSE (the call
 * can outlive the hub's idle timeout) and appends its result to the original
 * assistant message. See `tool-call-retry.ts` for what runs.
 */

import { ERROR_CODES } from '@mangostudio/shared/errors';
import { RetryToolCallBodySchema } from '@mangostudio/shared/tool-executions';
import { type Elysia, t } from 'elysia';

import { getDb } from '../../../db/database';
import { apiErrorStatus } from '../../../lib/api-error-status';
import { environmentUnavailableResponse } from '../../../lib/environment-unavailable';
import { requireAuth } from '../../../plugins/auth-middleware';
import { registerActiveTurn } from '../application/active-turn-registry';
import {
  reserveToolCallRetry,
  runToolCallRetry,
  ToolCallRetryConfirmationRequiredError,
  ToolCallRetryConflictError,
  ToolCallRetryNotFoundError,
} from '../application/tool-call-retry';
import { turnEventStreamResponse } from './turn-event-stream';

export const toolCallRetryRoutes = (app: Elysia) =>
  app.group('/chats/:id/messages/:messageId/tool-calls/:callId', (app) =>
    app.use(requireAuth).post(
      '/retry',
      {
        params: t.Object({ id: t.String(), messageId: t.String(), callId: t.String() }),
        body: RetryToolCallBodySchema,
      },
      async ({ params, body, user, set }) => {
        const userId = user?.id ?? '';
        const db = getDb();
        const abortController = new AbortController();
        // Set only by a registration this request won; the release it holds
        // removes that entry and never another request's for the same message.
        let releaseTurn: (() => void) | null = null;
        const unregisterTurn = () => {
          releaseTurn?.();
          releaseTurn = null;
        };

        let reserved: Awaited<ReturnType<typeof reserveToolCallRetry>>;
        try {
          reserved = await reserveToolCallRetry(
            {
              chatId: params.id,
              messageId: params.messageId,
              callId: params.callId,
              userId,
              confirmed: body.confirmed === true,
              onTurnReserved: (messageId) => {
                releaseTurn = registerActiveTurn(messageId, {
                  userId,
                  chatId: params.id,
                  abort: (reasonCode) => abortController.abort(reasonCode),
                });
              },
            },
            db
          );
        } catch (error) {
          unregisterTurn();
          if (error instanceof ToolCallRetryNotFoundError) {
            return apiErrorStatus(404, { error: error.message, code: ERROR_CODES.NOT_FOUND });
          }
          if (error instanceof ToolCallRetryConflictError) {
            return apiErrorStatus(409, { error: error.message, code: ERROR_CODES.CONFLICT });
          }
          if (error instanceof ToolCallRetryConfirmationRequiredError) {
            return apiErrorStatus(400, { error: error.message, code: ERROR_CODES.VALIDATION });
          }
          const unavailable = environmentUnavailableResponse(error, set);
          if (unavailable) return unavailable;
          throw error;
        }

        return turnEventStreamResponse({
          events: runToolCallRetry(reserved, db, abortController.signal),
          abortController,
          onSettled: unregisterTurn,
          fallbackError: 'Retry failed',
        });
      }
    )
  );
