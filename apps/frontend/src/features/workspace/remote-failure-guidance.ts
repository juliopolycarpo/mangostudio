import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { Messages } from '@mangostudio/shared/i18n';

import { ApiError } from '@/lib/utils';

/**
 * What to do about a fetch, pull or push that failed for a known reason, in the
 * user's language; `null` for any other failure.
 *
 * @example
 * remoteFailureGuidance(error, t.git.remote) ?? t.git.remote.actionError;
 */
export function remoteFailureGuidance(
  error: unknown,
  labels: Messages['git']['remote']
): string | null {
  if (!(error instanceof ApiError)) return null;
  if (error.code === ERROR_CODES.AUTH_REQUIRED) return labels.authRequired;
  if (error.code === ERROR_CODES.NON_FAST_FORWARD) return labels.nonFastForward;
  if (error.code === ERROR_CODES.HISTORY_DIVERGED) return labels.historyDiverged;
  if (error.code === ERROR_CODES.REMOTE_CHANGED) return labels.remoteChanged;
  return null;
}
