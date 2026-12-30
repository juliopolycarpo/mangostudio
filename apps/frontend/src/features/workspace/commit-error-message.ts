import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { Messages } from '@mangostudio/shared/i18n';

import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

import { operationRefusal } from './git-refusal-message';

type CommitLabels = Messages['git']['commit'];

/**
 * Why a commit was not created. For a failed signature that is what the person can do about
 * it, with the lines Git printed below, which name the key.
 *
 * @example
 * toast(commitErrorMessage(error, t.git.commit), 'error');
 */
export function commitErrorMessage(error: unknown, labels: CommitLabels): string {
  // The panel had not yet read that a rebase or `git am` started.
  const replaying = operationRefusal(error, labels.replaying);
  if (replaying) return replaying;
  const signing =
    error instanceof ApiError &&
    ((error.code === ERROR_CODES.SIGNING_FAILED && labels.signingFailed) ||
      (error.code === ERROR_CODES.SIGNING_KEY_LOCKED && labels.signingKeyLocked));
  if (!signing) return resolveApiErrorMessage(error, labels.error);
  return error.details?.stderr ? `${signing}\n${error.details.stderr}` : signing;
}

/**
 * Why no message was generated: the reason of the hub or of the model's provider goes below
 * the label. A fault inside the hub has no reason worth showing.
 *
 * @example
 * toast(generateErrorMessage(error, t.git.commit), 'error');
 */
export function generateErrorMessage(error: unknown, labels: CommitLabels): string {
  if (!(error instanceof ApiError) || error.code === ERROR_CODES.INTERNAL) {
    return labels.generateError;
  }
  const reason =
    error.code === ERROR_CODES.GENERATION_EMPTY ? labels.generateEmpty : error.serverMessage;
  return reason ? `${labels.generateError}\n${reason}` : labels.generateError;
}
