import { describe, expect, it } from 'bun:test';

import type { GitBranchInfo } from '@mangostudio/shared/git';

import { needsPush } from '../../../../src/features/workspace/needs-push';

const TRACKED = { name: 'feat', upstream: 'origin/feat', ahead: 0, behind: 0 };

describe('needsPush', () => {
  it.each<[string, GitBranchInfo, boolean]>([
    ['a detached HEAD', { name: null, ahead: 0, behind: 0 }, false],
    ['a branch without an upstream', { name: 'feat', ahead: 0, behind: 0 }, true],
    ['a branch level with its upstream', TRACKED, false],
    ['a branch ahead of its upstream', { ...TRACKED, ahead: 1 }, true],
    ['a branch whose upstream is gone', { ...TRACKED, upstreamGone: true }, true],
    [
      'a push target that has every commit',
      { ...TRACKED, ahead: 3, pushTarget: { remote: 'fork', unpushed: 0 } },
      false,
    ],
    [
      'a push target without a record of the branch',
      { ...TRACKED, pushTarget: { remote: 'fork', unpushed: null } },
      true,
    ],
  ])('%s', (_case, branch, expected) => {
    expect(needsPush(branch)).toBe(expected);
  });
});
