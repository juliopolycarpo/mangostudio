import type { GitRepoState, GitStatus } from '@mangostudio/shared/git';

import { parseGitStatus } from '../domain/status-parser';
import {
  GitCliError,
  type GitRuntimeSelection,
  isGitAvailable,
  runGit,
} from '../infrastructure/git-cli';
import { readGitOperation } from './git-operation';
import { readPushTarget } from './git-push-target';
import { resolveRepoKey } from './git-repo-key';

const NOT_A_REPOSITORY_EXIT_CODE = 128;
/**
 * Git exits 128 for every fatal error, so the message is what separates "this
 * directory has no repository" from failures that must stay visible — dubious
 * ownership, an unreadable object store, a missing working directory.
 */
const NOT_A_REPOSITORY_PATTERN = /not a git repository/i;

function isMissingRepository(error: unknown): boolean {
  return (
    error instanceof GitCliError &&
    error.exitCode === NOT_A_REPOSITORY_EXIT_CODE &&
    NOT_A_REPOSITORY_PATTERN.test(error.stderr)
  );
}

export async function getRepoRoot(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<string | null> {
  try {
    const result = await runGit(['rev-parse', '--show-toplevel'], {
      cwd: workdir,
      signal,
      ...selection,
    });
    return result.stdout.trim();
  } catch (error) {
    if (isMissingRepository(error)) return null;
    throw error;
  }
}

export interface RepoLocation {
  /** The top of the working tree. */
  readonly root: string;
  /** This worktree's own git directory, where Git keeps what is in progress. */
  readonly gitDir: string;
}

/** {@link getRepoRoot} with the git directory, from the same Git process. */
export async function getRepoLocation(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<RepoLocation | null> {
  try {
    const result = await runGit(['rev-parse', '--show-toplevel', '--absolute-git-dir'], {
      cwd: workdir,
      signal,
      ...selection,
    });
    const [root = '', gitDir = ''] = result.stdout.split(/\r?\n/);
    return { root, gitDir };
  } catch (error) {
    if (isMissingRepository(error)) return null;
    throw error;
  }
}

/** Reads `git status`, limited to `pathspecs` when there are any. */
export async function getRepoStatus(
  root: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection,
  pathspecs: readonly string[] = []
) {
  const args = ['status', '--porcelain=v2', '--branch', '-z', '--', ...pathspecs];
  const result = await runGit(args, {
    cwd: root,
    signal,
    ...selection,
  });
  return parseGitStatus(result.stdout);
}

/** Adds where a push of the checked-out branch goes, when that is not the obvious remote. */
async function withPushTarget(
  status: GitStatus,
  root: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitStatus> {
  if (status.branch.name === null) return status;
  const pushTarget = await readPushTarget(
    (args, options) => runGit(args, { ...options, cwd: root, signal, ...selection }),
    status.branch.name
  );
  return pushTarget ? { ...status, branch: { ...status.branch, pushTarget } } : status;
}

/** The status the Git panel shows: `git status`, the push target and the operation in progress. */
export async function getWorktreeStatus(
  { root, gitDir }: RepoLocation,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitStatus> {
  const listed = await getRepoStatus(root, signal, selection);
  const [status, { operation }] = await Promise.all([
    withPushTarget(listed, root, signal, selection),
    readGitOperation(gitDir, selection, signal),
  ]);
  return operation ? { ...status, operation } : status;
}

export async function getRepoState(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitRepoState> {
  if (!(await isGitAvailable(selection))) return { state: 'git-unavailable' };

  const location = await getRepoLocation(workdir, signal, selection);
  if (!location) return { state: 'not-a-repo', workdir };
  const { root } = location;

  // The key read is independent of the status read, so they overlap; a failed
  // key resolves to `undefined` and costs the state nothing.
  const [status, repoKey] = await Promise.all([
    getWorktreeStatus(location, signal, selection),
    resolveRepoKey(selection, root),
  ]);
  return {
    state: 'repo',
    workdir,
    root,
    status,
    ...(repoKey ? { repoKey } : {}),
  };
}
