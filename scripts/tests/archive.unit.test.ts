import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  extractTarArchive,
  extractZipArchive,
  openTarArchive,
  openZipArchive,
} from '../lib/archive';
import { archiveMembers, writeArchive } from '../lib/archive-creation';
import { handBuiltZip } from './support/hand-built-zip';

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { force: true, recursive: true });
  tempDirs = [];
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mango-archive-'));
  tempDirs.push(dir);
  return dir;
}

async function stageArchive(rootDir: string, format: 'tar' | 'tar.gz' | 'zip'): Promise<string> {
  const sourceDir = join(rootDir, 'source');
  mkdirSync(join(sourceDir, 'nested'), { recursive: true });
  writeFileSync(join(sourceDir, 'mangostudio'), 'binary', { mode: 0o755 });
  writeFileSync(join(sourceDir, 'nested', 'README.md'), 'readme');

  const archivePath = join(rootDir, `bundle.${format}`);
  await writeArchive(archivePath, archiveMembers(sourceDir, ''), { format });
  return archivePath;
}

describe('native archive reading', () => {
  test.each(['tar', 'tar.gz', 'zip'] as const)(
    'lists and extracts a %s, keeping contents and the POSIX executable mode',
    async (format) => {
      const rootDir = makeTempDir();
      const archivePath = await stageArchive(rootDir, format);

      const open = format === 'zip' ? openZipArchive : openTarArchive;
      const archive = await open(archivePath);
      expect([...archive.entries].sort()).toEqual(['mangostudio', 'nested/README.md']);

      const destination = join(rootDir, 'out');
      await archive.extract(destination);
      expect(readdirSync(destination).sort()).toEqual(['mangostudio', 'nested']);
      expect(readFileSync(join(destination, 'mangostudio'), 'utf8')).toBe('binary');
      if (process.platform !== 'win32') {
        expect(statSync(join(destination, 'mangostudio')).mode & 0o111).toBeGreaterThan(0);
      }
    }
  );

  test('extracts without a listing pass', async () => {
    const rootDir = makeTempDir();

    const tar = await stageArchive(rootDir, 'tar.gz');
    await extractTarArchive(tar, join(rootDir, 'from-tar'));
    const zip = await stageArchive(rootDir, 'zip');
    await extractZipArchive(zip, join(rootDir, 'from-zip'));

    expect(existsSync(join(rootDir, 'from-tar', 'nested', 'README.md'))).toBe(true);
    expect(existsSync(join(rootDir, 'from-zip', 'nested', 'README.md'))).toBe(true);
  });

  // The path guards judge these names, so a listing that sanitized them would
  // make every guard pass.
  test('lists ZIP entry names as stored, unsanitized', async () => {
    const rootDir = makeTempDir();
    const archivePath = join(rootDir, 'unsafe.zip');
    const names = ['../up', '/absolute', 'back\\slash', 'C:/drive'];
    writeFileSync(
      archivePath,
      handBuiltZip(names.map((name) => ({ name, content: 'x', method: 0 })))
    );

    expect((await openZipArchive(archivePath)).entries).toEqual(names);
  });

  test('names the archive in read and extract failures', async () => {
    const rootDir = makeTempDir();
    const missing = join(rootDir, 'missing.tar.gz');
    await expect(openTarArchive(missing)).rejects.toThrow(/Failed to read archive .*missing/);
    await expect(openZipArchive(missing)).rejects.toThrow(/Failed to read archive .*missing/);

    const corrupt = join(rootDir, 'corrupt.tar.gz');
    writeFileSync(corrupt, 'not an archive');
    await expect(extractTarArchive(corrupt, join(rootDir, 'out'))).rejects.toThrow(
      /Failed to extract archive .*corrupt/
    );
    await expect(extractZipArchive(corrupt, join(rootDir, 'out'))).rejects.toThrow(
      /Failed to extract archive .*corrupt/
    );
  });

  test('each reader refuses the other format', async () => {
    const rootDir = makeTempDir();
    const tar = await stageArchive(rootDir, 'tar.gz');
    const zip = await stageArchive(rootDir, 'zip');

    await expect(openTarArchive(zip)).rejects.toThrow(/Failed to read archive .*bundle\.zip/);
    await expect(openZipArchive(tar)).rejects.toThrow(/Failed to read archive .*bundle\.tar\.gz/);
    await expect(extractZipArchive(tar, join(rootDir, 'out'))).rejects.toThrow(
      /Failed to extract archive .*bundle\.tar\.gz/
    );
  });

  // Documented so the constraint is discovered by a failing test rather than by
  // a release job: GNU tar auto-detects these, Bun.Archive does not read them.
  test.skipIf(process.platform === 'win32')('does not read xz or bzip2 tars', async () => {
    const rootDir = makeTempDir();
    writeFileSync(join(rootDir, 'mangostudio'), 'binary');

    for (const [flag, name] of [
      ['-cJf', 'bundle.tar.xz'],
      ['-cjf', 'bundle.tar.bz2'],
    ] as const) {
      const archivePath = join(rootDir, name);
      const result = Bun.spawnSync(['tar', flag, archivePath, '-C', rootDir, 'mangostudio']);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      await expect(openTarArchive(archivePath)).rejects.toThrow(/Unrecognized archive format/);
    }
  });
});
