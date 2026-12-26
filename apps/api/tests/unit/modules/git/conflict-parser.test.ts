import { describe, expect, it } from 'bun:test';

import {
  hasOurVersion,
  parseConflictKind,
} from '../../../../src/modules/git/domain/conflict-parser';

/** `git ls-files -u -z` output for a path that has the given index stages. */
function unmergedRecords(stages: readonly number[]): string {
  return stages.map((stage) => `100644 0123456789abcdef ${stage}\ta file.txt\0`).join('');
}

describe('parseConflictKind', () => {
  const cases = [
    [[1, 2, 3], 'both-modified', true],
    [[2, 3], 'both-added', true],
    [[1, 3], 'deleted-by-us', false],
    [[1, 2], 'deleted-by-them', true],
    [[2], 'added-by-us', true],
    [[3], 'added-by-them', false],
    [[1], 'both-deleted', false],
  ] as const;

  for (const [stages, kind, ours] of cases) {
    it(`names stages ${stages.join(', ')} ${kind}`, () => {
      expect(parseConflictKind(unmergedRecords(stages))).toBe(kind);
      expect(hasOurVersion(kind)).toBe(ours);
    });
  }

  it('answers null for a path that is not unmerged', () => {
    expect(parseConflictKind('')).toBeNull();
  });
});
