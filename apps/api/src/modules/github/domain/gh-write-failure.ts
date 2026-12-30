import type { GithubWriteFailureReason } from '@mangostudio/shared/github';

/**
 * What `gh` 2.108, the Git under it and GitHub print for the causes a person can
 * act on. The runtime runs `gh` with `LC_ALL=C`, so Git's part is English too.
 *
 * Order matters: for a head branch GitHub does not have, it lists several
 * complaints, "No commits between" among them.
 */
const FAILURE_PATTERNS: readonly (readonly [GithubWriteFailureReason, RegExp])[] = [
  ['pull-request-exists', /pull request (?:for .+ )?already exists/i],
  [
    'branch-not-pushed',
    /must first push the current branch|head sha can't be blank|head ref must/i,
  ],
  ['no-commits', /no commits between/i],
  ['not-allowed', /resource not accessible by|does not have the correct permissions/i],
  [
    'local-changes',
    /would be overwritten by (?:checkout|merge)|need to resolve your current index first/i,
  ],
  ['branch-in-other-worktree', /already (?:used by worktree|checked out) at/i],
  ['branch-diverged', /not possible to fast-forward/i],
];

/**
 * Names the cause of a failed `gh` write, or `undefined` for one nobody planned
 * for. The output itself goes no further than this: it can carry repository,
 * branch, account and file names.
 *
 * @example
 * classifyGhWriteFailure('GraphQL: No commits between main and feat (createPullRequest)');
 */
export function classifyGhWriteFailure(output: string): GithubWriteFailureReason | undefined {
  return FAILURE_PATTERNS.find(([, pattern]) => pattern.test(output))?.[0];
}
