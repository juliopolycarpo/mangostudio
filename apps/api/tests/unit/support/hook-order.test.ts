/**
 * Teardown in this repository depends on the order Bun runs hooks in: a removal
 * hook goes after the hook that stops the children using the directory, and the
 * preload's config reset goes after a file's own teardown. This runs real Bun
 * over a throwaway file, so a Bun release that changes the order fails here.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type FixtureDirectory, removeTrackedFixtureDirs } from '../../support/remove-fixture-dir';

const PRELOAD = `
import { afterAll, afterEach } from 'bun:test';
import { appendFileSync } from 'node:fs';
globalThis.ran = (name) => appendFileSync('order.txt', name + '\\n');
afterEach(() => ran('preload afterEach'));
afterAll(() => ran('preload afterAll'));
`;

const SUITE = `
import { afterAll, afterEach, describe, test } from 'bun:test';
afterEach(() => ran('file afterEach 1'));
afterEach(() => ran('file afterEach 2'));
afterAll(() => ran('file afterAll 1'));
afterAll(() => ran('file afterAll 2'));
describe('scope', () => {
  afterEach(() => ran('describe afterEach 1'));
  afterEach(() => ran('describe afterEach 2'));
  test('runs', () => ran('test'));
});
`;

const directories: FixtureDirectory[] = [];

afterEach(() => removeTrackedFixtureDirs(directories));

/** The hooks of {@link SUITE} and {@link PRELOAD}, in the order this Bun ran them. */
async function recordHookOrder(): Promise<string[]> {
  const path = mkdtempSync(join(tmpdir(), 'hook-order-'));
  directories.push({ role: 'hook-order', path });
  writeFileSync(join(path, 'preload.js'), PRELOAD);
  writeFileSync(join(path, 'order.test.js'), SUITE);
  const run = Bun.spawn(
    [process.execPath, 'test', '--preload', './preload.js', './order.test.js'],
    { cwd: path, stdout: 'ignore', stderr: 'pipe' }
  );
  const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
  expect(exitCode, `expected bun test exit: 0 | received: ${exitCode} | ${stderr}`).toBe(0);
  return readFileSync(join(path, 'order.txt'), 'utf8').trimEnd().split('\n');
}

describe('Bun teardown order', () => {
  it('runs one scope in registration order, inner scopes first and the preload last', async () => {
    expect(await recordHookOrder()).toEqual([
      'test',
      'describe afterEach 1',
      'describe afterEach 2',
      'file afterEach 1',
      'file afterEach 2',
      'preload afterEach',
      'file afterAll 1',
      'file afterAll 2',
      'preload afterAll',
    ]);
  });
});
