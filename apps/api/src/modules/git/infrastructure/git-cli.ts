import type { RuntimeGitExecResult } from '@mangostudio/shared/runtime-contract';

import { isEnvironmentUnavailable } from '../../../lib/environment-unavailable';
import { getRuntimeClient } from '../../../services/runtime-client';
import {
  mapRuntimeCliFailure,
  RuntimeCliError,
} from '../../../services/runtime-client/runtime-cli-error';

export interface GitRuntimeSelection {
  readonly userId: string;
  readonly environmentId: string;
}

export interface RunGitOptions {
  readonly cwd: string;
  readonly userId?: string;
  readonly environmentId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly acceptedExitCodes?: readonly number[];
}

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export class GitCliError extends RuntimeCliError {
  constructor(
    args: readonly string[],
    exitCode: number | null,
    stderr: string,
    aborted = false,
    stdout = ''
  ) {
    super('Git', args, exitCode, stderr, aborted, stdout);
    this.name = 'GitCliError';
  }
}

/**
 * The runtime refuses to launch Git in a cwd that is not an existing directory
 * — `FreshLaunch::check` in `crates/mangostudio-runtime-cold/src/commands/service.rs`
 * — before Git runs, so the failure has no exit code and no structured reason;
 * its message is the only thing that names it. Anchored on both ends so a Git
 * stderr that merely mentions a cwd never matches.
 */
const MISSING_WORKDIR_PATTERN = /^Invalid cwd .+; expected an existing directory\.$/s;

/**
 * True when the runtime refused a Git call because its cwd no longer exists —
 * typically a chat whose workdir was deleted from disk.
 *
 * @example
 * if (isMissingWorkdirError(error)) return null; // nothing to report for a deleted workdir
 */
export function isMissingWorkdirError(error: unknown): boolean {
  return (
    error instanceof GitCliError &&
    error.exitCode === null &&
    !error.aborted &&
    MISSING_WORKDIR_PATTERN.test(error.stderr)
  );
}

/** The message `map_terminal` in the same file gives a command past its output cap. */
const OUTPUT_LIMIT_PATTERN = /^Git output exceeded \d+ bytes\.$/;

/**
 * True when the runtime stopped a Git call because it printed more than the
 * runtime captures. Nothing of the output is returned.
 *
 * @example
 * if (isOutputLimitError(error)) return await readDiffStat(); // a shorter answer
 */
export function isOutputLimitError(error: unknown): boolean {
  return error instanceof GitCliError && OUTPUT_LIMIT_PATTERN.test(error.stderr);
}

/**
 * Overrides user configuration that writes into the output callers parse.
 * `log.showSignature` prints lines about a signed commit to stdout, ahead of
 * the requested format, in `log`, `show` and `stash list`.
 */
const PARSEABLE_OUTPUT_CONFIG = ['-c', 'log.showSignature=false'] as const;

/**
 * Runs Git via the runtime `git.exec` method and maps failures to GitCliError.
 *
 * Every Git call that reads repository state goes through here — status, diff,
 * log, branch and ref listings — and every one of them treats the output as
 * authoritative rather than as an advisory log line. (`lib/build-info.ts` runs
 * git directly, but that is synchronous local git for build metadata, with no
 * runtime pipe to be held open.) So a capture the runtime flagged
 * `incomplete` — a surviving helper still held a pipe when it stopped reading —
 * is rejected here rather than returned: a short `status --porcelain` reading
 * as a clean tree, or a short `diff` reading as no changes, is a wrong answer
 * wearing the shape of an ordinary one.
 */
export async function runGit(
  args: readonly string[],
  options: RunGitOptions
): Promise<GitCommandResult> {
  let result: RuntimeGitExecResult;
  try {
    const runtime = await getRuntimeClient(options.userId, options.environmentId, options.signal);
    result = await runtime.git.exec(
      {
        args: [...PARSEABLE_OUTPUT_CONFIG, ...args],
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        acceptedExitCodes: options.acceptedExitCodes,
      },
      { signal: options.signal }
    );
  } catch (error) {
    // A connect refusal happened before anything was sent; keep its type so the
    // route can answer 503 instead of a generic Git failure.
    if (isEnvironmentUnavailable(error)) throw error;
    throw mapGitFailure(args, error);
  }
  if (result.incomplete) {
    throw new GitCliError(
      args,
      result.exitCode,
      'Git exited, but a surviving helper process still held its output pipe; the capture is incomplete.',
      false,
      result.stdout
    );
  }
  return result;
}

/**
 * Reads Git availability from the connected runtime's manifest on every call
 * rather than memoizing it. A memo keyed by environment outlives the connection
 * it described: disconnects, config changes, and a deleted id recreated against
 * a different target would all keep answering for the old runtime. The
 * connection manager already caches the connection and its manifest, so a
 * connected environment costs a map lookup here.
 *
 * An environment the hub cannot reach rejects with the connect refusal instead
 * of answering `false`: whether that machine has Git is unknown, and "Git is not
 * available" or "not a repository" would send the user to fix the wrong thing.
 */
export async function isGitAvailable(selection: GitRuntimeSelection): Promise<boolean> {
  try {
    const runtime = await getRuntimeClient(selection.userId, selection.environmentId);
    return runtime.manifest.git.available;
  } catch (error) {
    if (isEnvironmentUnavailable(error)) throw error;
    return false;
  }
}

function mapGitFailure(args: readonly string[], error: unknown): GitCliError {
  return mapRuntimeCliFailure(
    { ErrorClass: GitCliError, kind: 'git_execution', label: 'Git' },
    args,
    error
  );
}
