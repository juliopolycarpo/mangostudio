import { describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { useScratchDirs } from '../tests/support/scratch-dirs';
import { readWorkspaceCoverageSummary } from './coverage-summary';

const makeDir = useScratchDirs();

function repositoryWithSharedCoverage(source: string, records: readonly string[]): string {
  const root = makeDir('mango-coverage-summary-');
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('apps/shared/src/sample.ts', source);
  write(
    '.mango/artifacts/coverage/shared/lcov.info',
    ['SF:src/sample.ts', ...records, 'end_of_record', ''].join('\n')
  );
  return root;
}

describe('readWorkspaceCoverageSummary', () => {
  it('reads lines and functions from LCOV, and counts branches and statements from the source', async () => {
    const root = repositoryWithSharedCoverage('const a = 1;\nif (a) {\n  void a;\n}\nvoid a;\n', [
      'FNF:2',
      'FNH:1',
      'DA:1,1',
      'DA:2,1',
      'DA:3,0',
      'DA:5,0',
      'LF:4',
      'LH:2',
    ]);

    expect(await readWorkspaceCoverageSummary('shared', root)).toEqual({
      lines: { total: 4, covered: 2, pct: 50 },
      functions: { total: 2, covered: 1, pct: 50 },
      branches: { total: 2, covered: 1, pct: 50 },
      statements: { total: 4, covered: 2, pct: 50 },
    });
  });

  it('reports a zero denominator as n/a, never as 100%', async () => {
    const root = repositoryWithSharedCoverage('export type Sample = string;\n', ['LF:0', 'LH:0']);

    const summary = await readWorkspaceCoverageSummary('shared', root);

    const nothing = { total: 0, covered: 0, pct: null };
    expect(summary).toEqual({
      lines: nothing,
      functions: nothing,
      branches: nothing,
      statements: nothing,
    });
  });
});
