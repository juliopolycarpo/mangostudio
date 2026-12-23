/**
 * The two calls behind "continue a session from your terminal".
 *
 * `GET /external-agents/sessions` asks one machine which vendor conversations
 * exist on it. `POST /chats/adopt-external-session` points a new chat at one of
 * them. Both delegate every decision to the application service — ownership,
 * the isolation attestation, whether the adapter can list at all, the re-read
 * and the lease all live there, because a second copy of any of those here
 * would be a weaker path to the same vendor.
 *
 * What these functions own is the mapping from a refusal to a status code, and
 * that mapping is deliberately coarse in one place: an environment that is
 * offline, one that was deleted and one that belongs to somebody else all
 * answer the same way, so the response cannot be used to enumerate other
 * people's machines.
 */

import { ChatSchema } from '@mangostudio/shared/chat';
import { EnvironmentIdSchema, LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  type ApiErrorResponse,
  ApiErrorResponseSchema,
  ERROR_CODES,
} from '@mangostudio/shared/errors';
import {
  EXTERNAL_NATIVE_SESSION_PAGE_LIMIT,
  ExternalNativeSessionListResponseSchema,
  ExternalSessionAdoptionRequestSchema,
  isExternalAgentTargetId,
  schemaMaxLengthFor,
} from '@mangostudio/shared/external-agents';
import { Elysia, status, t } from 'elysia';

import { apiErrorStatus } from '../../../lib/api-error-status';
import { requireAuth } from '../../../plugins/auth-middleware';
import {
  type ExternalNativeSessionRefusalCode,
  type ExternalNativeSessionService,
  externalNativeSessionService,
} from '../application/external-native-sessions';

const SessionQuerySchema = t.Object({
  environmentId: t.Optional(EnvironmentIdSchema),
  targetId: t.String({ minLength: 1, maxLength: 64 }),
  /** Filter to one folder. The picker defaults to the chat's own. */
  workspacePath: t.Optional(t.String({ minLength: 1, maxLength: 4_096 })),
  cursor: t.Optional(t.String({ minLength: 1, maxLength: schemaMaxLengthFor('vendorId') })),
  limit: t.Optional(t.Integer({ minimum: 1, maximum: EXTERNAL_NATIVE_SESSION_PAGE_LIMIT })),
});

const AdoptResponseSchema = t.Object({ chat: ChatSchema });

const UNAUTHENTICATED = {
  error: 'Authentication required.',
  code: ERROR_CODES.UNAUTHORIZED,
} as const;

/**
 * How a refusal reads over HTTP.
 *
 * `isolation-unproven` is a 403 rather than a 409: it is a standing property of
 * the machine, not a race the caller can retry out of. `stale` and `held` are
 * both 409s, but they carry different error codes — a stale row is fixed by
 * refreshing the list, while a held one is fixed by using the chat that already
 * has the session, and a client that could not tell them apart would offer the
 * wrong remedy for one of them.
 */
function statusFor(code: ExternalNativeSessionRefusalCode): 400 | 403 | 409 | 503 {
  switch (code) {
    case 'unreachable':
    case 'resolve-failed':
      return 503;
    case 'isolation-unproven':
      return 403;
    case 'unsupported':
    case 'unavailable':
    case 'no-workspace':
    case 'workspace-required':
      return 400;
    case 'stale':
    case 'held':
      return 409;
  }
}

function errorCodeFor(code: ExternalNativeSessionRefusalCode): string {
  switch (code) {
    case 'unreachable':
      return ERROR_CODES.ENVIRONMENT_UNAVAILABLE;
    case 'resolve-failed':
      return ERROR_CODES.PROVIDER_ERROR;
    case 'isolation-unproven':
      return ERROR_CODES.PERMISSION_DENIED;
    case 'stale':
      return ERROR_CODES.CONFLICT;
    case 'held':
      return ERROR_CODES.EXTERNAL_SESSION_HELD;
    case 'workspace-required':
      return ERROR_CODES.EXTERNAL_SESSIONS_NEED_WORKSPACE;
    default:
      return ERROR_CODES.VALIDATION;
  }
}

/** The error body for a refusal, with the connect failure's reason when it has one. */
function refusalBody(refusal: {
  readonly code: ExternalNativeSessionRefusalCode;
  readonly message: string;
  readonly reason?: string;
}): ApiErrorResponse {
  return {
    error: refusal.message,
    code: errorCodeFor(refusal.code),
    ...(refusal.reason ? { details: { reason: refusal.reason } } : {}),
  };
}

export function createExternalSessionRoutes(
  sessions: ExternalNativeSessionService = externalNativeSessionService
) {
  return new Elysia()
    .use(requireAuth)
    .get(
      '/external-agents/sessions',
      {
        query: SessionQuerySchema,
        response: {
          200: ExternalNativeSessionListResponseSchema,
          400: ApiErrorResponseSchema,
          401: ApiErrorResponseSchema,
          403: ApiErrorResponseSchema,
          404: ApiErrorResponseSchema,
          409: ApiErrorResponseSchema,
          503: ApiErrorResponseSchema,
        },
      },
      async ({ query, user }) => {
        const userId = user?.id;
        if (!userId) {
          return status(401, UNAUTHENTICATED);
        }
        if (!isExternalAgentTargetId(query.targetId)) {
          return status(404, { error: 'Unknown external agent.', code: ERROR_CODES.NOT_FOUND });
        }
        const environmentId = query.environmentId ?? LOCAL_ENVIRONMENT_ID;
        const listing = await sessions.list({
          userId,
          environmentId,
          targetId: query.targetId,
          ...(query.workspacePath ? { workspacePath: query.workspacePath } : {}),
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
        });
        if (!listing.ok) {
          return apiErrorStatus(statusFor(listing.code), refusalBody(listing));
        }
        return {
          environmentId,
          sessions: [...listing.sessions],
          ...(listing.nextCursor ? { nextCursor: listing.nextCursor } : {}),
        };
      }
    )
    .post(
      '/chats/adopt-external-session',
      {
        body: ExternalSessionAdoptionRequestSchema,
        response: {
          201: AdoptResponseSchema,
          400: ApiErrorResponseSchema,
          401: ApiErrorResponseSchema,
          403: ApiErrorResponseSchema,
          409: ApiErrorResponseSchema,
          503: ApiErrorResponseSchema,
        },
      },
      async ({ body, user, set }) => {
        const userId = user?.id;
        if (!userId) {
          return status(401, UNAUTHENTICATED);
        }
        const adopted = await sessions.adopt({
          userId,
          environmentId: body.environmentId,
          session: body.session,
        });
        if (!adopted.ok) {
          return apiErrorStatus(statusFor(adopted.code), refusalBody(adopted));
        }
        set.status = 201;
        return { chat: adopted.chat };
      }
    );
}

export const externalSessionRoutes = createExternalSessionRoutes();
