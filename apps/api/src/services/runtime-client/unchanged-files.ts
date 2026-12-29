/**
 * Whether a failed file mutation proves that the runtime changed nothing.
 *
 * Only a refusal proves it: the request never left this hub, or the runtime
 * answered with a check it runs before it writes. Everything else leaves the
 * outcome unknown (a lost connection, a deadline, a cancel, a fault inside the
 * runtime, a failure that names files it could not put back), and the caller
 * must assume that files may have changed.
 */

import { RemoteError, RESERVED_ERROR_CODES } from '@mangostudio/protocol';
import { CONSENT_DENIED_KIND } from '@mangostudio/shared/runtime-contract';

import { detailBoolean, detailString } from './remote-error-details';
import { isRequestNotSent, noReplyOf } from './request-not-sent';

/** Answers the runtime gives before any handler writes. */
const REFUSED_CODES: ReadonlySet<string> = new Set([
  RESERVED_ERROR_CODES.DENIED,
  RESERVED_ERROR_CODES.INVALID_REQUEST,
  RESERVED_ERROR_CODES.INVALID_PARAMS,
  RESERVED_ERROR_CODES.METHOD_UNSUPPORTED,
]);

/**
 * `details.kind` of the filesystem service's own refusals. `path_access` also
 * carries failures from a commit, which name what they could not restore.
 */
const REFUSED_KINDS: ReadonlySet<string> = new Set([
  CONSENT_DENIED_KIND,
  'path_access',
  'tool_argument',
  'file_not_read',
  'partial_read',
  'stale_file',
  'stale_line_numbers',
  'unobserved_line_numbers',
  // The response would not fit a frame; the runtime checks before it commits.
  'snapshot_too_large',
]);

const provenUnchanged = new WeakSet<Error>();

/**
 * Keeps what the wire error said once it is translated, which drops the details.
 *
 * @example
 * const failure = translate(error);
 * noteRuntimeFailure(error, failure);
 */
export function noteRuntimeFailure(wireError: unknown, translated: Error): void {
  if (refusedWithoutWriting(wireError)) provenUnchanged.add(translated);
}

/**
 * True when `error` came from a runtime request that certainly changed no file.
 *
 * @example
 * if (!provesNothingChanged(error)) keepTheWriteOnRecord();
 */
export function provesNothingChanged(error: unknown): boolean {
  return error instanceof Error && provenUnchanged.has(error);
}

function refusedWithoutWriting(error: unknown): boolean {
  // First: the class adds no member, so the guard's false branch would narrow a RemoteError away.
  if (isRequestNotSent(error)) return true;
  if (!(error instanceof RemoteError)) return false;
  if (noReplyOf(error)) return false;
  if (detailBoolean(error, 'pathsMayHaveChanged') || error.details?.changedPaths !== undefined) {
    return false;
  }
  const kind = detailString(error, 'kind');
  return REFUSED_CODES.has(error.code) || (kind !== undefined && REFUSED_KINDS.has(kind));
}
