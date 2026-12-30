import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { GithubWriteOperation } from '@mangostudio/shared/github';
import type { Messages } from '@mangostudio/shared/i18n';

import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

/**
 * The sentence for a failed GitHub write: what failed, then why when the server
 * recognised a cause. The server's own text is English, so it is only the
 * fallback for codes this does not know.
 *
 * @example
 * toast(githubWriteErrorMessage(error, 'create', t.github), 'error');
 */
export function githubWriteErrorMessage(
  error: unknown,
  operation: GithubWriteOperation,
  messages: Messages['github']
): string {
  const failed = messages.writeFailed[operation];
  if (!(error instanceof ApiError)) return failed;
  if (error.code === ERROR_CODES.PERMISSION_DENIED) return messages.createPr.readOnly;
  if (error.code !== ERROR_CODES.GITHUB_WRITE_FAILED) return resolveApiErrorMessage(error, failed);

  const reason = error.details?.reason;
  // Read as a plain table: a newer hub may send a reason this client does not know.
  const why = new Map(Object.entries(messages.writeReason)).get(reason ?? '');
  if (reason === 'applied-unreadable' && why) return why;
  return why ? `${failed} ${why}` : failed;
}
