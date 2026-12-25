import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { Messages } from '@mangostudio/shared/i18n';

import { ApiError, resolveApiErrorMessage } from '@/lib/utils';

/**
 * Why a server could not be saved, in the reader's language where the hub gives the reason a code.
 *
 * @example mcpSaveErrorMessage(error, t.settings.mcp, t.settings.mcp.failedToUpdate)
 */
export function mcpSaveErrorMessage(
  error: unknown,
  messages: Pick<Messages['settings']['mcp'], 'secretNotStored'>,
  fallback: string
): string {
  return error instanceof ApiError && error.code === ERROR_CODES.SECRET_NOT_STORED
    ? messages.secretNotStored
    : resolveApiErrorMessage(error, fallback);
}
