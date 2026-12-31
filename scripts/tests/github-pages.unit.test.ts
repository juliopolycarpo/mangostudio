import { describe, expect, test } from 'bun:test';

import { parseGitHubPages } from '../lib/github-pages';
import { IncompleteListing, UnstableListing } from '../lib/github-retry';

const PATH = 'repos/owner/repo/test';

function thrownBy(pages: unknown, key?: string): unknown {
  try {
    return parseGitHubPages(JSON.stringify(pages), PATH, key);
  } catch (error) {
    return error;
  }
}

describe('parseGitHubPages', () => {
  test('joins array pages and counted collections', () => {
    expect(thrownBy([[{ id: 1 }], [{ id: 2 }]])).toEqual([{ id: 1 }, { id: 2 }]);
    expect(thrownBy([{ total_count: 1, jobs: [{ id: 1 }] }], 'jobs')).toEqual([{ id: 1 }]);
  });

  // The class decides whether a caller reads the listing again.
  test('marks a listing that moved as one to read again, and a wrong shape as final', () => {
    const page = (total: number, id: number) => ({ total_count: total, jobs: [{ id }] });
    expect(thrownBy([page(2, 1)], 'jobs')).toBeInstanceOf(IncompleteListing);
    expect(thrownBy([page(2, 1), page(3, 2)], 'jobs')).toBeInstanceOf(UnstableListing);
    expect(thrownBy([page(2, 1), page(2, 1)], 'jobs')).toBeInstanceOf(UnstableListing);

    const wrongShape = thrownBy([{ total_count: 0 }], 'jobs');
    expect(wrongShape).toBeInstanceOf(Error);
    expect(wrongShape).not.toBeInstanceOf(IncompleteListing);
    expect(wrongShape).not.toBeInstanceOf(UnstableListing);
  });
});
