/**
 * A command-line tool the runtime ran for the hub, and how it failed.
 *
 * `git.exec` and `gh.exec` report a failure in the same shape under a different
 * `details.kind`, so the error fields and the mapping live here once. Each tool
 * keeps its own subclass, because callers tell a Git failure from a gh one with
 * `instanceof`.
 */

import { RemoteError } from '@mangostudio/protocol';

import { detailBoolean, detailExitCode, detailString, isAbortError } from './remote-error-details';

export class RuntimeCliError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly args: readonly string[];
  /** True when the caller cancelled the request rather than the tool failing. */
  readonly aborted: boolean;

  /** `label` names the tool in the message of a failure that printed nothing. */
  constructor(
    label: string,
    args: readonly string[],
    exitCode: number | null,
    stderr: string,
    aborted: boolean,
    stdout: string
  ) {
    super(stderr.trim() || stdout.trim() || `${label} command failed.`);
    this.exitCode = exitCode;
    this.stderr = stderr.trim();
    this.stdout = stdout.trim();
    this.args = [...args];
    this.aborted = aborted;
  }
}

/** What tells one tool's failures from another's when mapping them. */
export interface RuntimeCliFailureKind<E extends RuntimeCliError> {
  readonly ErrorClass: new (
    args: readonly string[],
    exitCode: number | null,
    stderr: string,
    aborted?: boolean,
    stdout?: string
  ) => E;
  /** The `details.kind` the runtime puts on this tool's failures. */
  readonly kind: string;
  readonly label: string;
}

/**
 * Maps whatever a runtime CLI call rejected with onto that tool's error class.
 *
 * @example
 * throw mapRuntimeCliFailure(
 *   { ErrorClass: GitCliError, kind: 'git_execution', label: 'Git' },
 *   args,
 *   error
 * );
 */
export function mapRuntimeCliFailure<E extends RuntimeCliError>(
  { ErrorClass, kind, label }: RuntimeCliFailureKind<E>,
  args: readonly string[],
  error: unknown
): E {
  if (isAbortError(error)) {
    return new ErrorClass(args, null, `${label} command aborted.`, true);
  }
  if (error instanceof RemoteError && detailString(error, 'kind') === kind) {
    // The argv is the one this hub sent. The runtime echoes it back, but a
    // refusal raised before launch (a missing cwd, a preparation timeout)
    // echoes an empty list, and an older runtime may do the same.
    return new ErrorClass(
      args,
      detailExitCode(error),
      detailString(error, 'stderr') ?? error.message,
      detailBoolean(error, 'aborted'),
      detailString(error, 'stdout') ?? ''
    );
  }
  return new ErrorClass(
    args,
    null,
    error instanceof Error ? error.message : `${label} command failed.`
  );
}
