import type {
  GitBranchInfo,
  GitFileChange,
  GitFileStatus,
  GitStatus,
} from '@mangostudio/shared/git';

const STATUS_BY_CODE: Readonly<Record<string, GitFileStatus>> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type-changed',
};

interface MutableBranchInfo {
  name: string | null;
  detachedAt?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  oid?: string;
  /** Git printed a `branch.ab` line, which it leaves out when the upstream is gone. */
  compared?: boolean;
}

/** Parses the exact output of `git status --porcelain=v2 --branch -z`. */
export function parseGitStatus(output: string): GitStatus {
  const staged: GitFileChange[] = [];
  const unstaged: GitFileChange[] = [];
  const untracked: GitFileChange[] = [];
  const conflicted: GitFileChange[] = [];
  const branch: MutableBranchInfo = { name: null, ahead: 0, behind: 0 };
  const records = output.split('\0');

  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;

    if (record.startsWith('# ')) {
      parseBranchHeader(record, branch);
      continue;
    }

    if (record.startsWith('1 ')) {
      const { fields, path } = splitFixedFields(record, 8);
      appendTrackedChanges(fields, path, undefined, staged, unstaged);
      continue;
    }

    if (record.startsWith('2 ')) {
      const { fields, path } = splitFixedFields(record, 9);
      // Under -z the original path is its own NUL-terminated record, so it is
      // consumed here. Paths may contain tabs, so they are never split on one.
      const oldPath = records[++index] || undefined;
      appendTrackedChanges(fields, path, oldPath, staged, unstaged);
      continue;
    }

    if (record.startsWith('u ')) {
      const { path } = splitFixedFields(record, 10);
      if (path.length > 0) conflicted.push({ path, status: 'conflicted' });
      continue;
    }

    if (record.startsWith('? ')) {
      const path = record.slice(2);
      if (path.length > 0) untracked.push({ path, status: 'untracked' });
    }
  }

  const branchInfo = finalizeBranch(branch);
  return {
    branch: branchInfo,
    staged,
    unstaged,
    untracked,
    conflicted,
    clean:
      staged.length === 0 &&
      unstaged.length === 0 &&
      untracked.length === 0 &&
      conflicted.length === 0,
  };
}

function parseBranchHeader(record: string, branch: MutableBranchInfo): void {
  const separator = record.indexOf(' ', 2);
  if (separator < 0) return;

  const key = record.slice(2, separator);
  const value = record.slice(separator + 1);
  if (key === 'branch.oid') {
    branch.oid = value;
  } else if (key === 'branch.head') {
    branch.name = value === '(detached)' ? null : value;
  } else if (key === 'branch.upstream') {
    branch.upstream = value;
  } else if (key === 'branch.ab') {
    branch.compared = true;
    const match = /^\+(\d+) -(\d+)$/.exec(value);
    if (match) {
      branch.ahead = Number(match[1]);
      branch.behind = Number(match[2]);
    }
  }
}

function finalizeBranch(branch: MutableBranchInfo): GitBranchInfo {
  const { oid, compared, ...branchInfo } = branch;
  const hasCommits = oid !== undefined && oid !== '(initial)';
  if (branchInfo.name === null && hasCommits) branchInfo.detachedAt = oid;
  // Without commits there is nothing to compare, whether the upstream exists or not.
  return branchInfo.upstream && hasCommits && !compared
    ? { ...branchInfo, upstreamGone: true }
    : branchInfo;
}

function appendTrackedChanges(
  [, xy, submodule]: readonly string[],
  path: string,
  oldPath: string | undefined,
  staged: GitFileChange[],
  unstaged: GitFileChange[]
): void {
  if (!xy || path.length === 0) return;
  const stagedStatus = STATUS_BY_CODE[xy[0]];
  const unstagedStatus = STATUS_BY_CODE[xy[1]];
  if (stagedStatus) staged.push(createChange(path, stagedStatus, oldPath));
  // A rename/copy lives in the index only; the worktree side is a plain edit of
  // the new path, so it must not inherit the original path.
  if (unstagedStatus) {
    unstaged.push({
      ...createChange(path, unstagedStatus, undefined),
      ...submoduleChange(submodule),
    });
  }
}

/** Reads `S<c><m><u>`: a new commit, modified files and untracked files in a submodule. */
function submoduleChange(field: string | undefined): Pick<GitFileChange, 'submodule'> {
  if (field?.startsWith('SC')) return { submodule: 'new-commits' };
  // `S...` is the submodule itself deleted or replaced, which is like any other path.
  return field?.startsWith('S') && field !== 'S...' ? { submodule: 'own-changes' } : {};
}

function createChange(
  path: string,
  status: GitFileStatus,
  oldPath: string | undefined
): GitFileChange {
  return oldPath === undefined ? { path, status } : { path, status, oldPath };
}

function splitFixedFields(record: string, fieldCount: number): { fields: string[]; path: string } {
  const fields: string[] = [];
  let cursor = 0;
  for (let index = 0; index < fieldCount; index++) {
    const separator = record.indexOf(' ', cursor);
    if (separator < 0) return { fields, path: '' };
    fields.push(record.slice(cursor, separator));
    cursor = separator + 1;
  }
  return { fields, path: record.slice(cursor) };
}
