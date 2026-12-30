import type { GitSettings } from '@mangostudio/shared/app-settings';
import { ERROR_CODES, type ErrorCode } from '@mangostudio/shared/errors';
import type {
  CheckoutRemoteBranchBody,
  CommitBody,
  CommitResponse,
  CreateBranchBody,
  DeleteBranchBody,
  DiscardPathsBody,
  GitBranchesResponse,
  GitOperation,
  GitPushBody,
  GitPushResponse,
  GitRepoState,
  GitStatus,
  InitRepoResponse,
  RenameBranchBody,
  StagePathsBody,
  StashApplyBody,
  StashDropBody,
  StashEntry,
  StashListResponse,
  StashPopBody,
  StashSaveBody,
  SwitchBranchBody,
  UnstagePathsBody,
} from '@mangostudio/shared/git';
import type { GitWriteOperation } from '@mangostudio/shared/realtime';

import { recordActivity } from '../../activity/application/record-activity';
import {
  parseBranchList,
  parseCheckoutBlockedPaths,
  parseRemoteBranchList,
} from '../domain/branch-parser';
import { buildCommitArgs } from '../domain/commit-command';
import { GitPathValidationError, validateRepoPaths } from '../domain/path-validation';
import { parseStashList, STASH_LIST_FORMAT } from '../domain/stash-parser';
import {
  GitCliError,
  type GitCommandResult,
  type GitRuntimeSelection,
  isGitAvailable,
  runGit,
  type RunGitOptions,
} from '../infrastructure/git-cli';
import { withMutationLock, withRepoMutationLock } from './git-mutation-lock';
import { type GitOperationState, readGitOperation } from './git-operation';
import { planPush, type PushPlan } from './git-push-target';
import { type GitInvalidationTarget, publishGitWriteInvalidation } from './git-realtime-service';
import {
  getRepoLocation,
  getRepoStatus,
  getWorktreeStatus,
  type RepoLocation,
} from './git-status-service';

type PathSelection = Pick<StagePathsBody | UnstagePathsBody, 'all' | 'paths'>;

/**
 * What every Git command of a mutation gets instead of the runtime's 15 s read
 * default: a commit runs hooks, and a switch, a stash or a discard rewrites the
 * tree through whatever filters the repository configures.
 */
export const GIT_MUTATION_TIMEOUT_MS = 60_000;
const REMOTE_TIMEOUT_MS = 120_000;
/** How often a drop looks its entry up again while other Git processes move the stack. */
const STASH_DROP_ATTEMPTS = 3;
/**
 * A line a conflict leaves in a file, for `git grep -E`. The longer runs are for a
 * `conflict-marker-size` attribute; `=` keeps Git's own length, because a longer
 * run underlines a heading in Markdown.
 */
const CONFLICT_MARKER_LINE = '^(<{7,}|>{7,}|[|]{7,})( |$)|^=======[[:space:]]*$';
const SIGNING_FAILURE_PATTERN =
  /gpg failed|failed to sign|signing failed|couldn't load public key|no private key|ssh-keygen/i;
const SIGNING_KEY_PROBLEM_PATTERN = /passphrase|\bagent\b|load key|signing ?key/i;
/** Without an agent that has the key, SSH and GPG have no terminal here to ask on. */
const SIGNING_PASSPHRASE_PATTERN = /passphrase|pinentry|inappropriate ioctl/i;
const MERGE_CONFLICT_PATTERN = /CONFLICT|Merge conflict|needs merge/i;

export class GitWriteError extends Error {
  constructor(
    message: string,
    // Literals, not `number`: the git routes answer `status(error.status, ...)`, and a
    // literal union types each status into Eden's error channel.
    readonly status: 404 | 409 | 422,
    readonly code: ErrorCode,
    /** What Git printed, or the named `details` a client acts on. */
    readonly detail?: string | Readonly<Record<string, string>>
  ) {
    super(message);
    this.name = 'GitWriteError';
  }
}

function runtimeSelection(target: GitInvalidationTarget): GitRuntimeSelection {
  return { userId: target.userId, environmentId: target.environmentId };
}

