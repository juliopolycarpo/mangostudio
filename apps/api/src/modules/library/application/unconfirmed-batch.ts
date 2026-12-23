import {
  environmentUnavailableText,
  isEnvironmentUnavailable,
} from '../../../lib/environment-unavailable';

/** The destination an operation names, whichever way the batch changes it. */
interface BatchOperation {
  readonly resourceKey: string;
  readonly locationId: string;
}

/**
 * Failure rows for a machine whose write call threw instead of answering.
 *
 * A multi-machine write uses this once an earlier machine has already changed:
 * throwing at that point would discard the backup handles of the finished
 * machines, which are the caller's only way to undo them. The original error is
 * logged here and never copied into a row, because its text can name hub paths.
 *
 * @example
 * failed.push(...unconfirmedBatchFailures('ssh-box', operations, 'remove-failed', error));
 */
export function unconfirmedBatchFailures<Reason extends string>(
  environmentId: string,
  operations: readonly BatchOperation[],
  reason: Reason,
  error: unknown
): {
  resourceKey: string;
  environmentId: string;
  locationId: string;
  reason: Reason;
  message: string;
}[] {
  console.error(`[library] The write on environment "${environmentId}" threw:`, error);
  // Only a connect failure proves nothing was sent. After any other error the
  // machine may hold some of the changes, so the row must not deny it.
  const message = isEnvironmentUnavailable(error)
    ? environmentUnavailableText(error)
    : 'The environment did not confirm this change, so it may have been made. Preview again to check.';
  return operations.map(({ resourceKey, locationId }) => ({
    resourceKey,
    environmentId,
    locationId,
    reason,
    message,
  }));
}
