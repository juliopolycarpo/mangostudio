/**
 * One error mapping for every library route.
 *
 * The two failures that are not hub faults have to read the same on the
 * resource routes and the settings routes, because a user switching tabs is
 * looking at one machine either way: an environment whose runtime does not do
 * library work is a 422, and one the hub cannot reach right now is the 503
 * `environmentUnavailableResponse` gives every route — neither is logged here
 * (the connection manager logs the connect attempt itself).
 */

import { type ApiErrorResponse, ERROR_CODES } from '@mangostudio/shared/errors';
import { type ElysiaStatus, status } from 'elysia';

import { apiErrorStatus } from '../../../lib/api-error-status';
import { environmentUnavailableResponse } from '../../../lib/environment-unavailable';
import { LibraryFeatureUnavailableError } from '../domain/library-feature-error';
import { LibraryRequestError } from '../domain/library-request-error';

/** The three answers a library route can give for a failure it did not classify itself. */
export type LibraryFailure =
  | ElysiaStatus<422, ApiErrorResponse>
  | ElysiaStatus<503, ApiErrorResponse>
  | ElysiaStatus<500, ApiErrorResponse>;

export function handleLibraryError(
  error: unknown,
  set: { headers?: Record<string, string | number | string[]> },
  logPrefix = '[library]',
  unexpectedMessage = 'Unexpected library discovery error.'
): LibraryFailure {
  if (error instanceof LibraryFeatureUnavailableError) {
    return status(422, { error: error.message, code: ERROR_CODES.VALIDATION });
  }
  const unavailable = environmentUnavailableResponse(error, set);
  if (unavailable) return unavailable;
  console.error(`${logPrefix} Unexpected error:`, error);
  return status(500, { error: unexpectedMessage, code: ERROR_CODES.INTERNAL });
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
 * return handleLibraryRequestError(error, set, 'Unexpected library removal error.');
 */
export function handleLibraryRequestError(
  error: unknown,
  set: { headers?: Record<string, string | number | string[]> },
  unexpectedMessage: string
) {
  if (error instanceof LibraryRequestError) {
    return apiErrorStatus(error.status, {
      error: error.message,
      code: error.code ?? ERROR_CODE_BY_STATUS[error.status],
    });
  }
  return handleLibraryError(error, set, '[library]', unexpectedMessage);
}
