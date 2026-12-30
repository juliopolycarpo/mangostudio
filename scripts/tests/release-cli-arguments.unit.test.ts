import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { filterBinaryTargets, releaseArchiveFileName } from '../lib/release-targets';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

function runReleaseScript(script: string, args: readonly string[]) {
  const result = Bun.spawnSync(
    [process.execPath, join(ROOT_DIR, 'scripts', 'release', script), ...args],
    { cwd: makeDir('mango-release-cli-'), stdout: 'pipe', stderr: 'pipe' }
  );
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

// An unset variable or a glob that matches two files must not read as a passed check.
describe('verify-checksum.ts arguments', () => {
  test.each([
    ['no arguments', []],
    ['a missing asset', ['SHA256SUMS']],
    ['an empty asset', ['SHA256SUMS', '']],
    ['an empty manifest', ['', 'asset.zip']],
    ['two assets', ['SHA256SUMS', 'a.zip', 'b.zip']],
  ])('%s fails and prints the usage', (_name, args) => {
    const { exitCode, output } = runReleaseScript('verify-checksum.ts', args);

    expect(output).toContain('Usage: bun ./scripts/release/verify-checksum.ts');
    expect(exitCode).toBe(1);
  });

  test('--help exits 0', () => {
    expect(runReleaseScript('verify-checksum.ts', ['--help']).exitCode).toBe(0);
  });

  test('verifies a matching asset and refuses a changed one', () => {
    const directory = makeDir('mango-verify-checksum-');
    const asset = join(directory, 'asset.zip');
    const sums = join(directory, 'SHA256SUMS');
    writeFileSync(asset, 'released');
    writeFileSync(
      sums,
      `${new Bun.CryptoHasher('sha256').update('released').digest('hex')}  asset.zip\n`
    );
    expect(runReleaseScript('verify-checksum.ts', [sums, asset]).exitCode).toBe(0);

    writeFileSync(asset, 'changed');
    const refused = runReleaseScript('verify-checksum.ts', [sums, asset]);
    expect(refused.output).toContain('Checksum mismatch for asset.zip');
    expect(refused.exitCode).toBe(1);
  });
});

describe.each(['update-homebrew.ts', 'update-scoop.ts'])('%s arguments', (script) => {
  test('a missing --sums fails and names the flag', () => {
    const { exitCode, output } = runReleaseScript(script, ['--version', '1.2.3']);

    expect(output).toContain('--sums <SHA256SUMS|assets-dir> is required');
    expect(exitCode).toBe(1);
  });

  test('--help exits 0', () => {
    expect(runReleaseScript(script, ['--help']).exitCode).toBe(0);
  });

  test('renders the file from the release assets directory', () => {
    const directory = makeDir('mango-release-manifest-');
    const out = join(directory, 'nested', 'rendered');
    const digest = 'a'.repeat(64);
    const sums = filterBinaryTargets()
      .map((target) => `${digest}  ${releaseArchiveFileName('1.2.3', target)}\n`)
      .join('');
    writeFileSync(join(directory, 'SHA256SUMS'), sums);

    const { exitCode, output } = runReleaseScript(script, [
      '--version',
      '1.2.3',
      '--sums',
      directory,
      '--out',
      out,
    ]);

    expect(output).toContain(`for v1.2.3 written to ${out}`);
    expect(exitCode).toBe(0);
    const rendered = readFileSync(out, 'utf8');
    expect(rendered).toContain(digest);
    expect(rendered).toContain('1.2.3');
  });
});
