/**
 * One request to stop a backup often arrives as several signals: `timeout` signals the whole
 * process group and the npm wrapper forwards its own copy. The later ones must not end the
 * process while it removes the partial archive and the database copy, which holds credentials.
 *
 * Runs the real CLI entry in a process of its own, because the signal's default action is the defect.
 */

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readdir, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { removeFixtureDir } from '../../support/remove-fixture-dir';
import { waitUntil } from '../../support/wait-until';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
/** Sparse, so it takes no disk space, and large enough to keep the archive busy for seconds. */
const LARGE_SKILL_BYTES = 2 * 1024 ** 3;

/** Windows has no signals to send to one process. */
describe.skipIf(process.platform === 'win32')('canceling a backup', () => {
  let root = '';
  let mangoHome = '';
  let destination = '';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mango-backup-cancel-'));
    mangoHome = join(root, 'home', '.mango');
    destination = join(root, 'destination');
    await mkdir(join(mangoHome, 'skills', 'large'), { recursive: true });
    await mkdir(destination);
    const largeSkill = join(mangoHome, 'skills', 'large', 'weights.bin');
    await writeFile(largeSkill, '');
    await truncate(largeSkill, LARGE_SKILL_BYTES);
    const database = new Database(join(mangoHome, 'database.sqlite'), { create: true });
    database.exec('CREATE TABLE notes(text TEXT)');
    database.close();
  });

  afterEach(async () => {
    await removeFixtureDir({ role: 'backup-cancel', path: root });
  });

  const stagingIn = async (directory: string) =>
    (await readdir(directory)).filter((name) => name.startsWith('.mango-backup-'));

  async function archiveIsBeingWritten(): Promise<boolean> {
    const [staging] = await stagingIn(destination);
    if (staging === undefined) return false;
    const archive = await stat(join(destination, staging, 'archive.tar.gz')).catch(() => null);
    return archive !== null && archive.size > 0;
  }

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'leaves nothing behind when %s keeps coming while the archive is written',
    async (signal) => {
      const backup = Bun.spawn({
        cmd: [process.execPath, ENTRY, 'backup', join(destination, 'backup.tar.gz')],
        env: {
          ...(process.env as Record<string, string>),
          NODE_ENV: 'production',
          HOME: join(root, 'home'),
          MANGO_HOME: mangoHome,
          DATABASE_PATH: join(mangoHome, 'database.sqlite'),
        },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const stderr = new Response(backup.stderr).text();
      try {
        await waitUntil(archiveIsBeingWritten, 'a partial archive in the staging folder', 30_000);
        // The output is no terminal, as under `nohup`: the archive outlives a closed one.
        backup.kill('SIGHUP');
        await Bun.sleep(300);
        expect(
          { exitCode: backup.exitCode, writing: await archiveIsBeingWritten() },
          'expected the backup to go on after SIGHUP'
        ).toEqual({ exitCode: null, writing: true });
        // More than two, so that one of them lands inside the short clean-up.
        while (backup.exitCode === null && backup.signalCode === null) {
          backup.kill(signal);
          await Bun.sleep(1);
        }
      } finally {
        backup.kill('SIGKILL');
        await backup.exited;
      }

      expect(
        {
          destination: await readdir(destination),
          databaseCopies: await stagingIn(mangoHome),
        },
        await stderr
      ).toEqual({ destination: [], databaseCopies: [] });
    },
    60_000
  );
});
