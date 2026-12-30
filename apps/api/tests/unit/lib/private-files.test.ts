import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getConfig, loadConfigForTest } from '../../../src/lib/config';
import {
  closePrivateDataToOtherAccounts,
  closeToOtherAccounts,
  createPrivateDatabaseFile,
  writePrivateFile,
} from '../../../src/lib/private-files';
import { writeFileAtomic } from '../../../src/lib/safe-file';
import { writeAttachmentFile } from '../../../src/modules/attachments/application/attachment-storage';
import { storeCheckpointBlob } from '../../../src/modules/file-checkpoints/infrastructure/checkpoint-blob-store';
import { writeToolImage } from '../../../src/modules/tool-identity/infrastructure/tool-image-storage';
import { saveGeneratedImage } from '../../../src/services/generated-images/generated-image-storage';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';

const BYTES = new Uint8Array([1, 2, 3]);

let dir: string;
let previousUmask: number;

beforeEach(() => {
  // The usual umask, so the test does not pass only because the machine has a strict one.
  previousUmask = process.umask(0o022);
  dir = mkdtempSync(join(tmpdir(), 'private-files-'));
});

afterEach(() => {
  process.umask(previousUmask);
  removeFixtureDirSync({ role: 'private-files', path: dir });
});

const modeOf = (path: string): string => (statSync(path).mode & 0o7777).toString(8);

function withMode(path: string, mode: number): string {
  chmodSync(path, mode);
  return path;
}

function file(name: string, mode: number): string {
  const path = join(dir, name);
  writeFileSync(path, 'content');
  return withMode(path, mode);
}

function folder(name: string, mode: number): string {
  const path = join(dir, name);
  mkdirSync(path);
  return withMode(path, mode);
}

/** Every path below `root`, relative to it, with its mode. */
function modesBelow(root: string): Record<string, string> {
  const paths = [...new Bun.Glob('**/*').scanSync({ cwd: root, onlyFiles: false, dot: true })];
  return Object.fromEntries(paths.sort().map((path) => [path, modeOf(join(root, path))]));
}

describe.skipIf(process.platform === 'win32')('new private content', () => {
  it('is for the owner only, folders included, whichever store writes it', async () => {
    const root = join(dir, 'home');
    loadConfigForTest({
      uploads: { dir: join(root, 'uploads') },
      images: { dir: join(root, 'images') },
      toolImages: { dir: join(root, 'tool-images') },
      checkpoints: { ...getConfig().checkpoints, dir: join(root, 'checkpoints') },
    });

    await writeAttachmentFile(join(root, 'uploads', 'chat', '1', 'notes.txt'), BYTES.buffer);
    await saveGeneratedImage({ data: BYTES, mimeType: 'image/png' });
    await writeToolImage('user/avatar.png', BYTES);
    await storeCheckpointBlob(BYTES);
    writeFileAtomic(join(root, 'config', 'config.toml'), 'a = 1\n');
    createPrivateDatabaseFile(join(root, 'data', 'database.sqlite'));

    const modes = modesBelow(root);
    // Five stores and the config folder, each with at least a folder and a file.
    expect(Object.keys(modes).length).toBeGreaterThanOrEqual(12);
    const open = Object.entries(modes).filter(
      ([path, mode]) => mode !== (statSync(join(root, path)).isDirectory() ? '700' : '600')
    );
    expect(open).toEqual([]);
    expect(modeOf(root)).toBe('700');
  });

  it('keeps the mode and the content of files that exist', async () => {
    const config = file('config.toml', 0o640);
    writeFileAtomic(config, 'a = 2\n');
    const database = file('database.sqlite', 0o640);
    createPrivateDatabaseFile(database);
    const shared = folder('uploads', 0o750);
    await writePrivateFile(join(shared, 'a.txt'), 'a');

    expect([modeOf(config), modeOf(database), modeOf(shared)]).toEqual(['640', '640', '750']);
    expect(readFileSync(database, 'utf8')).toBe('content');
  });
});

const PAST_LIMIT_FIXTURE = join(import.meta.dir, '../../support/fixtures/write-past-file-limit.ts');

/** Runs the fixture under a file-size limit of a few KiB. */
function runPastFileLimit(store: 'file' | 'attachment', target: string): string {
  const child = Bun.spawnSync([
    'bash',
    '-c',
    'trap "" XFSZ; ulimit -f 8; exec "$0" "$@"',
    process.execPath,
    PAST_LIMIT_FIXTURE,
    store,
    target,
  ]);
  return child.stdout.toString().trim().split('\n').at(-1) || child.stderr.toString();
}

