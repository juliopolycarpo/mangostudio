/**
 * One rule for why a connector's key could not be verified, for every provider.
 *
 * Vendor SDKs and plain requests report the same failure in their own error
 * types. Whatever is thrown by a healthcheck is read here, so that a rejected
 * key or a vendor outage never answers as a fault of the hub.
 */

import type { ConnectorKeyCheckReason } from '@mangostudio/shared/connectors';
import type { ProviderType } from '@mangostudio/shared/types';

// The vendor's own text stays on `cause`: it can repeat part of the key.
const MESSAGES: Record<ConnectorKeyCheckReason, string> = {
  'key-rejected': 'The provider rejected the API key.',
  'request-refused': 'The provider refused the request used to check the API key.',
  'provider-unavailable':
    'The API key could not be checked: the provider did not answer or failed.',
};

export class ProviderKeyCheckError extends Error {
  constructor(
    readonly provider: ProviderType,
    readonly reason: ConnectorKeyCheckReason,
    /** The HTTP status the vendor answered, when it answered. */
    readonly vendorStatus?: number,
    options?: ErrorOptions
  ) {
    const answered = vendorStatus === undefined ? '' : ` (HTTP ${vendorStatus})`;
    super(`${MESSAGES[reason]}${answered}`, options);
    this.name = 'ProviderKeyCheckError';
  }
}

/** The reason an HTTP status of a failed check stands for; none means no answer. */
export function keyCheckReasonOf(status: number | undefined): ConnectorKeyCheckReason {
  if (status === 401 || status === 403) return 'key-rejected';
  // A timeout or a rate limit says nothing about the key or the request.
  if (status === undefined || status === 408 || status === 429 || status >= 500) {
    return 'provider-unavailable';
  }
  return 'request-refused';
}

/** Adapters wrap the vendor's error, so the status may sit on a `cause`. */
function readVendorStatus(error: unknown, depth = 0): number | undefined {
  if (!(error instanceof Error) || depth > 3) return undefined;
  const { status } = error as { status?: unknown };
  return typeof status === 'number' ? status : readVendorStatus(error.cause, depth + 1);
}

/** // Usage: throw asProviderKeyCheckError('anthropic', error); */
export function asProviderKeyCheckError(
  provider: ProviderType,
  error: unknown
): ProviderKeyCheckError {
  if (error instanceof ProviderKeyCheckError) return error;
  const status = readVendorStatus(error);
  return new ProviderKeyCheckError(provider, keyCheckReasonOf(status), status, { cause: error });
}
