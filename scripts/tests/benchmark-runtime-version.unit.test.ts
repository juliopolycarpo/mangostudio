import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { assertBenchmarkPlatform } from '../bench/benchmark-platform';
import { runtimeVersion } from '../bench/runtime-version';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

/** A runtime whose `--version` runs `script`, with its directory in `$0`. */
async function fakeRuntime(script: string): Promise<{ binary: string; dir: string }> {
  const dir = makeDir('runtime-version-test-');
  const binary = join(dir, 'fake-runtime');
  await Bun.write(binary, `#!/bin/sh\n${script}\n`);
  await chmod(binary, 0o755);
  return { binary, dir };
}

const neverCanceled = new AbortController().signal;

describe.skipIf(process.platform === 'win32')('runtimeVersion', () => {
  it('returns the version and removes the home it ran with', async () => {
    const { binary, dir } = await fakeRuntime(
      'printf %s "$MANGO_HOME" > "$(dirname "$0")/home"; echo "1.2.3 $1"'
    );

    expect(await runtimeVersion(binary, neverCanceled)).toBe('1.2.3 --version');

    const home = await readFile(join(dir, 'home'), 'utf8');
    expect(home).toContain('mango-handshake-version-');
    expect(existsSync(home), home).toBe(false);
  });

  it.each([
    ['a failure', 'echo 1.2.3; exit 4', 'received: exit 4, "1.2.3"'],
    ['a crash', 'kill -9 $$', 'received: signal SIGKILL, ""'],
    ['no output', 'exit 0', 'received: exit 0, ""'],
  ])('refuses %s', async (_name, script, message) => {
    const { binary } = await fakeRuntime(script);
    await expect(runtimeVersion(binary, neverCanceled)).rejects.toThrow(message);
  });

  it('ends a runtime that hangs when the time is up or the benchmark is canceled', async () => {
    const { binary } = await fakeRuntime('exec sleep 30');
    const canceled = new AbortController();
    const pending = runtimeVersion(binary, canceled.signal);
    canceled.abort(new Error('benchmark canceled'));

    await expect(pending).rejects.toThrow('benchmark canceled');
    await expect(runtimeVersion(binary, canceled.signal)).rejects.toThrow('benchmark canceled');
    await expect(runtimeVersion(binary, neverCanceled, 50)).rejects.toThrow('timed out');
  });
});

describe('assertBenchmarkPlatform', () => {
  it('accepts POSIX and rejects Windows', () => {
    expect(() => assertBenchmarkPlatform('linux')).not.toThrow();
    expect(() => assertBenchmarkPlatform('darwin')).not.toThrow();
    expect(() => assertBenchmarkPlatform('win32')).toThrow('received: win32');
  });
});
