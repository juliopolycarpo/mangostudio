import { GIT_SCOPES, type GitScope } from './schemas';

/**
 * Which Git cache slices each write can change, so a single-file stage does not
 * refetch history or every cached commit.
 *
 * One table for both ends: the API publishes these scopes after a write
 * succeeds, and the frontend drops the same slices in the tab that made it.
 *
 * @example
 * await invalidateGitScopes(queryClient, chatId, gitWriteScopes.checkoutRemote);
 */
export const gitWriteScopes = {
  init: GIT_SCOPES,
  stage: ['state', 'diffs'],
  unstage: ['state', 'diffs'],
  discard: ['state', 'diffs'],
  commit: ['state', 'history', 'commits', 'branches', 'diffs', 'github'],
  stashSave: ['state', 'stashes', 'diffs'],
  stashPop: ['state', 'stashes', 'diffs'],
  stashApply: ['state', 'stashes', 'diffs'],
  // Dropping only removes a stack entry; the worktree and its diffs are untouched.
  stashDrop: ['stashes'],
  // createBranch runs `git switch -c` at the current HEAD — log is unchanged.
  createBranch: ['state', 'branches'],
  deleteBranch: ['branches'],
  renameBranch: ['state', 'branches', 'github'],
  switchBranch: ['state', 'branches', 'history', 'diffs', 'github'],
  checkoutRemote: ['state', 'branches', 'history', 'diffs', 'github'],
  fetch: ['state', 'branches', 'github'],
  pull: ['state', 'branches', 'history', 'commits', 'diffs', 'github'],
  push: ['state', 'branches', 'github'],
  // A worktree add or remove leaves the calling chat's own tree untouched, so
  // neither lists `state`. Both ride the `branches` scope rather than a scope of
  // their own: which branch is checked out where is exactly what they change,
  // and the frontend hangs its worktree cache off the same scope.
  worktreeAdd: ['branches'],
  worktreeRemove: ['branches'],
} as const satisfies Record<string, readonly GitScope[]>;

export type GitWriteOperation = keyof typeof gitWriteScopes;
