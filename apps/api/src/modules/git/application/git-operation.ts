import type { GitOperation } from '@mangostudio/shared/git';

import { type GitCommandResult, type GitRuntimeSelection, runGit } from '../infrastructure/git-cli';

/**
 * The files Git keeps in a worktree's git directory while an operation waits
 * there. The cherry-pick and revert ones are refs, which a repository with
 * reftable refs has no files for.
 */
const OPERATION_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  // The message of a commit still to be made.
  'MERGE_MSG',
  // A rebase by the default backend. The commit it stopped at is in `stopped-sha`.
  'rebase-merge/head-name',
  'rebase-merge/stopped-sha',
  // There when it stopped with that commit made, and in a squash or fixup that conflicts.
  'rebase-merge/amend',
  'rebase-merge/current-fixups',
  // `git rebase --apply` and `git am` share a directory and mark it apart.
  'rebase-apply/rebasing',
  'rebase-apply/applying',
  // What is left of a cherry-pick or revert of several commits.
  'sequencer/todo',
] as const;

/** An operation that waits for one commit, and that Git forgets when the tree is reset. */
type UncommittedOperation = Extract<GitOperation['kind'], 'merge' | 'cherry-pick' | 'revert'>;

export interface GitOperationState {
  /** The operation to continue or abort; the rebase when another one waits inside it. */
  readonly operation?: GitOperation;
  readonly uncommitted?: UncommittedOperation;
}

/**
 * The merge, cherry-pick, revert, rebase or `git am` that waits in the worktree
 * whose git directory is `gitDir` (a linked worktree has its own). Mostly one Git
 * process: no Git command lists these states, so `git grep` is asked which of
 * their files exist, on the machine that has them.
 *
 * @example
 * const { operation } = await readGitOperation('/repo/.git', selection);
 */
export async function readGitOperation(
  gitDir: string,
  selection: GitRuntimeSelection,
  signal?: AbortSignal
): Promise<GitOperationState> {
  // Every file without a line holding this text, which is every one that exists, empty ones too.
  const found = await grepGitDir(gitDir, selection, signal, [
    '--files-without-match',
    '-e',
    'mangostudio-matches-no-line',
    '--',
    ...OPERATION_FILES,
  ]);
  const files = new Set(found.stdout.split('\0').filter(Boolean));
  const has = (file: (typeof OPERATION_FILES)[number]) => files.has(file);

  const applying = has('rebase-apply/rebasing')
    ? 'rebase'
    : has('rebase-apply/applying')
      ? 'am'
      : undefined;
  if (applying) {
    return {
      operation: (await headMovedSinceStop())
        ? { kind: applying, betweenCommits: true }
        : { kind: applying, replaying: true },
    };
  }
  const committed = has('rebase-merge/amend') && !has('rebase-merge/current-fixups');
  // Without a message left, somebody committed it by hand and may go on changing things.
  if (has('rebase-merge/stopped-sha') && has('MERGE_MSG') && !committed) {
    return { operation: { kind: 'rebase', replaying: true } };
  }

  const uncommitted = await readUncommitted();
  if (has('rebase-merge/head-name')) return { operation: { kind: 'rebase' }, uncommitted };
  if (uncommitted) return { operation: { kind: uncommitted }, uncommitted };
  if (!has('sequencer/todo')) return {};
  // The step in hand was committed by hand; the rest of the list still waits.
  const reverting = await grepGitDir(gitDir, selection, signal, [
    '-e',
    'revert ',
    '--',
    'sequencer/todo',
  ]);
  return {
    operation: { kind: reverting.stdout ? 'revert' : 'cherry-pick', betweenCommits: true },
  };

  async function readUncommitted(): Promise<UncommittedOperation | undefined> {
    if (has('MERGE_HEAD')) return 'merge';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (has('REVERT_HEAD')) return 'revert';
    if (!has('MERGE_MSG')) return undefined;
    // A commit waits with none of the files: a squashed merge, or refs kept in a reftable.
    if (await hasRef('CHERRY_PICK_HEAD')) return 'cherry-pick';
    return (await hasRef('REVERT_HEAD')) ? 'revert' : undefined;
  }

  /** `git am` writes the HEAD of each stop to `abort-safety`; a commit made by hand moves HEAD. */
  async function headMovedSinceStop(): Promise<boolean> {
    const options = { cwd: gitDir, signal, ...selection };
    // Without `--verify` a HEAD that has no commit yet reads as the word itself.
    const args = [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', 'HEAD'];
    const head = await runGit(args, { ...options, acceptedExitCodes: [1] });
    if (head.exitCode !== 0) return false;
    const elsewhere = await grepGitDir(gitDir, selection, signal, [
      '--files-without-match',
      '-e',
      head.stdout.trim(),
      '--',
      'rebase-apply/abort-safety',
    ]);
    return elsewhere.stdout !== '';
  }

  async function hasRef(ref: string): Promise<boolean> {
    const args = [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', ref];
    const options = { cwd: gitDir, signal, acceptedExitCodes: [1], ...selection };
    return (await runGit(args, options)).exitCode === 0;
  }
}

function grepGitDir(
  gitDir: string,
  selection: GitRuntimeSelection,
  signal: AbortSignal | undefined,
  args: readonly string[]
): Promise<GitCommandResult> {
  // Named, not discovered: with `safe.bareRepository=explicit` older Git refuses to find it from here.
  const command = [
    `--git-dir=${gitDir}`,
    'grep',
    '--no-index',
    // `color.ui=always` colours the names, even with -z.
    '--no-color',
    '-z',
    '--fixed-strings',
    ...args,
  ];
  return runGit(command, {
    cwd: gitDir,
    signal,
    acceptedExitCodes: [1],
    ...selection,
  });
}
