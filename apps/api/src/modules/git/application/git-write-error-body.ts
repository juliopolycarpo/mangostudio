import type { ApiErrorResponse } from '@mangostudio/shared/errors';

import { gitReason } from '../domain/git-reason';
import type { GitWriteError } from './git-write-service';

/**
 * The response body of a refused Git write. Every raw line of Git or hook output leaves the hub
 * through here.
 *
 * @example
 * apiErrorStatus(error.status, gitWriteErrorBody(error));
 */
export function gitWriteErrorBody(error: GitWriteError): ApiErrorResponse {
  const body = { error: error.message, code: error.code };
  if (typeof error.detail !== 'string') {
    return error.detail ? { ...body, details: error.detail } : body;
  }
  const stderr = gitReason(error.detail);
  return stderr ? { ...body, details: { stderr } } : body;
}
