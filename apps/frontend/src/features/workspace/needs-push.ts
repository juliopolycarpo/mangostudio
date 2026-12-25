import type { GitBranchInfo } from '@mangostudio/shared/git';

/**
 * True when a push of the checked-out branch would send something, or when this clone cannot
 * tell: the branch was never published, its upstream is gone, or it is pushed to a URL.
 *
 * @example
 * needsPush({ name: 'feat/x', ahead: 0, behind: 0 }); // true: it has no upstream yet
 */
export function needsPush(branch: GitBranchInfo): boolean {
  if (branch.name === null) return false;
  if (branch.pushTarget) return branch.pushTarget.unpushed !== 0;
  return !branch.upstream || branch.upstreamGone === true || branch.ahead > 0;
}
