import type { GitConflictKind } from '@mangostudio/shared/git';

/** Index stages present for a path (1 base, 2 ours, 3 theirs), as `git status` names them. */
const KIND_BY_STAGES: Readonly<Record<string, GitConflictKind>> = {
  '123': 'both-modified',
  '23': 'both-added',
  '13': 'deleted-by-us',
  '12': 'deleted-by-them',
  '2': 'added-by-us',
  '3': 'added-by-them',
  '1': 'both-deleted',
};

/**
 * Reads the conflict of one path from `git ls-files -u -z`, whose records are
 * `<mode> <object> <stage>\t<path>`. Null when the path is not unmerged.
 *
 * @example
 * parseConflictKind('100644 abc 1\ta.txt\x00100644 def 2\ta.txt\x00'); // 'deleted-by-them'
 */
export function parseConflictKind(output: string): GitConflictKind | null {
  const stages = new Set<string>();
  for (const record of output.split('\0')) {
    const match = /^\d+ [0-9a-f]+ ([123])\t/.exec(record);
    if (match?.[1]) stages.add(match[1]);
  }
  return KIND_BY_STAGES[[...stages].sort().join('')] ?? null;
}

/** Whether a conflict has a `HEAD` version of the file to compare the disk with. */
export function hasOurVersion(kind: GitConflictKind): boolean {
  return kind !== 'deleted-by-us' && kind !== 'added-by-them' && kind !== 'both-deleted';
}
