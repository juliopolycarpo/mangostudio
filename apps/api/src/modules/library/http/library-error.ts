/**
 * One error mapping for every library route.
 *
 * An environment whose runtime does not do library work has to read the same on
 * the resource routes and the settings routes, because a user switching tabs is
 * looking at one machine either way: it is a 422, not a hub fault. Everything
 * else is thrown on to the global error handler, which answers an unreachable
 * environment with 503 and logs the rest.
 */

import { type ApiErrorResponse, ERROR_CODES } from '@mangostudio/shared/errors';
import { type ElysiaStatus, status } from 'elysia';

import { apiErrorStatus } from '../../../lib/api-error-status';
import { LibraryFeatureUnavailableError } from '../domain/library-feature-error';
import { LibraryRequestError } from '../domain/library-request-error';

export function handleLibraryError(error: unknown): ElysiaStatus<422, ApiErrorResponse> {
  if (error instanceof LibraryFeatureUnavailableError) {
    return status(422, { error: error.message, code: ERROR_CODES.VALIDATION });
  }
  throw error;
}

const ERROR_CODE_BY_STATUS = {
  400: ERROR_CODES.VALIDATION,
  404: ERROR_CODES.NOT_FOUND,
  409: ERROR_CODES.CONFLICT,
  422: ERROR_CODES.VALIDATION,
} as const;

/**
 * The mapping for routes whose service also refuses requests: a
 * `LibraryRequestError` answers with its own status, anything else falls
 * through to {@link handleLibraryError}.
 *
 * @example
 * return handleLibraryRequestError(error);
 */
export function handleLibraryRequestError(error: unknown) {
  if (error instanceof LibraryRequestError) {
    return apiErrorStatus(error.status, {
      error: error.message,
      code: error.code ?? ERROR_CODE_BY_STATUS[error.status],
    });
  }
  return handleLibraryError(error);
}
