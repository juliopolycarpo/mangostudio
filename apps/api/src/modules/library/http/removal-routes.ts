/**
 * Removal's own preview/apply pair.
 *
 * Deliberately not an `operation: 'delete'` flag on the propagation routes.
 * Propagation decides which content wins; removal decides which copies go, and
 * one endpoint meaning both is one where the destructive request shares a
 * schema — and a client's default — with the safe one.
 *
 * There is no removal undo route: removal backups share propagation's
 * `backupId` namespace, so `POST /library/propagate/undo` restores either kind.
 */

import { ApiErrorResponseSchema } from '@mangostudio/shared/errors';
import {
  type RemovalApply,
  type RemovalApplyRequest,
  RemovalApplyRequestSchema,
  RemovalApplySchema,
  type RemovalPreview,
  type RemovalPreviewRequest,
  RemovalPreviewRequestSchema,
  RemovalPreviewSchema,
} from '@mangostudio/shared/library';
import { Elysia } from 'elysia';

import { requireAuth } from '../../../plugins/auth-middleware';
import { applyLibraryRemoval } from '../application/removal-apply';
import { previewLibraryRemoval } from '../application/removal-preview';
import { handleLibraryRequestError } from './library-error';

export interface RemovalRouteService {
  preview(userId: string, request: RemovalPreviewRequest): Promise<RemovalPreview>;
  apply(userId: string, request: RemovalApplyRequest): Promise<RemovalApply>;
}

const defaultRemovalRouteService: RemovalRouteService = {
  preview: (userId, request) => previewLibraryRemoval(userId, request),
  apply: (userId, request) => applyLibraryRemoval(userId, request),
};

const UNEXPECTED_ERROR_MESSAGE = 'Unexpected library removal error.';

export function createRemovalRoutes(service: RemovalRouteService = defaultRemovalRouteService) {
  return new Elysia()
    .use(requireAuth)
    .post(
      '/library/removal/preview',
      {
        body: RemovalPreviewRequestSchema,
        response: {
          200: RemovalPreviewSchema,
          400: ApiErrorResponseSchema,
          404: ApiErrorResponseSchema,
          409: ApiErrorResponseSchema,
          422: ApiErrorResponseSchema,
          500: ApiErrorResponseSchema,
          // The preview reads the runtime, so an unreachable one answers 503.
          503: ApiErrorResponseSchema,
        },
      },
      async ({ body, set, user }) => {
        try {
          return await service.preview(user?.id ?? '', body);
        } catch (error) {
          return handleLibraryRequestError(error, set, UNEXPECTED_ERROR_MESSAGE);
        }
      }
    )
    .post(
      '/library/removal/apply',
      {
        body: RemovalApplyRequestSchema,
        response: {
          200: RemovalApplySchema,
          400: ApiErrorResponseSchema,
          404: ApiErrorResponseSchema,
          // The preview no longer describes what is on disk — including, quite
          // possibly, an edit to the very copy this request would delete.
          409: ApiErrorResponseSchema,
          // Also `LAST_COPY_UNACKNOWLEDGED`: the request would leave no copy of
          // a resource anywhere and did not say so out loud.
          422: ApiErrorResponseSchema,
          500: ApiErrorResponseSchema,
          // The removal engine runs on the runtime, so an unreachable runtime is
          // the same 503 the discovery and settings routes already return.
          503: ApiErrorResponseSchema,
        },
      },
      async ({ body, set, user }) => {
        try {
          return await service.apply(user?.id ?? '', body);
        } catch (error) {
          return handleLibraryRequestError(error, set, UNEXPECTED_ERROR_MESSAGE);
        }
      }
    );
}

export const removalRoutes = createRemovalRoutes();
