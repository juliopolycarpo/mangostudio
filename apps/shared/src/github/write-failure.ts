/** The GitHub writes a chat can make: open, mark ready or check out a pull request. */
export type GithubWriteOperation = 'create' | 'ready' | 'checkout';

/**
 * Why a write failed, for the causes a person can act on. Travels as
 * `details.reason` of a `GITHUB_WRITE_FAILED` response.
 *
 * `applied-unreadable` is the exception: the change was made, and only reading
 * the pull request back failed.
 */
export type GithubWriteFailureReason =
  | 'pull-request-exists'
  | 'no-commits'
  | 'head-is-base'
  | 'base-unknown'
  | 'branch-not-pushed'
  | 'description-too-long'
  | 'not-allowed'
  | 'local-changes'
  | 'branch-in-other-worktree'
  | 'branch-diverged'
  | 'applied-unreadable';
