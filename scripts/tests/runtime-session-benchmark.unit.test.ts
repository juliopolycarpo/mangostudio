import { describe, expect, test } from 'bun:test';
import { copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

function runBenchmark(script: string, args: readonly string[]) {
  const result = Bun.spawnSync(
    [process.execPath, join(ROOT_DIR, 'scripts/bench', script), ...args],
    { cwd: makeDir('mango-runtime-session-'), stdout: 'pipe', stderr: 'pipe' }
  );
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}

describe.each(['grep.ts', 'fs-walk.ts', 'runtime-results.ts', 'runtime-requests.ts'])(
  '%s binaries',
  (script) => {
    // Samples are kept by label, so two bare paths would be merged into one result.
    test('refuses two binaries with the same label', () => {
      const directory = makeDir('mango-runtime-binaries-');
      const binaries = ['old', 'new'].map((name) => join(directory, name));
      for (const binary of binaries) copyFileSync(import.meta.path, binary);

      const { exitCode, output } = runBenchmark(script, [...binaries, '--runs', '1']);

      expect(output).toContain('binary labels must be unique | received: binary, binary');
      expect(exitCode).toBe(1);
    });

    test('names a binary that does not exist', () => {
      // Resolved here: on Windows the benchmark may run from another drive.
      const missing = resolve('/nonexistent/runtime');
      const { exitCode, output } = runBenchmark(script, [`head=${missing}`]);

      expect(output).toContain(`No such binary: ${missing}`);
      expect(exitCode).toBe(1);
    });
  }
);

test('fs-walk.ts refuses --runs 0 before it runs anything', () => {
  const binary = join(makeDir('mango-runtime-binaries-'), 'runtime');
  copyFileSync(import.meta.path, binary);

  const { exitCode, output } = runBenchmark('fs-walk.ts', [`head=${binary}`, '--runs', '0']);

  expect(output).toContain('`--runs` must be an integer >= 1 | received: 0');
  expect(exitCode).toBe(1);
});
