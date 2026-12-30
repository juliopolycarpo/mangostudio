/**
 * The `env` commands that need the database must work before the hub ever ran.
 *
 * Spawns the real CLI entry with a scratch `HOME` and `MANGO_HOME`, so it opens
 * the empty database a new installation has and never touches the developer's
 * `~/.mango`. Installs stay disabled: the command gets as far as its own refusal
 * and starts nothing on this machine.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDir } from '../../support/remove-fixture-dir';
import { resolveRustRuntimeBinary } from '../../support/rust-runtime-binary';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const binary = resolveRustRuntimeBinary();

describe('env commands on a home where the hub never ran', () => {
  let home = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'mango-env-first-run-'));
  });

  afterEach(async () => {
    await removeFixtureDir({ role: 'env-before-first-serve', path: home });
  });

  function runCli(...args: string[]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync({
      cmd: [process.execPath, ENTRY, 'env', ...args],
      env: {
        ...(process.env as Record<string, string>),
        NODE_ENV: 'production',
        HOME: home,
        MANGO_HOME: join(home, '.mango'),
        DATABASE_PATH: join(home, 'database.sqlite'),
        MANGO_ENV_INSTALLS_ENABLED: 'false',
        MANGOSTUDIO_RUNTIME_BINARY: binary.available ? binary.path : '',
        MANGOSTUDIO_DIAGNOSTIC_LOGS: '0',
      },
    });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }

  it('says that no account exists instead of failing on a missing table', () => {
    const { exitCode, stdout, stderr } = runCli('toolchain');

    expect(stderr).toContain('No account exists yet. Sign in once in the browser first.');
    expect(stderr).not.toContain('no such table');
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: '' });
  });

  it.skipIf(!binary.available)(
    'reaches the install decision, and keeps stdout empty with --json when nothing ran',
    () => {
      const { exitCode, stdout, stderr } = runCli('install', 'bun.install.official', '--json');

      expect(stderr).toContain('blocked    disabled');
      expect(stderr).not.toContain('no such table');
      expect({ exitCode, stdout }).toEqual({ exitCode: 2, stdout: '' });
    }
  );
});
