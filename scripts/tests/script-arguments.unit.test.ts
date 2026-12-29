// Scripts that change the machine or the checkout must refuse an argument they do
// not know instead of running without it.

import { describe, expect, test } from 'bun:test';

import { useScratchDirs } from './support/scratch-dirs';
import { runScriptCopy } from './support/script-copy';

const makeScratchDir = useScratchDirs();

const runScript = (script: string, argument: string) =>
  runScriptCopy(makeScratchDir('script-arguments-'), script, [argument]);

const SCRIPTS = [
  'check-versions.ts',
  'protocol/check-versions.ts',
  'protocol/check.ts',
  'protocol/fix.ts',
  'protocol/pack.ts',
  'protocol/release-prepare.ts',
  'protocol/test.ts',
  'protocol/verify-package.ts',
  'test-e2e-setup.ts',
  'update-node-release-schedule.ts',
  'verify.ts',
];

describe.each(SCRIPTS)('%s arguments', (script) => {
  test.each(['--dry-run', '--all'])('refuses %s without running anything', (argument) => {
    const { exitCode, output, calls } = runScript(script, argument);
    expect(output).toContain(`Unknown or incomplete argument(s): ${argument}`);
    expect(exitCode).not.toBe(0);
    expect(calls).toBe('');
  });

  test('--help prints the usage without running anything', () => {
    const { exitCode, output, calls } = runScript(script, '--help');
    expect(output).toContain('Usage:');
    expect(exitCode).toBe(0);
    expect(calls).toBe('');
  });
});
