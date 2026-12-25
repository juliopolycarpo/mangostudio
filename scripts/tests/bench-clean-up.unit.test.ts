import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();

/** Healthy, but refuses every other request, as a rate-limited hub does. Records its pid. */
const REFUSING_HUB = `
import { writeFileSync } from 'node:fs';
writeFileSync(new URL('../../../hub.pid', import.meta.url), String(process.pid));
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.argv.at(-1)),
  fetch: (request) =>
    new URL(request.url).pathname === '/api/health'
      ? new Response('ok')
      : new Response('slow down', { status: 429 }),
});
process.on('SIGTERM', () => { server.stop(true); process.exit(0); });
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runBench(script: string, args: readonly string[], env: Record<string, string> = {}) {
  const run = Bun.spawnSync(['bun', join(ROOT_DIR, 'scripts/bench', script), ...args], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
}

describe('api-json-compression', () => {
  let hubPid: number | undefined;
  afterEach(() => {
    if (hubPid !== undefined && isAlive(hubPid)) process.kill(hubPid, 'SIGKILL');
    hubPid = undefined;
  });

  test('stops its hub and removes its home when a request is refused', () => {
    const hubDir = makeDir('mango-bench-refusing-hub-');
    const homeParent = join(hubDir, 'homes');
    mkdirSync(join(hubDir, 'apps/api/src'), { recursive: true });
    writeFileSync(join(hubDir, 'apps/api/src/index.ts'), REFUSING_HUB);

    const { exitCode, output } = runBench('api-json-compression.ts', [
      'serve',
      '--hub-dir',
      hubDir,
      '--home-parent',
      homeParent,
    ]);
    hubPid = Number(readFileSync(join(hubDir, 'hub.pid'), 'utf8'));

    expect(output).toContain('/api/auth/sign-up/email: expected 2xx | received 429: slow down');
    expect(exitCode).toBe(1);
    expect(isAlive(hubPid), `hub ${hubPid}: expected stopped | received running`).toBe(false);
    expect(readdirSync(homeParent)).toEqual([]);
  });
});

describe('library-walk generate', () => {
  test('replaces its two folders and keeps everything else in the folder it is given', () => {
    const dir = makeDir('mango-bench-library-walk-');
    writeFileSync(join(dir, 'notes.txt'), 'mine');
    for (const owned of ['home', 'mango-home']) {
      mkdirSync(join(dir, owned));
      writeFileSync(join(dir, owned, 'stale.txt'), 'old fixture');
    }

    const { exitCode, output } = runBench('library-walk.ts', [
      'generate',
      'normal',
      dir,
      '--count',
      '1',
    ]);

    expect(exitCode, output).toBe(0);
    expect(existsSync(join(dir, 'notes.txt')), 'notes.txt: expected kept | received deleted').toBe(
      true
    );
    expect(existsSync(join(dir, 'home/stale.txt'))).toBe(false);
    expect(existsSync(join(dir, 'mango-home'))).toBe(false);
    expect(existsSync(join(dir, 'home/.mango/skills'))).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('benchmarks with fixtures in the temp folder', () => {
  test.each([
    ['fs-walk.ts', ['--dirs', '1', '--files-per-dir', '1']],
    ['grep.ts', ['--scenario', 'files-1']],
    ['runtime-requests.ts', ['--scenario', 'rpc-large-params']],
    ['runtime-results.ts', ['--scenario', 'hello']],
  ])('%s removes them when the runtime fails', (script, args) => {
    const temp = makeDir('mango-bench-temp-');
    const runtime = join(makeDir('mango-bench-runtime-'), 'failing-runtime');
    writeFileSync(runtime, '#!/bin/sh\necho no such mode >&2\nexit 3\n');
    chmodSync(runtime, 0o755);

    const { exitCode, output } = runBench(script, [`broken=${runtime}`, ...args], { TMPDIR: temp });

    expect(output).toContain('no such mode');
    expect(exitCode).toBe(1);
    expect(readdirSync(temp)).toEqual([]);
  });
});