export async function requireRepoRoot(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<string> {
  return (await requireRepoLocation(workdir, signal, selection)).root;
}

async function requireRepoLocation(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<RepoLocation> {
  if (!(await isGitAvailable(selection))) {
    throw new GitWriteError('Git is not available on this system.', 409, ERROR_CODES.CONFLICT);
  }
  const location = await getRepoLocation(workdir, signal, selection);
  if (location) return location;
  throw new GitWriteError('Working directory is not a Git repository.', 409, ERROR_CODES.CONFLICT);
}

/** The line worth showing a user, whichever stream Git chose to write it on. */
export function commandDetail(error: GitCliError): string | undefined {
  return error.stderr || error.stdout || undefined;
}

/** Both streams together, for failure classification that must not miss a match. */
export function combinedCommandOutput(error: GitCliError): string {
  return [error.stderr, error.stdout].filter(Boolean).join('\n');
}

export function mapWriteFailure(error: unknown, operation: string): never {
  if (error instanceof GitWriteError) throw error;
  if (error instanceof GitPathValidationError) {
    throw new GitWriteError(
      'Repository paths must stay inside the repository root.',
      422,
      ERROR_CODES.VALIDATION
    );
  }
  if (error instanceof GitCliError) {
    if (/index\.lock|another git process/i.test(combinedCommandOutput(error))) {
      throw new GitWriteError(
        'The Git index is busy. Retry after the other Git operation finishes.',
        409,
        ERROR_CODES.GIT_LOCKED,
        commandDetail(error)
      );
    }
    throw new GitWriteError(
      `${operation} failed.`,
      422,
      ERROR_CODES.GIT_COMMAND_FAILED,
      commandDetail(error)
    );
  }
  throw error;
}

/** The commit HEAD points at; undefined in a repository without commits. */
async function readHeadHash(repo: LockedRepo): Promise<string | undefined> {
  try {
    return (await repo.git(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
  } catch (error) {
    if (error instanceof GitCliError && error.exitCode === 128) return undefined;
    throw error;
  }
}

/**
 * Refuses to leave `commit` behind when no branch, remote branch or tag has it:
 * the reflog that still names it is the leaving worktree's own, so Git deletes
 * the commit sooner or later. Git itself only prints a warning and goes on.
 * `abandonCommit` is the commit the user agreed to lose.
 */
export async function refuseToLoseCommit(
  git: GitInRepository,
  commit: string,
  abandonCommit: string | undefined
): Promise<void> {
  if (commit === abandonCommit) return;
  const holder = await git([
    'for-each-ref',
    '--count=1',
    '--format=%(refname)',
    '--contains',
    commit,
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ]);
  if (holder.stdout.trim()) return;
  throw new GitWriteError(
    `No branch or tag has the commits up to ${commit}. Create a branch there to keep them.`,
    409,
    ERROR_CODES.DETACHED_COMMITS,
    { tip: commit }
  );
}

/**
 * The checks every move of HEAD to another branch runs. An operation in progress
 * comes first: `git switch` refuses then, so asking about lost commits would lead
 * nowhere. Then {@link refuseToLoseCommit} for the commit a detached HEAD leaves.
 */
async function refuseUnsafeSwitch(
  git: GitInRepository,
  { operation }: GitOperationState,
  abandonCommit: string | undefined
): Promise<void> {
  refuseSwitchDuringOperation(operation);
  const onBranch = await git(['symbolic-ref', '--quiet', 'HEAD'], { acceptedExitCodes: [1] });
  if (onBranch.exitCode === 0) return;
  const head = await git(['rev-parse', '--verify', 'HEAD']);
  await refuseToLoseCommit(git, head.stdout.trim(), abandonCommit);
}

/**
 * The check every switch here runs, for a checkout another tool makes
 * (`gh pr checkout`). Call it under the repository's lock, right before.
 *
 * @example
 * await refuseToLoseDetachedHead(root, selection, body.abandonCommit);
 */
export async function refuseToLoseDetachedHead(
  root: string,
  selection: GitRuntimeSelection,
  abandonCommit: string | undefined
): Promise<void> {
  const location = await requireRepoLocation(root, undefined, selection);
  const repo = bindRepo(root, location, selection);
  await refuseUnsafeSwitch(repo.git, await repo.operation(), abandonCommit);
}

function refuseSwitchDuringOperation(operation: GitOperation | undefined): void {
  if (!operation) return;
  const { kind } = operation;
  throw new GitWriteError(
    `Branches cannot be switched while "git ${kind}" is in progress. Run "git ${kind} --continue" or "git ${kind} --abort" first.`,
    409,
    ERROR_CODES.GIT_OPERATION_UNFINISHED,
    { operation: kind }
  );
}

function isSigningFailure(output: string): boolean {
  if (SIGNING_FAILURE_PATTERN.test(output)) return true;
  // These words alone could come from a hook. Git prints this line when it has no commit to
  // write, which a hook that refuses never gets to.
  return /failed to write commit object/i.test(output) && SIGNING_KEY_PROBLEM_PATTERN.test(output);
}

function mapCommitFailure(error: unknown, operation: string): never {
  if (error instanceof GitCliError) {
    const output = combinedCommandOutput(error);
    if (isSigningFailure(output)) {
      const needsPassphrase = SIGNING_PASSPHRASE_PATTERN.test(output);
      throw new GitWriteError(
        needsPassphrase
          ? 'The signing key needs its passphrase, and Git cannot ask for it here.'
          : 'Git could not sign the commit. Check your configured GPG or SSH signing key.',
        422,
        needsPassphrase ? ERROR_CODES.SIGNING_KEY_LOCKED : ERROR_CODES.SIGNING_FAILED,
        commandDetail(error)
      );
    }
    if (/nothing to amend/i.test(output)) {
      throw new GitWriteError(
        'There is no commit to amend.',
        409,
        ERROR_CODES.AMEND_WITHOUT_HEAD,
        commandDetail(error)
      );
    }
    if (/nothing to commit|nothing added to commit|no changes added to commit/i.test(output)) {
      throw new GitWriteError(
        'There are no staged changes to commit.',
        409,
        ERROR_CODES.NOTHING_TO_COMMIT
      );
    }
  }
  return mapWriteFailure(error, operation);
}

/** Runs Git in one repository, on the machine that has it. */
export type GitInRepository = (
  args: readonly string[],
  options?: Pick<RunGitOptions, 'timeoutMs' | 'acceptedExitCodes'>
) => Promise<GitCommandResult>;

/** The repository one mutation holds the lock on, and Git bound to it. */
interface LockedRepo {
  readonly root: string;
  /**
   * Runs Git in the root, on the caller's runtime, within
   * `GIT_MUTATION_TIMEOUT_MS`. Not under the request's signal: a client that
   * goes away must not stop a write halfway.
   */
  readonly git: GitInRepository;
  readonly status: () => Promise<GitStatus>;
  readonly operation: () => Promise<GitOperationState>;
  readonly state: () => Promise<Extract<GitRepoState, { state: 'repo' }>>;
  readonly branches: () => Promise<GitBranchesResponse>;
  readonly stashes: () => Promise<StashListResponse>;
}

interface RepoMutation {
  /** Names the operation in the message of an otherwise unrecognised failure. */
  readonly label: string;
  /** The write whose cache slices are published once the mutation succeeded. */
  readonly publishes: GitWriteOperation;
  readonly mapFailure?: (error: unknown, operation: string) => never;
}

function bindRepo(
  workdir: string,
  location: RepoLocation,
  selection: GitRuntimeSelection
): LockedRepo {
  const { root, gitDir } = location;
  const status = () => getWorktreeStatus(location, undefined, selection);
  return {
    root,
    operation: () => readGitOperation(gitDir, selection),
    git: (args, options) =>
      runGit(args, { timeoutMs: GIT_MUTATION_TIMEOUT_MS, ...options, cwd: root, ...selection }),
    status,
    state: async () => ({ state: 'repo', workdir, root, status: await status() }),
    branches: () => readBranches(root, undefined, selection),
    stashes: () => readStashList(root, undefined, selection),
  };
}

/**
 * Runs one repository write under the repository's lock, then publishes what it
 * changed.
 *
 * The root is resolved before locking so every workdir that points into the same
 * repository serializes on one key — two chats rooted at `/repo` and `/repo/sub`
 * share a single `.git/index` and must not mutate it concurrently. The key itself
 * is `withRepoMutationLock`'s, which widens that to every worktree of the
 * repository: these mutations write refs and reflogs under the shared common
 * directory, not only the per-worktree index.
 *
 * `signal` can stop the call until the lock is held, not after: see
 * `withMutationLock`.
 *
 * Publishing comes after the lock is released and outside the failure mapping: a
 * failed write announces nothing, and a publish error is not a Git failure.
 *
 * @example
 * await runRepoMutation(workdir, target, signal, { label: 'Fetching remote', publishes: 'fetch' },
 *   async (repo) => {
 *     await repo.git(['fetch']);
 *     return await repo.state();
 *   }
 * );
 */
async function runRepoMutation<T>(
  workdir: string,
  target: GitInvalidationTarget,
  signal: AbortSignal | undefined,
  { label, publishes, mapFailure = mapWriteFailure }: RepoMutation,
  mutation: (repo: LockedRepo) => Promise<T>
): Promise<T> {
  let result: T;
  try {
    const selection = runtimeSelection(target);
    const location = await requireRepoLocation(workdir, signal, selection);
    result = await withRepoMutationLock(
      selection,
      location.root,
      () => mutation(bindRepo(workdir, location, selection)),
      signal
    );
  } catch (error) {
    return mapFailure(error, label);
  }
  publishGitWriteInvalidation(target, publishes);
  return result;
}

function selectedPaths(root: string, selection: PathSelection): string[] {
  if (selection.all) return [];
  return validateRepoPaths(root, selection.paths ?? []);
}

export async function initRepo(
  workdir: string,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<InitRepoResponse> {
  // The one mutation that cannot take the repository lock: there is no
  // repository yet, so there is no common directory to key on. The workdir is
  // what two concurrent `init` calls contend on, and nothing else can be
  // mutating a directory that is not a repository.
  const initialized = await withMutationLock(
    invalidationTarget.environmentId,
    workdir,
    async () => {
      const selection = runtimeSelection(invalidationTarget);
      if (!(await isGitAvailable(selection))) {
        throw new GitCliError(['init'], null, 'Git is not available.');
      }
      await runGit(['init'], {
        cwd: workdir,
        timeoutMs: GIT_MUTATION_TIMEOUT_MS,
        ...selection,
      });
      const result = await runGit(['rev-parse', '--show-toplevel'], {
        cwd: workdir,
        ...selection,
      });
      return { root: result.stdout.trim() };
    },
    signal
  );
  publishGitWriteInvalidation(invalidationTarget, 'init');
  return initialized;
}

/**
 * Refuses to stage conflicted files that still have conflict markers. Staging is
 * what tells Git a conflict is resolved, so after it nothing would keep the
 * markers out of a commit.
 */
async function refuseConflictMarkers(repo: LockedRepo, pathspecs: string[]): Promise<void> {
  const unmerged = await repo.git(['ls-files', '--unmerged', '-z', '--', ...pathspecs]);
  // One `<mode> <object> <stage>\t<path>` entry for each side of a conflict.
  const conflicted = new Set(
    unmerged.stdout
      .split('\0')
      .filter(Boolean)
      .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  );
  if (conflicted.size === 0) return;
  // As text also where an attribute calls the file binary, as lock files often do.
  const marked = await repo.git(
    [
      'grep',
      '--files-with-matches',
      '--null',
      '--no-color',
      '--text',
      '--extended-regexp',
      CONFLICT_MARKER_LINE,
      '--',
      ...validateRepoPaths(repo.root, [...conflicted]),
    ],
    { acceptedExitCodes: [1] }
  );
  const paths = marked.stdout.split('\0').filter(Boolean);
  if (paths.length === 0) return;
  throw new GitWriteError(
    `These files still have conflict markers: ${paths.join(', ')}`,
    409,
    ERROR_CODES.CONFLICT_MARKERS,
    { paths: paths.join('\n') }
  );
}

export function stagePaths(
  workdir: string,
  selection: PathSelection & Pick<StagePathsBody, 'withConflictMarkers'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitStatus> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Staging files', publishes: 'stage' },
    async (repo) => {
      const paths = selectedPaths(repo.root, selection);
      if (!selection.withConflictMarkers) await refuseConflictMarkers(repo, paths);
      await repo.git(selection.all ? ['add', '-A'] : ['add', '--', ...paths]);
      return await repo.status();
    }
  );
}

export function unstagePaths(
  workdir: string,
  selection: PathSelection,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitStatus> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Unstaging files', publishes: 'unstage' },
    async (repo) => {
      const paths = selectedPaths(repo.root, selection);
      const args =
        selection.all || (await readHeadHash(repo)) === undefined
          ? ['reset', '--', ...paths]
          : ['restore', '--staged', '--', ...paths];
      await repo.git(args);
      return await repo.status();
    }
  );
}

export function discardPaths(
  workdir: string,
  input: Pick<DiscardPathsBody, 'paths' | 'mode'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitStatus> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Discarding changes', publishes: 'discard' },
    async (repo) => {
      const pathspecs = validateRepoPaths(repo.root, input.paths);
      if (input.mode === 'tracked') {
        // Restore only the worktree so staged index entries survive.
        await repo.git(['restore', '--worktree', '--', ...pathspecs]);
        const restored = await repo.status();
        // Git leaves a submodule's checkout alone and still exits 0.
        const untouched = restored.unstaged.filter(
          ({ path, submodule }) => submodule && input.paths.includes(path)
        );
        if (untouched.length > 0) {
          throw new GitWriteError(
            `Git does not discard changes in a submodule from here: ${untouched.map(({ path }) => path).join(', ')}`,
            409,
            ERROR_CODES.CONFLICT
          );
        }
        return restored;
      }

      const status = await repo.status();
      const untracked = new Set(status.untracked.map((change) => change.path));
      for (const path of input.paths) {
        if (!untracked.has(path)) {
          throw new GitWriteError(
            `Path is not an untracked file: ${path}`,
            422,
            ERROR_CODES.VALIDATION
          );
        }
      }
      await repo.git(['clean', '-f', '--', ...pathspecs]);
      const cleaned = await repo.status();
      // `git clean -f` refuses to delete a directory owned by another Git
      // repository and still exits 0, so a surviving entry is a silent no-op that
      // must not be reported to the caller as a successful deletion.
      const survivors = new Set(cleaned.untracked.map((change) => change.path));
      const skipped = input.paths.filter((path) => survivors.has(path));
      if (skipped.length > 0) {
        throw new GitWriteError(
          `Git refused to delete paths owned by another repository: ${skipped.join(', ')}`,
          409,
          ERROR_CODES.CONFLICT
        );
      }
      return cleaned;
    }
  );
}

/**
 * Refuses an amend unless HEAD is still the commit the author was shown: another
 * chat, an agent or a terminal may have committed since, and amending would
 * replace that commit under the old one's message.
 */
async function requireHead(repo: LockedRepo, expectedHash: string): Promise<void> {
  const headHash = await readHeadHash(repo);
  if (headHash === undefined) {
    throw new GitWriteError('There is no commit to amend.', 409, ERROR_CODES.AMEND_WITHOUT_HEAD);
  }
  if (headHash === expectedHash) return;
  throw new GitWriteError(
    `The latest commit is ${headHash}, expected ${expectedHash}.`,
    409,
    ERROR_CODES.HEAD_CHANGED
  );
}

export function commitChanges(
  workdir: string,
  input: Pick<CommitBody, 'title' | 'body' | 'amend'>,
  settings: GitSettings,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<CommitResponse> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Commit', publishes: 'commit', mapFailure: mapCommitFailure },
    async (repo) => {
      const { operation } = await repo.operation();
      // A plain commit here would be the replayed commit under this person's name.
      if (operation?.replaying) {
        const { kind } = operation;
        throw new GitWriteError(
          `Nothing was committed: "git ${kind}" is replaying a commit. Stage the resolved files, then run "git ${kind} --continue", which keeps its author and message.`,
          409,
          ERROR_CODES.GIT_OPERATION_UNFINISHED,
          { operation: kind }
        );
      }
      if (input.amend !== undefined) await requireHead(repo, input.amend);

      const title = input.title.trim();
      const body = input.body?.trim() || undefined;
      await repo.git(
        buildCommitArgs({
          title,
          body,
          amend: input.amend !== undefined,
          signOff: settings.signOff,
          signCommits: settings.signCommits,
        })
      );

      // `%D` rides along so the activity row can name the branch without a
      // second round trip on a path the user is waiting on.
      const result = await repo.git(['log', '-1', '--format=%H%x00%s%x00%D']);
      const [hash = '', subject = '', decoration = ''] = result.stdout.split('\0');
      const commit = { hash: hash.trim(), subject: subject.trim() };

      void recordActivity({
        userId: invalidationTarget.userId,
        kind: 'commit_created',
        chatId: invalidationTarget.chatId,
        workdir,
        environmentId: invalidationTarget.environmentId,
        payload: { subject: commit.subject, branch: headBranchName(decoration) },
      });

      return commit;
    }
  );
}

/**
 * Refuses a stash that would lose work without a word. A stash resets the tree:
 * Git then forgets a merge, cherry-pick or revert that waits for its commit, and
 * the restored files would go into an ordinary one. Stashing the resolution of a
 * replayed commit makes `--continue` leave that commit out. Conflicted files
 * cannot be stashed at all, and Git only says "could not write index".
 */
async function refuseUnsafeStash(repo: LockedRepo, selection: GitRuntimeSelection): Promise<void> {
  const { operation, uncommitted } = await repo.operation();
  const kind = operation?.replaying ? operation.kind : uncommitted;
  if (kind) {
    throw new GitWriteError(
      operation?.replaying
        ? `Nothing was stashed: "git ${kind}" is replaying a commit, and would leave it out. Run "git ${kind} --continue" or "git ${kind} --abort" first.`
        : `Nothing was stashed: the "git ${kind}" in progress would be lost. Finish it or abort it first.`,
      409,
      ERROR_CODES.GIT_OPERATION_UNFINISHED,
      { operation: kind }
    );
  }
  const { conflicted } = await getRepoStatus(repo.root, undefined, selection);
  if (conflicted.length === 0) return;
  throw new GitWriteError(
    `Nothing was stashed: files are still in conflict: ${conflicted.map(({ path }) => path).join(', ')}`,
    409,
    ERROR_CODES.GIT_CONFLICTS_UNRESOLVED
  );
}

export function stashSave(
  workdir: string,
  input: Pick<StashSaveBody, 'message' | 'includeUntracked'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Saving stash', publishes: 'stashSave' },
    async (repo) => {
      await refuseUnsafeStash(repo, runtimeSelection(invalidationTarget));
      const message = input.message?.trim();
      const stashBefore = await readRefHash(repo, 'refs/stash');
      await repo.git([
        'stash',
        'push',
        ...(input.includeUntracked ? ['-u'] : []),
        ...(message ? ['-m', message] : []),
      ]);
      // Git exits 0 when it finds nothing to stash, and only its prose says so.
      if ((await readRefHash(repo, 'refs/stash')) === stashBefore) {
        throw new GitWriteError(
          input.includeUntracked
            ? 'Nothing was stashed: there are no changes.'
            : 'Nothing was stashed: tracked files have no changes. Untracked files are stashed only when included.',
          409,
          ERROR_CODES.NOTHING_TO_STASH
        );
      }
      return await repo.state();
    }
  );
}

