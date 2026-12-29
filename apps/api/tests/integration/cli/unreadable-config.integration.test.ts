/**
 * Which commands still work with a config.toml that does not parse.
 *
 * Spawns the real CLI entry with a scratch home and an environment built from nothing, so no
 * command can reach the developer's `~/.mango`, session bus or running hub. `restart` and the
 * `service` verbs talk to the machine's supervisor and are covered with fakes instead.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDir } from '../../support/remove-fixture-dir';
import { resolveRustRuntimeBinary } from '../../support/rust-runtime-binary';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const REASON = 'line 2: Strings must be quoted';
const binary = resolveRustRuntimeBinary();

describe('commands with a config.toml that does not parse', () => {
  let home = '';

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'mango-broken-config-'));
    await mkdir(join(home, '.mango'));
    await writeFile(join(home, '.mango', 'config.toml'), '[security]\nallowSignUp = True\n');
  });

  afterAll(async () => {
    await removeFixtureDir({ role: 'unreadable-config', path: home });
  });

  function runCli(...args: string[]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync({
      cmd: [process.execPath, ENTRY, ...args],
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        MANGO_HOME: join(home, '.mango'),
        NODE_ENV: 'production',
        MANGOSTUDIO_RUNTIME_BINARY: binary.available ? binary.path : '',
        // Never the default port: a hub of the developer may answer there.
        API_PORT: '1',
      },
    });
    return { exitCode, output: `${stdout.toString()}${stderr.toString()}` };
  }

  it.each([
    'serve',
    'serve -d',
    'backup out.tar.gz',
    'reset-password',
    'library',
    'upgrade --check',
  ])('refuses %s', (command) => {
    const { exitCode, output } = runCli(...command.split(' '));

    expect(output).toContain(REASON);
    expect(exitCode).not.toBe(0);
  });

  // `env` probes the machine through the Local runtime before it opens the database.
  it.skipIf(!binary.available)('refuses env', () => {
    const { exitCode, output } = runCli('env');

    expect(output).toContain(REASON);
    expect(exitCode).not.toBe(0);
  });

  it.each([['version'], ['help'], ['stop'], ['killserver']])('still runs %s', (name) => {
    const { exitCode, output } = runCli(name);

    expect(output).not.toContain(REASON);
    expect(exitCode).toBe(0);
  });

  it('names the reason in status, which still succeeds', () => {
    const { exitCode, output } = runCli('status');

    expect(output).toContain('MangoStudio is not running.');
    expect(output).toContain(REASON);
    expect(exitCode).toBe(0);
  });

  it.each([['logs'], ['open']])('runs %s as far as it goes without a hub', (name) => {
    expect(runCli(name).output).not.toContain(REASON);
  });

  it('runs doctor, which fails the Config row and reports no database', () => {
    const { exitCode, output } = runCli('doctor');

    expect(output).toContain(REASON);
    expect(output).toContain('Not checked: the configuration could not be loaded.');
    expect(output).not.toContain('database.sqlite');
    expect(exitCode).toBe(1);
    expect(existsSync(join(home, '.mango', 'database.sqlite'))).toBe(false);
  });
});
