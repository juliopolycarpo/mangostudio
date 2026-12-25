import { describe, expect, it } from 'bun:test';

import type { GithubWriteFailureReason } from '@mangostudio/shared/github';

import { classifyGhWriteFailure } from '../../../../src/modules/github/domain/gh-write-failure';

/** Printed by gh 2.108.0 and git with `LC_ALL=C`, against a local fake of GitHub's API. */
const RECORDED: ReadonlyArray<readonly [GithubWriteFailureReason, string]> = [
  [
    'pull-request-exists',
    'pull request create failed: GraphQL: A pull request already exists for me:feat. (createPullRequest)',
  ],
  [
    'pull-request-exists',
    'a pull request for branch "me:feat" into branch "main" already exists:\nhttps://github.example/org/repo/pull/3',
  ],
  [
    'no-commits',
    'pull request create failed: GraphQL: No commits between main and feat (createPullRequest)',
  ],
  [
    'branch-not-pushed',
    'aborted: you must first push the current branch to a remote, or use the --head flag',
  ],
  // GitHub's own answer for a head branch it does not have.
  [
    'branch-not-pushed',
    "pull request create failed: GraphQL: Head sha can't be blank, Base sha can't be blank, No commits between main and feat, Head ref must be a branch (createPullRequest)",
  ],
  [
    'not-allowed',
    'pull request create failed: GraphQL: Resource not accessible by personal access token (createPullRequest)',
  ],
  [
    'not-allowed',
    'API call failed: GraphQL: me does not have the correct permissions to execute `MarkPullRequestReadyForReview` (markPullRequestReadyForReview)',
  ],
  [
    'local-changes',
    'error: Your local changes to the following files would be overwritten by checkout:\n\tf\nPlease commit your changes or stash them before you switch branches.\nAborting\nfailed to run git: exit status 1',
  ],
  [
    'local-changes',
    'error: The following untracked working tree files would be overwritten by checkout:\n\tnewfile\nPlease move or remove them before you switch branches.\nAborting',
  ],
  ['local-changes', 'error: you need to resolve your current index first\nf: needs merge'],
  ['branch-in-other-worktree', "fatal: 'prb' is already used by worktree at '/srv/wt'"],
  [
    'branch-diverged',
    "Switched to branch 'prb'\nfatal: Not possible to fast-forward, aborting.\nfailed to run git: exit status 128",
  ],
];

describe('gh write failure classification', () => {
  it.each(RECORDED)('reads %s from gh output: %s', (reason, output) => {
    expect(classifyGhWriteFailure(output)).toBe(reason);
  });

  it('names no reason for output nobody planned for', () => {
    expect(classifyGhWriteFailure('HTTP 502: Bad Gateway (https://api.github.com/graphql)')).toBe(
      undefined
    );
    expect(classifyGhWriteFailure('')).toBeUndefined();
  });
});
