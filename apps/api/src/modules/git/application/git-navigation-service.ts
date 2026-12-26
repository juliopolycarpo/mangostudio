import { join } from 'node:path';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import {
  type GitCommitDetailsResponse,
  type GitCommitFile,
  type GitDiffResponse,
  type GitHeadMessageResponse,
  type GitHistoryResponse,
  splitCommitMessage,
} from '@mangostudio/shared/git';

import { getHomeMangoDir, getRuntimeHomeMangoDir } from '../../../lib/config';
import { resolvePathThroughExistingAncestor } from '../../../lib/path-containment';
import { resolveContainedPath as resolvePathInside } from '../../../utils/paths';
import { parseCommitterIdentity } from '../domain/commit-command';
import { hasOurVersion, parseConflictKind } from '../domain/conflict-parser';
import { GIT_LOG_FORMAT, parseCommitFiles, parseHistoryLog } from '../domain/history-parser';
import {
  GitPathValidationError,
  resolveContainedPath,
  validateRepoPaths,
} from '../domain/path-validation';
import { GitCliError, type GitRuntimeSelection, runGit } from '../infrastructure/git-cli';
import { getRepoStatus } from './git-status-service';
import { GitWriteError, mapWriteFailure, requireRepoRoot } from './git-write-service';

const HISTORY_PAGE_SIZE = 20;
const BINARY_DIFF_PATTERN = /^Binary files |^GIT binary patch$/m;
/** What `git diff` prints for an unmerged path: a combined diff, or only its name. */
const UNMERGED_DIFF_PATTERN = /^(?:diff --(?:cc|combined) |\* Unmerged path )/;

export async function listHistory(
  workdir: string,
  cursor: string | undefined,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitHistoryResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    const offset = Number(cursor ?? 0);
    const result = await runGit(
      [
        'log',
        `--format=${GIT_LOG_FORMAT}`,
        '--numstat',
        `--max-count=${HISTORY_PAGE_SIZE + 1}`,
        `--skip=${offset}`,
      ],
      { cwd: root, signal, ...selection }
    );
    const commits = parseHistoryLog(result.stdout);
    const hasMore = commits.length > HISTORY_PAGE_SIZE;
    return {
      commits: commits.slice(0, HISTORY_PAGE_SIZE),
      ...(hasMore ? { nextCursor: String(offset + HISTORY_PAGE_SIZE) } : {}),
    };
  } catch (error) {
    if (isEmptyHistory(error)) return { commits: [] };
    return mapWriteFailure(error, 'Reading history');
  }
}

/**
 * Resolves the identity `git commit --signoff` would append, so the form can
 * hide that one trailer without touching anybody else's.
 */
async function readSignoffIdentity(
  root: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<string | undefined> {
  try {
    const result = await runGit(['var', 'GIT_COMMITTER_IDENT'], {
      cwd: root,
      signal,
      ...selection,
    });
    return parseCommitterIdentity(result.stdout);
  } catch {
    // Without an identity git cannot sign off either, so every trailer stays.
    return undefined;
  }
}

/**
 * Reads the message of the commit an amend would replace, so the form can show
 * the author what they are about to rewrite instead of silently discarding it.
 */
export async function getHeadMessage(
  workdir: string,
  signOff: boolean,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitHeadMessageResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    const [result, signoffIdentity] = await Promise.all([
      runGit(['log', '-1', '--format=%H%x00%B'], { cwd: root, signal, ...selection }),
      signOff ? readSignoffIdentity(root, signal, selection) : undefined,
    ]);
    const separator = result.stdout.indexOf('\0');
    if (separator < 0) {
      throw new GitWriteError('There is no commit to amend.', 409, ERROR_CODES.AMEND_WITHOUT_HEAD);
    }
    return {
      hash: result.stdout.slice(0, separator).trim(),
      ...splitCommitMessage(result.stdout.slice(separator + 1), { signoffIdentity }),
    };
  } catch (error) {
    if (isEmptyHistory(error)) {
      throw new GitWriteError('There is no commit to amend.', 409, ERROR_CODES.AMEND_WITHOUT_HEAD);
    }
    return mapWriteFailure(error, 'Reading the HEAD commit message');
  }
}

export async function getCommitDetails(
  workdir: string,
  hash: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitCommitDetailsResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    const [summaryResult, nameStatusResult, numstatResult] = await Promise.all([
      // `-s` suppresses the diff, so the totals come from `sumCommitFiles`.
      runGit(['show', '-s', `--format=${GIT_LOG_FORMAT}`, hash], {
        cwd: root,
        signal,
        ...selection,
      }),
      runGit(
        ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '-M', '-C', hash],
        { cwd: root, signal, ...selection }
      ),
      runGit(['diff-tree', '--root', '--no-commit-id', '--numstat', '-r', '-z', '-M', '-C', hash], {
        cwd: root,
        signal,
        ...selection,
      }),
    ]);
    const commit = parseHistoryLog(summaryResult.stdout)[0];
    if (!commit) throw new GitWriteError('Commit not found.', 404, ERROR_CODES.NOT_FOUND);
    const files = parseCommitFiles(nameStatusResult.stdout, numstatResult.stdout);
    return {
      commit: {
        ...commit,
        ...sumCommitFiles(files),
      },
      files,
    };
  } catch (error) {
    if (
      error instanceof GitCliError &&
      /bad object|unknown revision|ambiguous argument/i.test(error.stderr)
    ) {
      throw new GitWriteError('Commit not found.', 404, ERROR_CODES.NOT_FOUND);
    }
    return mapWriteFailure(error, 'Reading commit');
  }
}

