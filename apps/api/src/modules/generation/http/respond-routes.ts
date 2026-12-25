import { ERROR_CODES, type ErrorCode } from '@mangostudio/shared/errors';
import { GenerateTextBodySchema } from '@mangostudio/shared/generation';
import type { Elysia } from 'elysia';

import { getDb } from '../../../db/database';
import { apiErrorStatus } from '../../../lib/api-error-status';
import { generationDeadlineResponse } from '../../../lib/generation-deadline-response';
import { requireAuth } from '../../../plugins/auth-middleware';
import { ChatAttachmentNotFoundError } from '../../attachments/infrastructure/attachment-repository';
import { ChatNotFoundError } from '../../chats/domain/chat-ownership';
import { getOwnedChat } from '../../chats/infrastructure/chat-repository';
import {
  claimOperation,
  finishOperation,
  OperationConflictError,
  OperationExpiredError,
  operationReceipt,
  releaseOperation,
  settleOperation,
} from '../../operations/application/product-operation';
import { trackProductOperationWork } from '../../operations/application/product-operation-work';
import { NoModelAvailableError } from '../application/resolve-model';
import { sendTextMessage, UnsupportedChatRunnerError } from '../application/send-text-message';
import { EmptyTextTurnError } from '../application/text-turn-content';
import { ProviderReplyError } from '../application/turn-failure';
import { modelUnavailableResponse } from './model-unavailable-response';

/**
 * The request's abort signal, aborted with the reason the streaming route uses for
 * the same event, so the turn records a hang-up as `client_disconnect`.
 */
function clientDisconnectSignal(requestSignal: AbortSignal): AbortSignal {
  const disconnect = new AbortController();
  if (requestSignal.aborted) {
    disconnect.abort('client_disconnect');
  } else {
    requestSignal.addEventListener('abort', () => disconnect.abort('client_disconnect'), {
      once: true,
    });
  }
  return disconnect.signal;
}

/** The error's code when it is one of ours; a vendor's own code is not part of the API. */
function publicErrorCode(code: string | undefined): ErrorCode {
  return Object.values(ERROR_CODES).find((known) => known === code) ?? ERROR_CODES.PROVIDER_ERROR;
}

export const respondRoutes = (app: Elysia) =>
  app.group('', (app) =>
    app
      .use(requireAuth)
      /**
       * POST /api/respond
       * Text-chat: persists user message, calls provider, persists AI reply, returns both.
       */
      .post('/respond', { body: GenerateTextBodySchema }, async ({ body, request, user }) => {
        const db = getDb();
        const userId = user?.id ?? '';
        const operationId = body.operationId;
        if (operationId) {
          const chat = await getOwnedChat(body.chatId, userId, db);
          if (!chat) {
            return apiErrorStatus(404, { error: 'Chat not found', code: ERROR_CODES.NOT_FOUND });
          }
          try {
            const { row, claimed } = await claimOperation(
              db,
              userId,
              operationId,
              'submit-turn',
              {
                transport: 'respond',
                request: { ...body, operationId: undefined },
                runner: chat.runner,
                environmentId: chat.environmentId,
                workdir: chat.workdir,
                restrictToolsToWorkdir: chat.restrictToolsToWorkdir,
              },
              body.chatId
            );
            if (!claimed) return operationReceipt(row);
            try {
              await finishOperation(db, userId, operationId, 'running');
            } catch (error) {
              // Dispatch has not started, so the caller can safely retry the key.
              try {
                await releaseOperation(db, userId, operationId);
              } catch (releaseError) {
                console.error('[respond] Could not release undispatched receipt', releaseError);
              }
              throw error;
            }
            trackProductOperationWork(
              (async () => {
                let result: Awaited<ReturnType<typeof sendTextMessage>>;
                try {
                  result = await sendTextMessage({ ...body, userId, admittedChat: chat }, db);
                } catch {
                  // No automatic replay; the request was admitted even if execution failed.
                  await settleOperation(db, userId, operationId, 'failed');
                  return;
                }
                await settleOperation(db, userId, operationId, 'completed', result.aiMessage.id);
              })()
            );
            return operationReceipt({ ...row, state: 'running' });
          } catch (error) {
            if (error instanceof OperationConflictError || error instanceof OperationExpiredError) {
              const expired = error instanceof OperationExpiredError;
              return apiErrorStatus(expired ? 410 : 409, {
                error: error.message,
                code: expired ? ERROR_CODES.OPERATION_EXPIRED : ERROR_CODES.CONFLICT,
              });
            }
            throw error;
          }
        }
        try {
          return await sendTextMessage(
            {
              chatId: body.chatId,
              userId: user?.id ?? '',
              prompt: body.prompt,
              attachmentIds: body.attachmentIds,
              model: body.model,
              systemPrompt: body.systemPrompt,
              // The client hanging up cancels the vendor call. The keyed path
              // above does not pass it: that work outlives its request on purpose.
              signal: clientDisconnectSignal(request.signal),
            },
            getDb()
          );
        } catch (err) {
          if (err instanceof ChatNotFoundError) {
            return apiErrorStatus(404, { error: 'Chat not found', code: ERROR_CODES.NOT_FOUND });
          }
          if (err instanceof NoModelAvailableError) {
            const refusal = modelUnavailableResponse(err);
            return apiErrorStatus(refusal.status, refusal.body);
          }
          if (err instanceof ChatAttachmentNotFoundError || err instanceof EmptyTextTurnError) {
            return apiErrorStatus(400, { error: err.message, code: ERROR_CODES.VALIDATION });
          }
          if (err instanceof UnsupportedChatRunnerError) {
            return apiErrorStatus(409, { error: err.message, code: ERROR_CODES.UNSUPPORTED });
          }
          if (err instanceof ProviderReplyError) {
            // Only the safe text: the cause can quote the key.
            console.error('[respond] Provider failed:', err.message);
            return apiErrorStatus(502, { error: err.message, code: publicErrorCode(err.code) });
          }
          // A client that hung up is not a server fault worth logging.
          if (!request.signal.aborted) console.error('[respond] Error:', err);
          const timedOut = generationDeadlineResponse(err);
          if (timedOut) return timedOut;
          return apiErrorStatus(500, {
            error: 'Text generation failed. Please try again.',
            code: ERROR_CODES.PROVIDER_ERROR,
          });
        }
      })
  );
