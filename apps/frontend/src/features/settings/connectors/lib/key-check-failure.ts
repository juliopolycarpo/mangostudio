import type { ConnectorKeyCheckReason } from '@mangostudio/shared/connectors';

import { formatMessage } from '@/lib/i18n-format';
import { ApiError } from '@/lib/utils';

export type KeyCheckMessages = Readonly<Record<ConnectorKeyCheckReason, string>>;

/** The translated text of a refused connector key; nothing for any other failure. */
export function describeKeyCheckFailure(
  error: unknown,
  messages: KeyCheckMessages
): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const reason = error.details?.reason;
  if (!reason || !Object.hasOwn(messages, reason)) return undefined;
  return formatMessage(messages[reason as ConnectorKeyCheckReason], {
    status: error.details?.status ?? '',
  });
}