/** Restores a stash into the worktree and removes the entry, unless it conflicted. */
export function stashPop(
  workdir: string,
  input: Pick<StashPopBody, 'hash'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  // Not `git stash pop`, which takes a position: applying by commit restores the
  // checked entry whatever happens to the stack meanwhile.
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Applying stash', publishes: 'stashPop' },
    async (repo) => {
      const stash = await requireStash(repo, input.hash);
      await applyStash(repo, stash);
      try {
        await dropStash(repo, stash);
      } catch (error) {
        // Someone else removed the entry after it was applied: that is a pop.
        if (!(error instanceof GitWriteError && error.code === ERROR_CODES.STASH_CHANGED)) {
          throw error;
        }
      }
      return await repo.state();
    }
  );
}

/** Restores a stash into the worktree while leaving the entry on the stack. */
export function stashApply(
  workdir: string,
  input: Pick<StashApplyBody, 'hash'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Applying stash', publishes: 'stashApply' },
    async (repo) => {
      await applyStash(repo, await requireStash(repo, input.hash));
      return await repo.state();
    }
  );
}

export function stashDrop(
  workdir: string,
  input: Pick<StashDropBody, 'hash'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<StashListResponse> {
  // Dropping only removes a stack entry, so the caller needs the new list
  // rather than the untouched worktree state every other stash write returns.
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Dropping stash', publishes: 'stashDrop' },
    async (repo) => {
      await dropStash(repo, await requireStash(repo, input.hash));
      return await repo.stashes();
    }
  );
}

