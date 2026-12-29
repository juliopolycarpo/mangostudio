import type { GitOperation } from '@mangostudio/shared/git';

import { type GitCommandResult, type GitRuntimeSelection, runGit } from '../infrastructure/git-cli';

/** The files Git keeps in a worktree's git directory while an operation waits there. */
const OPERATION_FILES = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  // A rebase by the default backend; `amend` is there when it stopped with its commit made.
  'rebase-merge/head-name',
  'rebase-merge/amend',
  // A squash or fixup that stopped on a conflict has `amend` too.
  'rebase-merge/current-fixups',
  // `git rebase --apply` and `git am` share a directory and mark it apart.
  'rebase-apply/rebasing',
  'rebase-apply/applying',
  // What is left of a cherry-pick or revert of several commits.
  'sequencer/todo',
] as const;

/**
 * The merge, cherry-pick, revert, rebase or `git am` that waits in the worktree
 * whose git directory is `gitDir` (a linked worktree has its own). One Git
 * process: no Git command lists these states, so `git grep` is asked which of
 * their files exist, on the machine that has them.
 *
 * @example
 * const operation = await readGitOperation('/repo/.git', selection);
 */
export async function readGitOperation(
  gitDir: string,
  selection: GitRuntimeSelection,
  signal?: AbortSignal
): Promise<GitOperation | undefined> {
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

  // A rebase comes first: one that replays merges or picks keeps their files too.
  if (has('rebase-merge/head-name') || has('rebase-apply/rebasing')) {
    const committed = has('rebase-merge/amend') && !has('rebase-merge/current-fixups');
    return { kind: 'rebase', ...(has('REBASE_HEAD') && !committed && { replaying: true }) };
  }
  if (has('rebase-apply/applying')) return { kind: 'am', replaying: true };
  if (has('MERGE_HEAD')) return { kind: 'merge' };
  if (has('CHERRY_PICK_HEAD')) return { kind: 'cherry-pick' };
  if (has('REVERT_HEAD')) return { kind: 'revert' };
  if (!has('sequencer/todo')) return undefined;
  // The step in hand was committed by hand; the rest of the list still waits.
  const reverting = await grepGitDir(gitDir, selection, signal, [
    '-e',
    'revert ',
    '--',
    'sequencer/todo',
  ]);
  return { kind: reverting.stdout ? 'revert' : 'cherry-pick' };
}

function grepGitDir(
  gitDir: string,
  selection: GitRuntimeSelection,
  signal: AbortSignal | undefined,
  args: readonly string[]
): Promise<GitCommandResult> {
  // Named, not discovered: with `safe.bareRepository=explicit` older Git refuses to find it from here.
  const command = [`--git-dir=${gitDir}`, 'grep', '--no-index', '-z', '--fixed-strings', ...args];
  return runGit(command, {
    cwd: gitDir,
    signal,
    acceptedExitCodes: [1],
    ...selection,
  });
}
