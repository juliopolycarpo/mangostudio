import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openTarArchive, openZipArchive } from '../lib/archive';
import { archiveMembers, writeArchive } from '../lib/archive-creation';
import { readZipMembers } from './support/zip-reader';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stageSources(): { root: string; source: string } {
  const root = mkdtempSync(join(tmpdir(), "mango-create-archive-'"));
  roots.push(root);
  const source = join(root, 'source input');
  mkdirSync(join(source, 'nested', '.hidden'), { recursive: true });
  writeFileSync(join(source, 'mangostudio'), 'binary', { mode: 0o755 });
  writeFileSync(join(source, 'nested', '.hidden', 'notes'), 'mango '.repeat(500));
  return { root, source };
}

describe('archiveMembers', () => {
  test('names every file below a directory in sorted order, dot files included', () => {
    const { source } = stageSources();

    expect(archiveMembers(source, 'pkg').map((member) => member.name)).toEqual([
      'pkg/mangostudio',
      'pkg/nested/.hidden/notes',
    ]);
    expect(archiveMembers(join(source, 'mangostudio'), 'bin/hub')).toEqual([
      { name: 'bin/hub', path: join(source, 'mangostudio') },
    ]);
    expect(archiveMembers(join(source, 'mangostudio'), '')[0]?.name).toBe('mangostudio');
  });

  test.skipIf(process.platform === 'win32')('refuses a symlink instead of following it', () => {
    const { source } = stageSources();
    symlinkSync('mangostudio', join(source, 'alias'));

    expect(() => archiveMembers(source, '')).toThrow(
      `Cannot archive ${join(source, 'alias')}: expected a regular file or a directory | received a symlink`
    );
  });
});

describe('writeArchive', () => {
  // Older than any run, so a writer that stamped the current time would differ.
  const MODIFIED = new Date('2024-03-04T05:06:08Z');

  test.each(['tar', 'tar.gz', 'zip'] as const)(
    'writes identical %s bytes across a wall-clock second',
    async (format) => {
      const { root, source } = stageSources();
      const first = join(root, `first.${format}`);
      const second = join(root, `second.${format}`);
      for (const out of [first, second]) {
        await writeArchive(out, archiveMembers(source, ''), { format });
        if (out === first) await Bun.sleep(1_100);
      }

      expect(readFileSync(second)).toEqual(readFileSync(first));
    }
  );

  test.each(['tar.gz', 'zip'] as const)(
    'records the requested mode, else the mode on disk, and keeps mtimes in a %s',
    async (format) => {
      if (process.platform === 'win32') return;
      const { root, source } = stageSources();
      utimesSync(join(source, 'mangostudio'), MODIFIED, MODIFIED);
      const plain = join(source, 'nested', '.hidden', 'notes');
      const archivePath = join(root, `modes.${format}`);
      await writeArchive(
        archivePath,
        [
          { name: 'from-disk', path: join(source, 'mangostudio') },
          { name: 'forced', path: plain, mode: 0o755 },
          { name: 'plain', path: plain },
        ],
        { format }
      );

      const open = format === 'zip' ? openZipArchive : openTarArchive;
      const destination = join(root, 'out');
      await (await open(archivePath)).extract(destination);
      const executable = (name: string): number => statSync(join(destination, name)).mode & 0o111;
      expect(executable('from-disk')).not.toBe(0);
      expect(executable('forced')).not.toBe(0);
      expect(executable('plain')).toBe(0);
      expect(statSync(join(destination, 'from-disk')).mtime).toEqual(MODIFIED);
    }
  );

  test('writes a flat, deflated ZIP with matching bytes', async () => {
    const { root, source } = stageSources();
    const archivePath = join(root, "bundle with spaces'.zip");
    await writeArchive(archivePath, archiveMembers(source, ''), { format: 'zip' });

    // Read by an independent parser, so the writer is not checked against itself.
    const members = readZipMembers(new Uint8Array(readFileSync(archivePath)));
    expect(members.map((member) => member.name)).toEqual(['mangostudio', 'nested/.hidden/notes']);
    for (const member of members) {
      expect(Buffer.from(member.bytes).equals(readFileSync(join(source, member.name)))).toBe(true);
    }
  });

  test('refuses a name given twice', async () => {
    const { root, source } = stageSources();
    const path = join(source, 'mangostudio');
    const archivePath = join(root, 'twice.tar');

    await expect(
      writeArchive(
        archivePath,
        [
          { name: 'hub', path },
          { name: 'hub', path },
        ],
        { format: 'tar' }
      )
    ).rejects.toThrow(`Cannot write ${archivePath}: expected unique names | received hub twice`);
  });

  test('names a source that does not exist and writes nothing', async () => {
    const { root } = stageSources();
    const archivePath = join(root, 'missing.tar.gz');

    await expect(
      writeArchive(archivePath, [{ name: 'gone', path: join(root, 'gone') }], { format: 'tar.gz' })
    ).rejects.toThrow(/ENOENT/);
    expect(await Bun.file(archivePath).exists()).toBe(false);
  });
});
