/**
 * `mangostudio … | head -1`: the reader leaves while the command still writes. Runs the real CLI
 * entry in a process of its own, because a write into the closed pipe ended that process.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDir } from '../../support/remove-fixture-dir';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');

/** Windows has no `sh` to build the pipe with. */
describe.skipIf(process.platform === 'win32')('output into a closed pipe', () => {
  let home = '';
  let log = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'mango-closed-pipe-'));
    log = join(home, '.mango', 'logs', 'server-1.log');
    await mkdir(join(home, '.mango', 'logs'), { recursive: true });
    await writeFile(log, 'first line\n');
  });

  afterEach(async () => {
    await removeFixtureDir({ role: 'closed-pipe', path: home });
  });

  /** Runs `<command> | <reader>`, and tells the exit code and stderr of the command itself. */
  function pipe(command: string, reader: string) {
    return Bun.spawn({
      cmd: [
        'sh',
        '-c',
        `{ "$0" "$1" ${command}; echo "exit $?" >&2; } | ${reader}`,
        process.execPath,
        ENTRY,
      ],
      env: {
        ...(process.env as Record<string, string>),
        NODE_ENV: 'production',
        HOME: home,
        MANGO_HOME: join(home, '.mango'),
        DATABASE_PATH: join(home, '.mango', 'database.sqlite'),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  }

  it('finishes a command whose reader has left', async () => {
    // `true` reads nothing, so every line of the command goes into a closed pipe.
    const process = pipe('version', 'true');
    expect(await new Response(process.stderr).text()).toBe('exit 0\n');
  }, 30_000);

  it('stops following a log when its reader has left', async () => {
    // The log grows only after the reader has closed its end.
    const process = pipe('logs -f', `{ head -1; exec 0<&-; echo 'second line' >> '${log}'; }`);
    expect(await new Response(process.stderr).text()).toBe('exit 0\n');
    expect(await new Response(process.stdout).text()).toBe('first line\n');
  }, 30_000);
});
