import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { sha256OfFile } from '../lib/script-guards';
import { runCompositeStep } from './support/cache-scoped-steps';

const MANIFEST = '.github/actions/setup-zigbuild/action.yml';
const VERSION = '9.9.9';

/**
 * A `curl` that answers each call with the next line of `answers`: `stall` exits
 * like a transfer below the speed limit, `wrong` saves other bytes, `right` saves
 * the archive. It logs the URL of every call.
 */
const FAKE_CURL = `#!/usr/bin/env bash
url="" output=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) output="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
echo "$url" >> "$FIXTURE/urls"
call=$(wc -l < "$FIXTURE/urls")
case "$(sed -n "\${call}p" "$FIXTURE/answers")" in
  right) cp "$FIXTURE/zig.tar.xz" "$output" ;;
  wrong) echo "not the archive" > "$output" ;;
  *) exit 28 ;;
esac
`;

// The action runs on Linux x64 runners only.
describe.skipIf(process.platform !== 'linux')('setup-zigbuild downloads zig', () => {
  let fixture = '';

  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), 'setup-zigbuild-'));
    const root = `zig-x86_64-linux-${VERSION}`;
    mkdirSync(join(fixture, root));
    writeFileSync(join(fixture, root, 'zig'), 'the zig binary');
    const packed = Bun.spawnSync(['tar', '-cJf', 'zig.tar.xz', root], { cwd: fixture });
    expect(packed.exitCode, `expected tar to pack the fixture: ${packed.stderr}`).toBe(0);
    mkdirSync(join(fixture, 'bin'));
    writeFileSync(join(fixture, 'bin', 'curl'), FAKE_CURL);
    chmodSync(join(fixture, 'bin', 'curl'), 0o755);
    mkdirSync(join(fixture, 'runner'));
  });

  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  async function installZig(answers: readonly string[]) {
    writeFileSync(join(fixture, 'answers'), answers.join('\n'));
    const result = await runCompositeStep(
      'zig',
      {
        PATH: `${join(fixture, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        FIXTURE: fixture,
        RUNNER_TEMP: join(fixture, 'runner'),
        GITHUB_PATH: join(fixture, 'github-path'),
        ZIG_VERSION: VERSION,
        ZIG_SHA256: sha256OfFile(join(fixture, 'zig.tar.xz')),
      },
      fixture,
      MANIFEST
    );
    const urls = readFileSync(join(fixture, 'urls'), 'utf8').trim().split('\n');
    return { ...result, urls };
  }

  test('a mirror that stalls or serves other bytes only costs the next attempt', async () => {
    const { exitCode, stderr, urls } = await installZig(['stall', 'wrong', 'right']);

    expect(exitCode, stderr).toBe(0);
    expect(urls).toHaveLength(3);
    expect(new Set(urls).size, 'expected a different source for each attempt').toBe(3);
    const installed = readFileSync(join(fixture, 'github-path'), 'utf8').trim();
    expect(readFileSync(join(installed, 'zig'), 'utf8')).toBe('the zig binary');
  });

  test('ziglang.org is asked last, and the step fails when nobody has the archive', async () => {
    const { exitCode, urls } = await installZig(['wrong']);

    expect(exitCode, 'expected no source to be accepted').not.toBe(0);
    expect(urls.filter((url) => url.startsWith('https://ziglang.org/'))).toEqual([
      urls.at(-1) ?? 'expected at least one download',
    ]);
  });
});
