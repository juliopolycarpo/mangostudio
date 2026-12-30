import { type ApiErrorResponse, ERROR_CODES } from '@mangostudio/shared/errors';

import type { ProviderReplyError } from '../application/turn-failure';

/**
 * Maps a provider's refusal or failure to its HTTP answer: 502 with the reason, whose keys are
 * already replaced. The code is the error's own when it is one of ours; a vendor's is not part
 * of the API.
 *
 * @example
 * const refusal = providerReplyErrorResponse(error);
 * return apiErrorStatus(refusal.status, refusal.body);
 */
export function providerReplyErrorResponse(error: ProviderReplyError): {
  readonly status: 502;
  readonly body: ApiErrorResponse;
} {
  const code = Object.values(ERROR_CODES).find((known) => known === error.code);
  return {
    status: 502,
    body: { error: error.message, code: code ?? ERROR_CODES.PROVIDER_ERROR },
  };
}