/** The one stack entry holding `hash` right now; refuses when there is none, or several. */
async function requireStash(repo: LockedRepo, hash: string): Promise<StashEntry> {
  const { stashes } = await repo.stashes();
  const matches = stashes.filter((stash) => stash.hash === hash);
  if (matches.length === 1) return matches[0];
  throw new GitWriteError(
    matches.length === 0
      ? `Stash ${hash} is no longer in the stash list.`
      : `Stash ${hash} is in the stash list ${matches.length} times, expected once.`,
    409,
    ERROR_CODES.STASH_CHANGED
  );
}

async function applyStash(repo: LockedRepo, stash: StashEntry): Promise<void> {
  try {
    await repo.git(['stash', 'apply', stash.hash]);
  } catch (error) {
    // Only a merge-conflict failure means the stash actually landed; other
    // failures (a dirty index, an unreadable commit) must not be reported as
    // applied with conflicts just because the repo already had conflicts.
    if (error instanceof GitCliError && MERGE_CONFLICT_PATTERN.test(combinedCommandOutput(error))) {
      const status = await repo.status();
      if (status.conflicted.length > 0) {
        throw new GitWriteError(
          'The stash was applied with conflicts. Resolve them in the working tree.',
          409,
          ERROR_CODES.STASH_CONFLICT,
          commandDetail(error)
        );
      }
    }
    throw error;
  }
}

