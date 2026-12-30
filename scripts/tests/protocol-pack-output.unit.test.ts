import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

/**
 * A disposable repository root holding only what pack.ts imports, so a missing
 * guard deletes the copy and never this checkout.
 */
function disposableRepository(): string {
  const root = join(makeDir('mango-protocol-pack-'), 'repo');
  for (const directory of ['scripts/lib', 'scripts/protocol']) {
    cpSync(join(ROOT_DIR, directory), join(root, directory), { recursive: true });
  }
  mkdirSync(join(root, 'packages', 'protocol'), { recursive: true });
  writeFileSync(join(root, 'packages', 'protocol', 'build.ts'), 'console.log("fake build ran");\n');
  writeFileSync(join(root, 'package.json'), '{}\n');
  return root;
}

describe('protocol pack --out', () => {
  test.each(['.', '..', 'packages/../..'])('refuses to delete %s', (out) => {
    const root = disposableRepository();
    const result = Bun.spawnSync(
      [process.execPath, join(root, 'scripts', 'protocol', 'pack.ts'), '--out', out],
      { cwd: root, stdout: 'pipe', stderr: 'pipe' }
    );
    const output = result.stdout.toString() + result.stderr.toString();

    expect(existsSync(join(root, 'package.json')), `repository left after --out ${out}`).toBe(true);
    expect(output).toContain('Refusing to remove protocol package output');
    expect(output).not.toContain('fake build ran');
    expect(result.exitCode).toBe(1);
  });
});
