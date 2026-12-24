import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';

/** Test files that may create a temporary directory themselves, each with the reason. */
const ALLOWED_FILES: Readonly<Record<string, string>> = {
  'scripts/tests/scratch-dirs.unit.test.ts': 'tests the helper',
  'scripts/tests/remove-tree.unit.test.ts': 'tests the removal the helper delegates to',
  'scripts/tests/install-ps1-layout.unit.test.ts': 'needs the Windows temp directory, from WSL',
  'scripts/tests/import-cycles.unit.test.ts':
    'copies one base fixture per case and keeps a batch of them past its first test',
  'scripts/tests/binary-runtime-smoke.unit.test.ts':
    'changes TMPDIR, and asserts that its own cleanup removes the alias',
  'scripts/tests/benchmark-child-scope.unit.test.ts': 'keeps the directory of a live child',
  'scripts/tests/benchmark-runtime-version.unit.test.ts': 'keeps the directory of a live child',
  'scripts/tests/runtime-handshake-benchmark.unit.test.ts':
    'also removes the directories that the benchmark keeps on failure',
  'scripts/tests/startup-benchmark.unit.test.ts':
    'also removes the directories that the benchmark keeps on failure',
  'scripts/tests/rust-cost-driver-cancellation.unit.test.ts':
    'removes a directory only after the process family in it has settled',
};

const CREATES_DIRECTORY = /\bmkdtemp(?:Sync)?\(/;

const creators = [...new Bun.Glob('scripts/**/*.test.ts').scanSync({ cwd: ROOT_DIR })]
  .map((file) => file.replaceAll('\\', '/'))
  // This file names the calls it looks for.
  .filter((file) => file !== 'scripts/tests/scratch-dirs-policy.unit.test.ts')
  .filter((file) => CREATES_DIRECTORY.test(readFileSync(join(ROOT_DIR, file), 'utf8')))
  .sort();

describe('temporary directories in script tests', () => {
  it('come from the scratch directory helper', () => {
    expect(
      creators.filter((file) => !Object.hasOwn(ALLOWED_FILES, file)),
      '(script tests): expected directories from useScratchDirs() in scripts/tests/support/scratch-dirs.ts | received: a direct mkdtemp call in these files'
    ).toEqual([]);
  });

  it('have no stale exception', () => {
    expect(
      Object.keys(ALLOWED_FILES).filter((file) => !creators.includes(file)),
      '(ALLOWED_FILES): expected every listed file to create a directory itself | received: these do not, remove their entries'
    ).toEqual([]);
  });

  it.each(["mkdtempSync(join(tmpdir(), 'x-'))", 'await mkdtemp(prefix)'])('detects %s', (call) => {
    expect(CREATES_DIRECTORY.test(call)).toBe(true);
  });
});