/**
 * Removes exactly `stash` from the stack.
 *
 * `git stash drop` takes only a position, and the hub's lock does not hold back a
 * terminal: a push between the lookup and the drop makes the position name
 * another entry. Git prints the commit it dropped, so a wrong one is put back
 * and the entry looked up again.
 */
async function dropStash(repo: LockedRepo, stash: StashEntry): Promise<void> {
  let { index } = stash;
  for (let attempt = 1; attempt <= STASH_DROP_ATTEMPTS; attempt += 1) {
    if (attempt > 1) ({ index } = await requireStash(repo, stash.hash));
    let output: string;
    try {
      ({ stdout: output } = await repo.git(['stash', 'drop', `stash@{${index}}`]));
    } catch (error) {
      // A drop elsewhere can leave the position past the end of the stack. Any
      // other failure repeats and is reported from the last attempt.
      if (error instanceof GitCliError && attempt < STASH_DROP_ATTEMPTS) continue;
      throw error;
    }
    // Only the hash: the words around it are translated.
    const droppedHash = /[0-9a-f]{40,64}/.exec(output)?.[0];
    if (droppedHash === undefined || droppedHash === stash.hash) return;
    await putStashBack(repo, droppedHash);
  }
  throw new GitWriteError(
    'Another Git process kept changing the stash list, so the entry was not removed from it.',
    409,
    ERROR_CODES.CONFLICT
  );
}

/** Returns a dropped entry to the top of the stack, under the message it had. */
async function putStashBack(repo: LockedRepo, hash: string): Promise<void> {
  try {
    const { stdout } = await repo.git(['show', '--no-patch', '--format=%s', hash]);
    await repo.git(['stash', 'store', '-m', stdout.trim(), hash]);
  } catch (error) {
    throw new GitWriteError(
      `Another stash was removed from the list. Run "git stash store ${hash}" to put it back.`,
      409,
      ERROR_CODES.CONFLICT,
      error instanceof GitCliError ? commandDetail(error) : undefined
    );
  }
}

export async function stashList(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<StashListResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    return await readStashList(root, signal, selection);
  } catch (error) {
    return mapWriteFailure(error, 'Listing stashes');
  }
}

