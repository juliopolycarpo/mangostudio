import { ERROR_CODES } from '@mangostudio/shared/errors';

import { formatMessage } from '@/lib/i18n-format';
import { ApiError } from '@/lib/utils';

/** The Git command the hub refused for, when it refused because one is in progress. */
export function unfinishedOperationOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code !== ERROR_CODES.GIT_OPERATION_UNFINISHED) return undefined;
  return error.details?.operation;
}

/**
 * `template` naming the operation that stopped a step, or undefined when the
 * step failed for another reason.
 *
 * @example
 * toast(operationRefusal(error, t.git.operation.switchRefused) ?? fallback, 'error');
 */
export function operationRefusal(error: unknown, template: string): string | undefined {
  const operation = unfinishedOperationOf(error);
  return operation ? formatMessage(template, { operation }) : undefined;
}
