import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { TurnInterruptionReasonCode } from '@mangostudio/shared/turn-recovery';

import { DISK_FULL_MESSAGE, isDiskFull } from '../../../lib/disk-full';
import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';
import { getErrorCode } from '../../../lib/error-code';
import { GENERATION_DEADLINE_MESSAGE } from '../../../lib/generation-deadline-response';
import { vendorErrorText } from '../../../lib/vendor-error-text';
import { GenerationDeadlineError } from '../../../services/providers/core/generation-deadline';

const CONNECTION_LOST_MESSAGE = 'The connection to the model provider was lost. Try again.';

/**
 * Bun's own error for a socket that dropped, which advises whoever wrote the
 * `fetch()` call. A vendor SDK passes it on untouched when the reply is already
 * streaming. Known by its text: most adapters report a failed turn as text, and
 * its `ECONNRESET` code is gone by then.
 */
const CONNECTION_LOST_TEXT = /socket connection was closed unexpectedly.*fetch\(\)/s;

export interface TurnFailureDescription {
  /** The error's own text, for the hub log. */
  readonly rawMessage: string;
  /** The text persisted in the transcript and sent to the client. */
  readonly message: string;
  readonly code?: string;
}

/**
 * What a failed turn tells the user, shared by every route that records one.
 * An unreachable environment gets the fixed text the HTTP routes use; the
 * diagnostic (paths, usernames) stays in the hub log, and so does a key that a
 * vendor's own text quotes. A full disk says so in words a user can act on.
 */
export function describeTurnFailure(error: unknown): TurnFailureDescription {
  const rawMessage = error instanceof Error ? error.message : 'Stream generation failed';
  const unavailable = isEnvironmentUnavailable(error) ? error : undefined;
  const connectionLost = CONNECTION_LOST_TEXT.test(rawMessage);
  // Not every caller logs the raw text, and this one is replaced.
  if (connectionLost) console.warn('[turn] provider connection lost:', rawMessage);
  // A deadline's own text names the provider and the limit; the transcript gets
  // the fixed message the 504 answer carries.
  const message = unavailable
    ? environmentUnavailableText(unavailable)
    : error instanceof GenerationDeadlineError
      ? GENERATION_DEADLINE_MESSAGE
      : isDiskFull(error)
        ? DISK_FULL_MESSAGE
        : connectionLost
          ? CONNECTION_LOST_MESSAGE
          : vendorErrorText(rawMessage);
  const code = unavailable ? ERROR_CODES.ENVIRONMENT_UNAVAILABLE : getErrorCode(error);
  return { rawMessage, message, ...(code ? { code } : {}) };
}

/**
 * The provider call of a one-shot reply failed. Tells the HTTP route that the
 * reason is the vendor's and may be shown, unlike a fault of the hub itself.
 */
export class ProviderReplyError extends Error {
  readonly code?: string;

  constructor(cause: unknown) {
    const { message, code } = describeTurnFailure(cause);
    super(message, { cause });
    this.name = 'ProviderReplyError';
    this.code = code;
  }
}

const ABORT_REASON_CODES = [
  'client_disconnect',
  'user_cancelled',
  'server_restart',
] as const satisfies readonly TurnInterruptionReasonCode[];

export type TurnAbortReasonCode = (typeof ABORT_REASON_CODES)[number] | 'unknown';

/** Why an aborted turn stopped, from the reason its signal was aborted with. */
export function getAbortInterruptionReason(signal: AbortSignal): TurnAbortReasonCode {
  const reason: unknown = signal.reason;
  return ABORT_REASON_CODES.find((code) => code === reason) ?? 'unknown';
}