async function readStashList(
  root: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<StashListResponse> {
  const result = await runGit(['stash', 'list', STASH_LIST_FORMAT], {
    cwd: root,
    signal,
    ...selection,
  });
  return { stashes: parseStashList(result.stdout) };
}

export async function listBranches(
  workdir: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitBranchesResponse> {
  try {
    const root = await requireRepoRoot(workdir, signal, selection);
    return await readBranches(root, signal, selection);
  } catch (error) {
    return mapWriteFailure(error, 'Listing branches');
  }
}

async function readBranches(
  root: string,
  signal: AbortSignal | undefined,
  selection: GitRuntimeSelection
): Promise<GitBranchesResponse> {
  // Not `refname:short`: next to a tag of the same name it answers `heads/<name>`,
  // which no other command here takes for the branch.
  const [localResult, remoteResult] = await Promise.all([
    runGit(
      [
        'for-each-ref',
        '--format=%(refname:lstrip=2)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track,nobracket)%00',
        'refs/heads',
      ],
      { cwd: root, signal, ...selection }
    ),
    runGit(['for-each-ref', '--format=%(refname:lstrip=2)%00', 'refs/remotes'], {
      cwd: root,
      signal,
      ...selection,
    }),
  ]);
  const branches = parseBranchList(localResult.stdout);
  const localNames = new Set(branches.map((branch) => branch.name));
  const remotes = parseRemoteBranchList(remoteResult.stdout).filter(
    (remote) => !localNames.has(remote.name)
  );
  return { branches, remotes };
}

export function switchBranch(
  workdir: string,
  input: Pick<SwitchBranchBody, 'name' | 'abandonCommit'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Switching branches', publishes: 'switchBranch' },
    async (repo) => {
      await refuseUnsafeSwitch(repo.git, await repo.operation(), input.abandonCommit);
      try {
        await repo.git(['switch', '--', input.name]);
      } catch (error) {
        mapBranchSwitchFailure(error);
      }
      return await repo.state();
    }
  );
}

/**
 * Creates a local tracking branch from a remote-tracking ref (for example
 * `origin/feat/x`), or switches to the existing local branch of the same name.
 */
export function checkoutRemoteBranch(
  workdir: string,
  { remoteRef, abandonCommit }: Pick<CheckoutRemoteBranchBody, 'remoteRef' | 'abandonCommit'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Checking out remote branch', publishes: 'checkoutRemote' },
    async (repo) => {
      const slash = remoteRef.indexOf('/');
      if (slash <= 0 || slash === remoteRef.length - 1 || remoteRef.includes('\0')) {
        throw new GitWriteError('Remote branch ref is invalid.', 422, ERROR_CODES.VALIDATION);
      }
      const localName = remoteRef.slice(slash + 1);

      // `--quiet` turns a missing ref into exit 1 with no output; every other
      // failure (a malformed ref, an unreadable object store, an aborted command)
      // still raises and must not be reported as a missing branch.
      const verified = await repo.git(
        ['rev-parse', '--verify', '--quiet', `refs/remotes/${remoteRef}`],
        { acceptedExitCodes: [1] }
      );
      if (verified.exitCode !== 0) {
        throw new GitWriteError(
          `Remote branch was not found: ${remoteRef}`,
          404,
          ERROR_CODES.NOT_FOUND
        );
      }

      await refuseUnsafeSwitch(repo.git, await repo.operation(), abandonCommit);
      try {
        if (await hasLocalBranch(repo.git, localName)) {
          await repo.git(['switch', '--', localName]);
        } else {
          await repo.git(['switch', '--track', '-c', localName, `refs/remotes/${remoteRef}`]);
        }
      } catch (error) {
        mapBranchSwitchFailure(error);
      }
      return await repo.state();
    }
  );
}

/** Whether `refs/heads/<name>` exists; `git` runs in the repository. */
export async function hasLocalBranch(git: GitInRepository, name: string): Promise<boolean> {
  const result = await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], {
    acceptedExitCodes: [1],
  });
  return result.exitCode === 0;
}

/** Creates a branch and switches to it, or with `at` only creates it on that commit. */
export function createBranch(
  workdir: string,
  { name, at }: Pick<CreateBranchBody, 'name' | 'at'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Creating branch', publishes: 'createBranch' },
    async (repo) => {
      await repo.git(['check-ref-format', '--branch', name]);
      // With `at` HEAD stays where it is, which Git allows at any time.
      if (!at) refuseSwitchDuringOperation((await repo.operation()).operation);
      await repo.git(at ? ['branch', '--', name, at] : ['switch', '-c', name]);
      return await repo.state();
    }
  );
}

export function deleteBranch(
  workdir: string,
  input: Pick<DeleteBranchBody, 'name' | 'force'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitBranchesResponse> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Deleting branch', publishes: 'deleteBranch' },
    async (repo) => {
      const status = await repo.status();
      if (status.branch.name === input.name) {
        throw new GitWriteError(
          'Switch to another branch before deleting this one.',
          409,
          ERROR_CODES.CONFLICT
        );
      }
      // Read before Git looks at the branch, so the tip a refusal reports is
      // never newer than the one Git refused to delete.
      const tip = await readRefHash(repo, `refs/heads/${input.name}`);
      try {
        // Also on a forced delete: it refuses a branch that another worktree has
        // checked out, or is rebasing or bisecting, which `update-ref` would not.
        await repo.git(['branch', '-d', '--', input.name]);
      } catch (error) {
        if (!isNotMergedRefusal(error)) throw error;
        if (input.force === undefined) {
          throw new GitWriteError(
            'The branch has commits that are not merged anywhere else.',
            409,
            ERROR_CODES.BRANCH_NOT_MERGED,
            tip === undefined ? undefined : { tip }
          );
        }
        await deleteBranchAt(repo, input.name, input.force);
      }
      return await repo.branches();
    }
  );
}

