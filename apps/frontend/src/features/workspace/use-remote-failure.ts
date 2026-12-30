import type { GitBranchInfo } from '@mangostudio/shared/git';
import { useCallback, useEffect, useState } from 'react';

interface ReportedFailure {
  readonly error: unknown;
  readonly reportedAt: number;
  /** Where the first status read after the failure found the branch; null until then. */
  readonly position: string | null;
}

/** The branch's head and how it stands to what it tracks and pushes to. */
function branchPosition(branch: GitBranchInfo): string {
  const { name, detachedAt, upstream, upstreamGone, ahead, behind, pushTarget } = branch;
  return JSON.stringify([
    name,
    detachedAt,
    upstream,
    upstreamGone,
    ahead,
    behind,
    pushTarget?.unpushed,
  ]);
}

/**
 * The last fetch, pull or push failure, for as long as it describes the branch.
 *
 * It goes on Refresh, on a switch of branch, and once the branch moves. A refused
 * pull has fetched first, so the position it is compared with is the one read after
 * the failure, never the one the user clicked on.
 *
 * @param readAt when the status holding `branch` was read, in epoch milliseconds.
 * @param refreshes counts the presses of Refresh.
 * @example
 * const [failure, setFailure] = useRemoteFailure(status.branch, dataUpdatedAt, refreshes);
 */
export function useRemoteFailure(
  branch: GitBranchInfo,
  readAt: number,
  refreshes: number
): [unknown, (error: unknown) => void] {
  const [reported, setReported] = useState<ReportedFailure | null>(null);

  // A rejected remote operation describes the branch it was rejected on. Its
  // guidance, and the leased force push it can offer, must not survive a
  // checkout onto a different branch.
  useEffect(() => setReported(null), [branch.name, refreshes]);

  if (reported && readAt >= reported.reportedAt) {
    const position = branchPosition(branch);
    if (reported.position === null) setReported({ ...reported, position });
    else if (reported.position !== position) setReported(null);
  }

  const report = useCallback(
    (error: unknown) =>
      setReported(error ? { error, reportedAt: Date.now(), position: null } : null),
    []
  );

  return [reported?.error ?? null, report];
}