describe.skipIf(process.platform === 'win32')('a private file that cannot be written whole', () => {
  it('leaves no partial file and keeps the error of the write', () => {
    expect(runPastFileLimit('file', dir)).toBe('EFBIG');
    expect(modesBelow(dir)).toEqual({});
  });

  it('leaves nothing of an upload behind, its folders included', () => {
    const uploads = join(dir, 'uploads');

    expect(runPastFileLimit('attachment', uploads)).toBe('EFBIG');
    expect(Object.keys(modesBelow(dir)).filter((path) => path !== 'uploads')).toEqual([]);
  });

  it('refuses a name that is taken and leaves that file as it is', async () => {
    const existing = file('a.txt', 0o600);

    await expect(writePrivateFile(existing, 'other')).rejects.toThrow('EEXIST');
    expect(readFileSync(existing, 'utf8')).toBe('content');
  });
});

describe.skipIf(process.platform === 'win32')('closeToOtherAccounts', () => {
  it('takes the access of others and leaves the group and the special bits', () => {
    const paths = {
      file: file('a', 0o644),
      groupWritable: file('b', 0o664),
      closed: file('c', 0o600),
      folder: folder('d', 0o755),
      setGroup: folder('e', 0o2775),
    };
    closeToOtherAccounts(paths.file, 'file');
    closeToOtherAccounts(paths.groupWritable, 'file');
    closeToOtherAccounts(paths.closed, 'file');
    closeToOtherAccounts(paths.folder, 'directory');
    closeToOtherAccounts(paths.setGroup, 'directory');

    expect(Object.fromEntries(Object.entries(paths).map(([k, path]) => [k, modeOf(path)]))).toEqual(
      { file: '640', groupWritable: '660', closed: '600', folder: '750', setGroup: '2770' }
    );
  });

  it('does not follow a link, neither to a file nor to a folder', () => {
    const targetFile = file('target', 0o644);
    const targetFolder = folder('target-folder', 0o755);
    symlinkSync(targetFile, join(dir, 'file-link'));
    symlinkSync(targetFolder, join(dir, 'folder-link'));

    expect(() => closeToOtherAccounts(join(dir, 'file-link'), 'file')).toThrow('ELOOP');
    expect(() => closeToOtherAccounts(join(dir, 'folder-link'), 'directory')).toThrow();
    expect([modeOf(targetFile), modeOf(targetFolder)]).toEqual(['644', '755']);
  });

  it('leaves alone a sticky folder that accounts share, and an entry of the other kind', () => {
    const shared = folder('shared', 0o1777);
    const notAFile = folder('not-a-file', 0o755);
    closeToOtherAccounts(shared, 'directory');
    closeToOtherAccounts(notAFile, 'file');

    expect([modeOf(shared), modeOf(notAFile)]).toEqual(['1777', '755']);
  });

  it.skipIf(process.getuid?.() === 0)('leaves alone what another account owns', () => {
    const before = modeOf('/etc/passwd');
    closeToOtherAccounts('/etc/passwd', 'file');
    // On macOS /etc is a link, which the function refuses to open.
    closeToOtherAccounts(realpathSync('/etc'), 'directory');
    expect(modeOf('/etc/passwd')).toBe(before);
  });
});

describe.skipIf(process.platform === 'win32')('closePrivateDataToOtherAccounts', () => {
  it('closes every store that exists, without looking inside, and ignores the missing ones', () => {
    const images = folder('images', 0o755);
    const inside = file('images/a.png', 0o644);
    const database = file('database.sqlite', 0o644);
    const wal = file('database.sqlite-wal', 0o644);
    const config = file('config.toml', 0o644);
    const env = file('.env', 0o644);
    loadConfigForTest({
      uploads: { dir: join(dir, 'missing') },
      images: { dir: images },
      configFilePath: config,
      database: { ...getConfig().database, path: database },
    });

    closePrivateDataToOtherAccounts(getConfig());

    expect([images, database, wal, config, env].map(modeOf)).toEqual([
      '750',
      '640',
      '640',
      '640',
      '640',
    ]);
    expect(modeOf(inside)).toBe('644');
  });
});