/** The object a full ref name points at; undefined when there is no such ref. */
async function readRefHash(repo: LockedRepo, ref: string): Promise<string | undefined> {
  const result = await repo.git(['rev-parse', '--verify', '--quiet', ref], {
    acceptedExitCodes: [1],
  });
  return result.exitCode === 0 ? result.stdout.trim() : undefined;
}

/**
 * Deletes a branch and its reflog only while it points at `expectedTip`. Git
 * compares and deletes under the ref's lock, so a commit made from a terminal
 * meanwhile is kept, where `git branch -D` would delete whatever is there.
 */
async function deleteBranchAt(repo: LockedRepo, name: string, expectedTip: string): Promise<void> {
  try {
    await repo.git(['update-ref', '--no-deref', '-d', `refs/heads/${name}`, expectedTip]);
  } catch (error) {
    const tip = await readRefHash(repo, `refs/heads/${name}`);
    if (tip === expectedTip) throw error;
    throw new GitWriteError(
      `Branch ${name} is at ${tip ?? 'no commit'}, expected ${expectedTip}.`,
      409,
      ERROR_CODES.BRANCH_CHANGED
    );
  }
  try {
    // The rest of `git branch -D`: the upstream settings. Git fails here when the
    // branch has none, and the branch is gone either way.
    await repo.git(['config', '--local', '--remove-section', `branch.${name}`]);
  } catch (error) {
    if (!(error instanceof GitCliError)) throw error;
  }
}

export function renameBranch(
  workdir: string,
  input: Pick<RenameBranchBody, 'name' | 'newName'>,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  // Renaming the checked-out branch changes `status.branch.name`, so the caller
  // gets the whole repository state back rather than just the branch list.
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Renaming branch', publishes: 'renameBranch' },
    async (repo) => {
      await repo.git(['check-ref-format', '--branch', input.newName]);
      await repo.git(['branch', '-m', '--', input.name, input.newName]);
      return await repo.state();
    }
  );
}

export function fetchRemote(
  workdir: string,
  prune: boolean,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Fetching remote', publishes: 'fetch', mapFailure: mapRemoteFailure },
    async (repo) => {
      await repo.git(['fetch', ...(prune ? ['--prune'] : [])], { timeoutMs: REMOTE_TIMEOUT_MS });
      return await repo.state();
    }
  );
}

export function pullFastForward(
  workdir: string,
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitRepoState> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Pulling changes', publishes: 'pull', mapFailure: mapRemoteFailure },
    async (repo) => {
      const staged = await repo.git(['diff', '--cached', '--quiet'], { acceptedExitCodes: [1] });
      await repo.git(
        [
          'pull',
          '--ff-only',
          // With `pull.rebase` Git refuses as soon as anything has changed, although
          // a fast-forward has nothing to rebase.
          '--no-rebase',
          // `merge.autostash` brings staged changes back unstaged, so a commit after
          // this would leave them out.
          ...(staged.exitCode === 1 ? ['--no-autostash'] : []),
        ],
        { timeoutMs: REMOTE_TIMEOUT_MS }
      );
      return await repo.state();
    }
  );
}

/**
 * Pushes the checked-out branch where a plain `git push` would put it, with everything else the
 * settings make that push send. `branchOnly` leaves the rest out.
 *
 * @example
 * await pushBranch(workdir, { branchOnly: true }, target);
 */
export function pushBranch(
  workdir: string,
  input: Pick<GitPushBody, 'force'> & { readonly branchOnly?: boolean },
  invalidationTarget: GitInvalidationTarget,
  signal?: AbortSignal
): Promise<GitPushResponse> {
  return runRepoMutation(
    workdir,
    invalidationTarget,
    signal,
    { label: 'Pushing changes', publishes: 'push', mapFailure: mapRemoteFailure },
    async (repo) => {
      const status = await repo.status();
      if (!status.branch.name) {
        throw new GitWriteError(
          'Create or switch to a branch before pushing.',
          409,
          ERROR_CODES.CONFLICT
        );
      }
      const { name } = status.branch;
      const plan = await planPush(repo.git, name, () => {
        // A lease names a remote branch, and a branch without a remote has none yet.
        if (input.force) {
          throw new GitWriteError(
            'Publish the branch before forcing a push.',
            422,
            ERROR_CODES.VALIDATION
          );
        }
        return defaultPushRemote(repo);
      });
      const args = input.branchOnly ? plan.branchOnlyArgs : plan.args;
      if (!args || (input.force && !plan.ref)) {
        throw new GitWriteError(
          'Git has no push destination for this branch. Check its upstream and push.default.',
          422,
          ERROR_CODES.VALIDATION
        );
      }
      // Read before the push, so a fetch that lands while it runs cannot make the
      // refusal report a commit the user has not seen.
      const seenTip = plan.trackingRef && (await readRefHash(repo, plan.trackingRef));
      const lease = input.force ? [`--force-with-lease=${plan.ref}:${input.force}`] : [];
      try {
        await repo.git(['push', ...lease, ...args], { timeoutMs: REMOTE_TIMEOUT_MS });
      } catch (error) {
        if (plan.configured && isDivergedRefusal(error)) {
          const tip = seenTip ?? (await readKnownRemoteTip(repo, plan));
          if (tip) throw historyDiverged({ tip });
        }
        throw error;
      }
      if (!status.branch.upstream) await ensureTrackingRef(repo, plan, name);

      void recordActivity({
        userId: invalidationTarget.userId,
        kind: 'branch_pushed',
        chatId: invalidationTarget.chatId,
        workdir,
        environmentId: invalidationTarget.environmentId,
        payload: { branch: name, remote: plan.pushedTo ?? plan.remote },
      });
      return { ...(await repo.state()), ...(plan.pushedTo && { pushedTo: plan.pushedTo }) };
    }
  );
}

