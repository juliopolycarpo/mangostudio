import { describe, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();
const SCRIPT = join(ROOT_DIR, 'scripts/release/newer-stable-release.sh');

/** Named fake of `gh release list`: prints `tags`, or fails every call when it is null. */
function fakeGh(tags: readonly string[] | null): string {
  const answer = tags === null ? 'echo "HTTP 502" >&2; exit 1' : `printf '%s\\n' ${tags.join(' ')}`;
  return `#!/usr/bin/env bash\n${answer}\n`;
}

function newerStableRelease(version: string, tags: readonly string[] | null) {
  const bin = makeDir('newer-stable-release-');
  for (const [name, source] of [
    ['gh', fakeGh(tags)],
    ['sleep', '#!/usr/bin/env bash\n'],
  ]) {
    writeFileSync(join(bin, name), source);
    chmodSync(join(bin, name), 0o755);
  }
  const result = Bun.spawnSync({
    // As the workflow calls it: `bash -e` and an assignment, which stops the step on a failure.
    cmd: [
      'bash',
      '-e',
      '-c',
      'source "$1"; newer="$(newer_stable_release "$2")"; echo "newer=[$newer]"',
      'bash',
      SCRIPT,
      version,
    ],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  };
}

describe('newer_stable_release', () => {
  test.each([
    ['0.2.0', ['v0.2.1', 'v0.2.0', 'v0.1.1'], 'v0.2.1'],
    ['0.2.1', ['v0.2.1', 'v0.2.0'], ''],
    // docker runs beside github-release, so its own release may not be out yet.
    ['0.3.0', ['v0.2.1'], ''],
    ['0.1.0', [], ''],
    // By number, not as text.
    ['0.9.0', ['v0.10.0'], 'v0.10.0'],
    ['0.10.0', ['v0.9.9'], ''],
    ['1.9.9', ['v2.0.0', 'v1.10.0'], 'v2.0.0'],
    // The protocol's own releases and anything that is not a plain x.y.z do not count.
    ['0.2.0', ['protocol-v4.0.0', 'v0.3.0-rc.1'], ''],
  ])('for %s among %j answers [%s]', (version, tags, expected) => {
    const result = newerStableRelease(version, tags);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe(`newer=[${expected}]`);
    expect(result.stderr.includes('::notice::')).toBe(expected !== '');
  });

  test('a list that cannot be read stops the step instead of reading as "none newer"', () => {
    const result = newerStableRelease('0.2.0', null);

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Failed to list the stable releases to compare 0.2.0 with');
  });
});