export async function getFileDiff(
  workdir: string,
  input: { path: string; staged?: boolean; commit?: string },
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitDiffResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    const [pathspec] = validateRepoPaths(root, [input.path]);
    if (!pathspec) throw new GitPathValidationError(input.path);

    let diff: string;
    if (input.commit) {
      diff = (
        await runGit(
          [
            'show',
            '--format=',
            '--no-ext-diff',
            '--no-color',
            '--find-renames',
            input.commit,
            '--',
            pathspec,
          ],
          { cwd: root, signal, ...selection }
        )
      ).stdout;
    } else {
      diff = (
        await runGit(
          [
            'diff',
            ...(input.staged ? ['--cached'] : []),
            '--no-ext-diff',
            '--no-color',
            '--',
            pathspec,
          ],
          { cwd: root, signal, ...selection }
        )
      ).stdout;
      if (UNMERGED_DIFF_PATTERN.test(diff)) {
        const conflicted = await readConflictDiff(root, pathspec, diff, signal, selection);
        if (conflicted) return { path: input.path, ...conflicted };
      }
      if (!input.staged && !diff) {
        const untrackedPath = await resolveUntrackedFile(
          root,
          input.path,
          pathspec,
          signal,
          selection
        );
        if (untrackedPath) {
          diff = (
            await runGit(['diff', '--no-index', '--no-color', '--', '/dev/null', untrackedPath], {
              cwd: root,
              signal,
              acceptedExitCodes: [1],
              ...selection,
            })
          ).stdout;
        }
      }
    }
    return { path: input.path, diff, binary: BINARY_DIFF_PATTERN.test(diff) };
  } catch (error) {
    if (error instanceof GitPathValidationError) {
      throw new GitWriteError(
        'Repository paths must stay inside the repository root.',
        422,
        ERROR_CODES.VALIDATION
      );
    }
    return mapWriteFailure(error, 'Reading diff');
  }
}

/**
 * What to show for an unmerged path. Git's own answer is a combined diff, or
 * nothing but the name when a side is missing, so the file on disk is compared
 * with one side instead: the conflict markers then read as added lines.
 *
 * Null when the path is no longer unmerged by the time the stages are read.
 */
async function readConflictDiff(
  root: string,
  pathspec: string,
  combined: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<Omit<GitDiffResponse, 'path'> | null> {
  const stages = await runGit(['ls-files', '-u', '-z', '--', pathspec], {
    cwd: root,
    signal,
    ...selection,
  });
  const conflict = parseConflictKind(stages.stdout);
  if (!conflict) return null;

  // Neither side of `both-deleted` kept the file, so there is nothing to compare.
  const side = conflict === 'both-deleted' ? null : hasOurVersion(conflict) ? '--ours' : '--theirs';
  const diff = side
    ? (
        await runGit(['diff', side, '--no-ext-diff', '--no-color', '--', pathspec], {
          cwd: root,
          signal,
          ...selection,
        })
      ).stdout
    : '';
  return {
    diff,
    // A binary file that kept one side's content compares equal to it; only the
    // combined diff still says that it is binary.
    binary: BINARY_DIFF_PATTERN.test(combined) || BINARY_DIFF_PATTERN.test(diff),
    conflict,
  };
}

/**
 * The path of `path` as Git reports it, when it is one untracked file whose
 * content may be shown; null otherwise.
 *
 * `git diff --no-index` reads whatever file it is given, so `git status` decides
 * first: it leaves out ignored files, `.git`, and everything inside submodules,
 * linked worktrees and nested repositories, and it follows the user's
 * `status.showUntrackedFiles`. It reports a whole directory with a trailing slash.
 *
 * Git's spelling of the path is returned, not the resolved one: a link to an
 * ignored file is then shown as a link and not as the file it points to.
 *
 * @throws GitPathValidationError when the path leaves the repository, also through a link
 */
async function resolveUntrackedFile(
  root: string,
  path: string,
  pathspec: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<string | null> {
  const containedPath = await resolveContainedPath(root, path, selection);
  if (!containedPath || isHubFile(root, containedPath, selection)) return null;

  const { untracked } = await getRepoStatus(root, signal, selection, [pathspec]);
  const [file] = untracked;
  return untracked.length === 1 && file && !file.path.endsWith('/') ? file.path : null;
}

/**
 * Whether the path is in this hub's own folder. A home directory kept in Git can
 * report that folder as untracked, and it holds the auth secret, the provider
 * keys and the control token.
 */
function isHubFile(root: string, containedPath: string, selection: GitRuntimeSelection): boolean {
  if (selection.environmentId !== LOCAL_ENVIRONMENT_ID) return false;
  const file = join(root, containedPath);
  return [getHomeMangoDir(), getRuntimeHomeMangoDir()].some(
    (folder) => resolvePathInside(resolvePathThroughExistingAncestor(folder), file) !== null
  );
}

function isEmptyHistory(error: unknown): boolean {
  return (
    error instanceof GitCliError &&
    error.exitCode === 128 &&
    /does not have any commits yet|bad default revision|ambiguous argument 'HEAD'/i.test(
      error.stderr
    )
  );
}

function sumCommitFiles(files: readonly GitCommitFile[]) {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { changedFiles: files.length, additions, deletions };
}