/**
 * The commit a remote without a tracking ref has, only when this clone has that commit too: a
 * forced push may replace what somebody here has seen, never what a peer has just pushed.
 */
async function readKnownRemoteTip(
  repo: LockedRepo,
  { remote, ref }: PushPlan
): Promise<string | undefined> {
  if (!ref) return undefined;
  try {
    const listed = await repo.git(['ls-remote', remote, ref], { timeoutMs: REMOTE_TIMEOUT_MS });
    const line = listed.stdout.split('\n').find((entry) => entry.endsWith(`\t${ref}`));
    const tip = line?.split('\t')[0];
    if (!tip) return undefined;
    await repo.git(['cat-file', '-e', `${tip}^{commit}`]);
    return tip;
  } catch (error) {
    // The refused push is what the caller has to hear about.
    if (error instanceof GitCliError) return undefined;
    throw error;
  }
}

/**
 * Records the pushed branch as `refs/remotes/<remote>/<name>` where Git did not.
 *
 * A `--depth` or `--single-branch` clone fetches one branch only, and a push
 * updates no tracking ref for another. `gh pr create` compares that ref with
 * HEAD, so without it a branch pushed a moment ago reads as never pushed. The
 * clone's fetch settings stay as they are: a refspec added for this branch would
 * make every later `git fetch` fail once the branch is deleted on the remote.
 */
async function ensureTrackingRef(
  repo: LockedRepo,
  { remote, ref, trackingRef }: PushPlan,
  name: string
): Promise<void> {
  // A URL has no tracking refs.
  if (!ref || !trackingRef) return;
  try {
    // Empty when no fetch refspec covers the branch.
    const upstream = await repo.git(['for-each-ref', '--format=%(upstream)', `refs/heads/${name}`]);
    if (upstream.stdout.trim()) return;
    await repo.git(['fetch', '--no-tags', remote, `+${ref}:${trackingRef}`], {
      timeoutMs: REMOTE_TIMEOUT_MS,
    });
  } catch {
    // The push itself landed, and that is what the caller asked for.
  }
}

/**
 * The local branch out of `git log`'s `%D` decoration, or `null` when HEAD is
 * detached or points at no ref — `HEAD -> feat/x, origin/feat/x` against a bare
 * `HEAD, tag: v1`.
 */
function headBranchName(decoration: string): string | null {
  const match = /HEAD -> ([^,]+)/.exec(decoration);
  return match?.[1]?.trim() || null;
}

async function defaultPushRemote(repo: LockedRepo): Promise<string> {
  const result = await repo.git(['remote']);
  const remotes = result.stdout.split(/\r?\n/).filter(Boolean);
  if (remotes.includes('origin')) return 'origin';
  if (remotes.length === 1 && remotes[0]) return remotes[0];
  throw new GitWriteError(
    remotes.length === 0
      ? 'Add a Git remote before pushing.'
      : 'Set an upstream branch before pushing from a repository with multiple remotes.',
    409,
    ERROR_CODES.CONFLICT
  );
}

function mapBranchSwitchFailure(error: unknown): never {
  if (error instanceof GitCliError) {
    const output = combinedCommandOutput(error);
    const paths = parseCheckoutBlockedPaths(output);
    if (paths.length > 0 || /would be overwritten by (?:checkout|switch)/i.test(output)) {
      throw new GitWriteError(
        'Local changes would be overwritten by switching branches.',
        409,
        ERROR_CODES.CHECKOUT_BLOCKED,
        { paths: paths.join('\n') }
      );
    }
  }
  return mapWriteFailure(error, 'Switching branches');
}

function isNotMergedRefusal(error: unknown): boolean {
  return error instanceof GitCliError && /not fully merged/i.test(combinedCommandOutput(error));
}

function isDivergedRefusal(error: unknown): boolean {
  return (
    error instanceof GitCliError &&
    /non-fast-forward|fetch first|updates were rejected/i.test(combinedCommandOutput(error))
  );
}

function historyDiverged(detail?: GitWriteError['detail']): GitWriteError {
  return new GitWriteError(
    'The remote history has diverged. Fetch and resolve it before pushing again.',
    409,
    ERROR_CODES.HISTORY_DIVERGED,
    detail
  );
}

function mapRemoteFailure(error: unknown, operation: string): never {
  if (error instanceof GitWriteError) throw error;
  if (error instanceof GitCliError) {
    const output = combinedCommandOutput(error);
    if (
      /authentication failed|could not read (?:username|password)|permission denied \(publickey\)|terminal prompts disabled/i.test(
        output
      )
    ) {
      throw new GitWriteError(
        'Git authentication is required. Check your credential helper or SSH agent.',
        422,
        ERROR_CODES.AUTH_REQUIRED
      );
    }
    const unfinished = /have not concluded your (merge|cherry-pick)/i.exec(output)?.[1];
    if (unfinished) {
      throw new GitWriteError(
        `Git cannot pull during an unfinished ${unfinished}. Commit it or abort it first.`,
        409,
        ERROR_CODES.GIT_OPERATION_UNFINISHED,
        { operation: unfinished }
      );
    }
    if (/not possible to fast-forward|cannot fast-forward/i.test(output)) {
      throw new GitWriteError(
        'The branch cannot be fast-forwarded. Resolve the divergence in a terminal.',
        409,
        ERROR_CODES.NON_FAST_FORWARD
      );
    }
    if (/stale info/i.test(output)) {
      throw new GitWriteError(
        'The remote branch is not at the commit this push may replace.',
        409,
        ERROR_CODES.REMOTE_CHANGED
      );
    }
    if (isDivergedRefusal(error)) throw historyDiverged();
  }
  return mapWriteFailure(error, operation);
}
