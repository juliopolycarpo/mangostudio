/**
 * `serve` on a home folder it may not write names the folder in one sentence.
 *
 * Spawns the real CLI entry with a scratch `HOME` and `MANGO_HOME`. Windows has no
 * mode bits to take the permission away with, and root ignores them.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDir } from '../../support/remove-fixture-dir';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const permissionsApply = process.platform !== 'win32' && process.getuid?.() !== 0;

describe.skipIf(!permissionsApply)('serve with a folder it cannot write', () => {
  let home = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'mango-serve-unwritable-'));
  });

  afterEach(async () => {
    await chmod(home, 0o700);
    await chmod(join(home, '.mango'), 0o700).catch(() => undefined);
    await removeFixtureDir({ role: 'serve-unwritable-home', path: home });
  });

  function serve(...args: string[]) {
    const { exitCode, stderr } = Bun.spawnSync({
      cmd: [process.execPath, ENTRY, 'serve', '127.0.0.1:47391', ...args],
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        HOME: home,
        MANGO_HOME: join(home, '.mango'),
        BETTER_AUTH_SECRET: 'unwritable-home-test-secret-0123456789',
      },
      timeout: 30_000,
    });
    return { exitCode, stderr: stderr.toString() };
  }

  it.each([[[]], [['-d']]])('names a home it cannot create its folder in (%p)', async (args) => {
    await chmod(home, 0o500);

    expect(serve(...args)).toEqual({
      exitCode: 1,
      stderr: `MangoStudio could not write ${join(home, '.mango')}. Make ${home} writable by your user account, then start it again.\n`,
    });
  });

  it('names a data folder that no longer takes the database', async () => {
    const folder = join(home, '.mango');
    await mkdir(folder, { mode: 0o500 });

    expect(serve()).toEqual({
      exitCode: 1,
      stderr: `MangoStudio could not write its database in ${folder}. Make that folder and the files in it writable by your user account, then start it again.\n`,
    });
  });
});
