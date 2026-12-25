import { describe, expect, it } from 'bun:test';

import { parseGitStatus } from '../../../../src/modules/git/domain/status-parser';

const HASH = '0123456789012345678901234567890123456789';

function fixture(...records: string[]): string {
  return `${records.join('\0')}\0`;
}

function branch(...records: string[]): string[] {
  return [`# branch.oid ${HASH}`, '# branch.head main', ...records];
}

function ordinary(xy: string, path: string): string {
  return `1 ${xy} N... 100644 100644 100644 ${HASH} ${HASH} ${path}`;
}

function renamed(xy: string, path: string): string {
  return `2 ${xy} N... 100644 100644 100644 ${HASH} ${HASH} R100 ${path}`;
}

describe('parseGitStatus', () => {
  it('parses a clean branch', () => {
    expect(parseGitStatus(fixture(...branch()))).toEqual({
      branch: { name: 'main', ahead: 0, behind: 0 },
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: true,
    });
  });

  it('keeps staged and unstaged changes for the same file', () => {
    const status = parseGitStatus(fixture(...branch(ordinary('MM', 'src/index.ts'))));

    expect(status.staged).toEqual([{ path: 'src/index.ts', status: 'modified' }]);
    expect(status.unstaged).toEqual([{ path: 'src/index.ts', status: 'modified' }]);
    expect(status.clean).toBe(false);
  });

  it.each([
    ['S.M.', 'own-changes'],
    ['S..U', 'own-changes'],
    ['S.MU', 'own-changes'],
    ['SC..', 'new-commits'],
    ['SCMU', 'new-commits'],
    // Deleted or replaced as a whole: like any other path.
    ['S...', undefined],
    ['N...', undefined],
  ] as const)('reads the submodule field %s as %p', (field, submodule) => {
    const record = `1 MM ${field} 160000 160000 160000 ${HASH} ${HASH} vendor/lib`;
    const status = parseGitStatus(fixture(...branch(record)));

    expect(status.unstaged).toEqual([
      { path: 'vendor/lib', status: 'modified', ...(submodule && { submodule }) },
    ]);
    // The staged side is a commit the index names, whatever is inside the submodule now.
    expect(status.staged).toEqual([{ path: 'vendor/lib', status: 'modified' }]);
  });

  it('pairs NUL-delimited rename paths', () => {
    const status = parseGitStatus(
      fixture(...branch(renamed('R.', 'src/new name.ts'), 'src/old name.ts'))
    );

    expect(status.staged).toEqual([
      { path: 'src/new name.ts', oldPath: 'src/old name.ts', status: 'renamed' },
    ]);
  });

  it('parses copied paths from their NUL-delimited pair', () => {
    const status = parseGitStatus(fixture(...branch(renamed('C.', 'copy.ts'), 'source.ts')));

    expect(status.staged).toEqual([{ path: 'copy.ts', oldPath: 'source.ts', status: 'copied' }]);
  });

  it('keeps tabs inside renamed paths instead of splitting on them', () => {
    const status = parseGitStatus(
      fixture(...branch(renamed('R.', 're\tnamed.ts'), 'we\tird.ts'), '? plain.txt')
    );

    expect(status.staged).toEqual([
      { path: 're\tnamed.ts', oldPath: 'we\tird.ts', status: 'renamed' },
    ]);
    expect(status.untracked).toEqual([{ path: 'plain.txt', status: 'untracked' }]);
  });

  it('attributes the original path to the index side of a rename-and-edit', () => {
    const status = parseGitStatus(fixture(...branch(renamed('RM', 'new.ts'), 'old.ts')));

    expect(status.staged).toEqual([{ path: 'new.ts', oldPath: 'old.ts', status: 'renamed' }]);
    expect(status.unstaged).toEqual([{ path: 'new.ts', status: 'modified' }]);
  });

  it('groups unmerged entries as conflicts', () => {
    const unmerged = `u UU N... 100644 100644 100644 100644 ${HASH} ${HASH} ${HASH} conflict.ts`;
    const status = parseGitStatus(fixture(...branch(unmerged)));

    expect(status.conflicted).toEqual([{ path: 'conflict.ts', status: 'conflicted' }]);
    expect(status.staged).toEqual([]);
    expect(status.unstaged).toEqual([]);
  });

  it('describes a detached HEAD by its object id', () => {
    const status = parseGitStatus(fixture(`# branch.oid ${HASH}`, '# branch.head (detached)'));

    expect(status.branch).toEqual({ name: null, detachedAt: HASH, ahead: 0, behind: 0 });
  });

  it('parses upstream ahead and behind counts', () => {
    const status = parseGitStatus(
      fixture(...branch('# branch.upstream origin/main', '# branch.ab +3 -2'))
    );

    expect(status.branch).toEqual({
      name: 'main',
      upstream: 'origin/main',
      ahead: 3,
      behind: 2,
    });
  });

  it('reports an upstream Git could not compare with as gone', () => {
    const status = parseGitStatus(fixture(...branch('# branch.upstream origin/main')));

    expect(status.branch).toMatchObject({ upstream: 'origin/main', upstreamGone: true });
  });

  it.each([
    // `status.aheadBehind=false`
    [
      'Git was told not to count',
      [...branch('# branch.upstream origin/main', '# branch.ab +? -?')],
    ],
    [
      'the repository has no commits',
      ['# branch.oid (initial)', '# branch.head main', '# branch.upstream origin/main'],
    ],
  ])('does not call the upstream gone when %s', (_case, records) => {
    expect(parseGitStatus(fixture(...records)).branch).not.toHaveProperty('upstreamGone');
  });

  it('marks an untracked-only tree as dirty', () => {
    const status = parseGitStatus(fixture(...branch('? notes with spaces.txt')));

    expect(status.untracked).toEqual([{ path: 'notes with spaces.txt', status: 'untracked' }]);
    expect(status.clean).toBe(false);
  });

  it('maps type changes in both index and worktree positions', () => {
    const status = parseGitStatus(fixture(...branch(ordinary('TT', 'linked-file'))));

    expect(status.staged[0]?.status).toBe('type-changed');
    expect(status.unstaged[0]?.status).toBe('type-changed');
  });
});
