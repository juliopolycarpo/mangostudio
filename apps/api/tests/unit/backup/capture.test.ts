import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, it, spyOn } from 'bun:test';
import { constants, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BackupManifestSchema } from '@mangostudio/shared/backup';
import { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import Value from 'typebox/value';

import { CAPTURE_LIMITS, captureBackup, portableBackupName } from '../../../src/backup/capture';
import { acquireCaptureLock } from '../../../src/backup/capture-lock';
import {
  parseBackupArgs,
  skippedEntryLines,
  skippedPathLines,
} from '../../../src/cli/commands/backup';
import { createBunSqliteDialect } from '../../../src/db/bun-sqlite-dialect';
import { allMigrations } from '../../../src/db/migrations';
import { getConfig, getConfigEnvFilePath } from '../../../src/lib/config';
import { type FixtureDirectory, removeTrackedFixtureDirs } from '../../support/remove-fixture-dir';

const cleanups: (() => Promise<void>)[] = [];
const captureRoots: FixtureDirectory[] = [];
const retainedCaptureRoots: FixtureDirectory[] = [];
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    // Handles (the databases) close first.
    await removeTrackedFixtureDirs(captureRoots);
  } finally {
    // A refused root fails only the test that hit it: keep it for the final report
    // and do not retry it in later hooks.
    retainedCaptureRoots.push(...captureRoots);
    captureRoots.length = 0;
  }
});
afterAll(() => {
  if (retainedCaptureRoots.length)
    console.error('[remove-fixture-dir] retained capture roots', retainedCaptureRoots);
});

/**
 * Unpacks the archive with the system's own tar and checks every hash, the way
 * docs/operations/backup.md tells a user to. Returns the folder it unpacked into.
 */
async function expectVerifiedByTar(
  archive: string,
  files: readonly { path: string; sizeBytes: number; sha256: string }[]
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mango-capture-unpacked-'));
  captureRoots.push({ role: 'capture-unpacked', path: directory });
  const tar = Bun.spawnSync(['tar', '-xzf', basename(archive), '-C', directory], {
    cwd: dirname(archive),
  });
  expect(tar.exitCode, tar.stderr.toString()).toBe(0);
  for (const { path, sizeBytes, sha256 } of files) {
    const unpacked = Bun.file(join(directory, path));
    expect(unpacked.size, path).toBe(sizeBytes);
    const hash = new Bun.CryptoHasher('sha256');
    for await (const chunk of unpacked.stream()) hash.update(chunk);
    expect(hash.digest('hex'), path).toBe(sha256);
  }
  return directory;
}

async function capturePaths() {
  // Capture resolves paths before I/O. Keep race fixture paths identical
  // even when the system temporary directory has an alias.
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mango-capture-test-'));
  captureRoots.push({ role: 'capture-root', path: root });
  const config = {
    ...getConfig(),
    database: { path: join(root, 'configured.sqlite') },
    configFilePath: join(root, 'config.toml'),
    auth: { ...getConfig().auth, secret: 'hub-auth-sensitive-fixture' },
    uploads: { dir: join(root, 'custom-uploads') },
    images: { dir: join(root, 'custom-images') },
    toolImages: { dir: join(root, 'avatars') },
    agents: { dir: join(root, 'agents') },
    skills: { dir: join(root, 'skills') },
    checkpoints: { dir: join(root, 'checkpoints'), maxFileBytes: 1024 },
  };
  await mkdir(config.uploads.dir);
  await mkdir(config.checkpoints.dir);
  await writeFile(join(config.uploads.dir, 'media.txt'), 'media fixture');
  await writeFile(join(config.uploads.dir, '.env'), 'file-sensitive-fixture');
  await writeFile(join(config.checkpoints.dir, 'checkpoint.txt'), 'checkpoint fixture');
  return { root, config, output: join(root, 'backup.tar.gz') };
}

async function fixture() {
  const paths = await capturePaths();
  const { config } = paths;
  const db = new Database(config.database.path);
  cleanups.push(() => {
    db.close();
    return Promise.resolve();
  });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE future_credentials(secret TEXT);
    INSERT INTO future_credentials VALUES('future-sensitive-fixture');
    CREATE TABLE messages(id TEXT, text TEXT, providerState TEXT);
    CREATE TABLE chats(id TEXT, lastProviderState TEXT, lastContextState TEXT);
    CREATE TABLE account(id TEXT, accessToken TEXT);
    CREATE TABLE session(id TEXT, token TEXT);
    CREATE TABLE apikey(id TEXT, key TEXT);
    CREATE TABLE runtime_pairing_tokens(id TEXT, tokenHash TEXT);
    CREATE TABLE secret_metadata(id TEXT, maskedSuffix TEXT);
    CREATE TABLE user_provider_settings(id TEXT, settingsJson TEXT);
    CREATE TABLE mcp_servers(id TEXT, envJson TEXT, argsJson TEXT, command TEXT, url TEXT, enabled INTEGER);
    CREATE TABLE environments(id TEXT, configJson TEXT, enabled INTEGER);
    CREATE TABLE file_checkpoints(id TEXT);
    INSERT INTO messages VALUES('m', 'keep this conversation', 'opaque-sensitive-fixture');
    INSERT INTO account VALUES('a','oauth-sensitive-fixture');
    INSERT INTO session VALUES('s','session-sensitive-fixture');
    INSERT INTO apikey VALUES('k','apikey-sensitive-fixture');
    INSERT INTO user_provider_settings VALUES('p','provider-sensitive-fixture');
    INSERT INTO mcp_servers VALUES('c','env-sensitive-fixture','args-sensitive-fixture','secret-command','https://secret.example',1);
    INSERT INTO environments VALUES('e','environment-sensitive-fixture',1);
    INSERT INTO file_checkpoints VALUES('checkpoint');
  `);
  return { ...paths, db };
}

it('gives VACUUM INTO only targets that do not exist, as the SQLite of macOS demands', async () => {
  const { config, output } = await fixture();
  const targets: { name: string; exists: boolean }[] = [];
  const { query } = Database.prototype;
  const observed = spyOn(Database.prototype, 'query').mockImplementation(function (
    this: Database,
    sql: string
  ) {
    const statement = query.call(this, sql);
    if (!sql.startsWith('VACUUM INTO')) return statement;
    const run = statement.run.bind(statement);
    statement.run = (target) => {
      const path = target as string;
      targets.push({ name: basename(path), exists: existsSync(path) });
      return run(target);
    };
    return statement;
  } as typeof query);
  try {
    await captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test');
  } finally {
    observed.mockRestore();
  }

  expect(targets).toEqual([
    { name: 'database-unredacted.sqlite', exists: false },
    { name: 'database.sqlite', exists: false },
  ]);
});

it('captures configured data, hashes, WAL contents and a redacted intact database', async () => {
  const { config, db, output } = await fixture();
  const chunked = Uint8Array.from({ length: 3 * 64 * 1024 + 17 }, (_, index) => index % 251);
  await writeFile(join(config.uploads.dir, 'chunks.bin'), chunked);
  const manifest = await captureBackup(
    config,
    { output, checkpoints: true, includeSecrets: false },
    'test'
  );
  expect(Value.Check(BackupManifestSchema, manifest)).toBe(true);
  const files = await new Bun.Archive(await readFile(output)).files();
  expect(files.has('checkpoints/checkpoint.txt')).toBe(true);
  expect(files.has('uploads/.env')).toBe(false);
  expect(await files.get('uploads/media.txt')?.text()).toBe('media fixture');
  expect(
    new Uint8Array((await files.get('uploads/chunks.bin')?.arrayBuffer()) as ArrayBuffer)
  ).toEqual(chunked);
  for (const entry of manifest.files) {
    const bytes = await files.get(entry.path)?.arrayBuffer();
    expect(bytes?.byteLength).toBe(entry.sizeBytes);
    expect(new Bun.CryptoHasher('sha256').update(bytes as ArrayBuffer).digest('hex')).toBe(
      entry.sha256
    );
  }
  const snapshotBytes = await files.get('database.sqlite')?.arrayBuffer();
  expect(Buffer.from(snapshotBytes as ArrayBuffer).includes(Buffer.from('sensitive-fixture'))).toBe(
    false
  );
  const snapshot = Database.deserialize(snapshotBytes as ArrayBuffer);
  try {
    expect(snapshot.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(snapshot.query('SELECT text FROM messages').get()).toEqual({
      text: 'keep this conversation',
    });
    expect(snapshot.query('SELECT count(*) AS count FROM account').get()).toEqual({ count: 0 });
  } finally {
    snapshot.close();
  }
  expect(db.query('SELECT accessToken FROM account').get()).toEqual({
    accessToken: 'oauth-sensitive-fixture',
  });
  expect(await files.get('config.json')?.text()).not.toContain('hub-auth-sensitive-fixture');
  if (process.platform !== 'win32') expect((await lstat(output)).mode & 0o777).toBe(0o600);
});

it('takes the slash commands and global instructions beside config.toml', async () => {
  const { root, config, output } = await fixture();
  await mkdir(join(root, 'commands', 'review'), { recursive: true });
  await writeFile(join(root, 'commands', 'deploy.md'), 'Deploy it.');
  await writeFile(join(root, 'commands', 'review', 'api.md'), 'Review the API.');
  await writeFile(join(root, 'AGENTS.md'), 'Answer briefly.');
  const manifest = await captureBackup(
    config,
    { output, checkpoints: false, includeSecrets: false },
    'test'
  );
  const files = await new Bun.Archive(await readFile(output)).files();
  expect(await files.get('commands/deploy.md')?.text()).toBe('Deploy it.');
  expect(await files.get('commands/review/api.md')?.text()).toBe('Review the API.');
  expect(await files.get('AGENTS.md')?.text()).toBe('Answer briefly.');
  expect(manifest.roots).toContainEqual({
    id: 'commands',
    source: join(root, 'commands'),
    present: true,
  });
});

it.skipIf(process.platform === 'win32')(
  'names linked commands and instructions it leaves out, and goes on',
  async () => {
    const { root, config, output } = await fixture();
    await mkdir(join(root, 'dotfiles'));
    await writeFile(join(root, 'dotfiles', 'CLAUDE.md'), 'elsewhere');
    await symlink(join(root, 'dotfiles'), join(root, 'commands'));
    await symlink(join(root, 'dotfiles', 'CLAUDE.md'), join(root, 'AGENTS.md'));
    const manifest = await captureBackup(
      config,
      { output, checkpoints: false, includeSecrets: false },
      'test'
    );
    expect(manifest.skipped).toEqual([
      { path: 'commands', reason: 'symlink' },
      { path: 'AGENTS.md', reason: 'symlink' },
    ]);
  }
);

it('includes only the explicitly named portable auth secret and can omit checkpoints', async () => {
  const { config, output } = await fixture();
  const manifest = await captureBackup(
    config,
    { output, checkpoints: false, includeSecrets: true },
    'test'
  );
  const files = await new Bun.Archive(await readFile(output)).files();
  expect(manifest.portableSecrets).toEqual(['hub-auth-secret']);
  expect(await files.get('config.json')?.text()).toContain('hub-auth-sensitive-fixture');
  expect(files.has('checkpoints/checkpoint.txt')).toBe(false);
  const snapshot = Database.deserialize(
    (await files.get('database.sqlite')?.arrayBuffer()) as ArrayBuffer
  );
  try {
    expect(snapshot.query('SELECT count(*) AS count FROM file_checkpoints').get()).toEqual({
      count: 0,
    });
  } finally {
    snapshot.close();
  }
});

it('reserves the write boundary, rejects a mutation race and cleans private staging', async () => {
  const { root, config, db, output } = await fixture();
  const barrier = {
    async afterFilesStaged() {
      const staging = (await readdir(root)).find((name) =>
        name.startsWith('.mango-backup-database-')
      );
      expect(staging).toBeDefined();
      if (process.platform !== 'win32') {
        expect((await lstat(join(root, staging as string))).mode & 0o777).toBe(0o700);
        expect((await lstat(join(root, staging as string, 'database.sqlite'))).mode & 0o777).toBe(
          0o600
        );
      }
      await expect(acquireCaptureLock(config.database.path)).rejects.toThrow('already in use');
      expect(() => db.exec("INSERT INTO messages VALUES('racing','changed',NULL)")).toThrow(
        'locked'
      );
      await writeFile(join(config.uploads.dir, 'media.txt'), 'changed during capture');
    },
  };
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test', barrier)
  ).rejects.toThrow(
    'Backup stopped at "uploads/media.txt": it changed during capture. Stop the programs'
  );
  expect(
    (await readdir(root)).filter(
      (name) => name.startsWith('.mango-backup') || name.endsWith('.capture-lock')
    )
  ).toEqual([]);
  expect(await Bun.file(output).exists()).toBe(false);
});

it('keeps the unredacted database copy out of the destination folder', async () => {
  const { root, config, output } = await fixture();
  const destination = join(root, 'synced');
  await mkdir(destination);
  // What a capture that was killed left behind.
  await mkdir(join(root, '.mango-backup-database-killed'));
  await writeFile(join(root, '.mango-backup-database-killed', 'database-unredacted.sqlite'), 'old');
  await captureBackup(
    config,
    { output: join(destination, basename(output)), checkpoints: true, includeSecrets: false },
    'test',
    {
      async afterFilesStaged() {
        const inDestination = await readdir(destination, { recursive: true });
        expect(
          inDestination.filter((name) => name.endsWith('.sqlite')),
          'database files in the destination folder'
        ).toEqual([]);
        expect(await readdir(root)).not.toContain('.mango-backup-database-killed');
      },
    }
  );
  expect((await readdir(root)).filter((name) => name.startsWith('.mango-backup'))).toEqual([]);
});

it('cancels after staging without publishing or retaining temporary files', async () => {
  const { root, config, output } = await fixture();
  const controller = new AbortController();
  await expect(
    captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false, signal: controller.signal },
      'test',
      {
        afterFilesStaged() {
          controller.abort(new Error('fixture capture cancellation'));
          return Promise.resolve();
        },
      }
    )
  ).rejects.toThrow('fixture capture cancellation');
  expect(await Bun.file(output).exists()).toBe(false);
  expect((await readdir(root)).some((name) => name.startsWith('.mango-backup'))).toBe(false);
});

it('refuses a database that has a second name under uploads', async () => {
  const { root, config, db, output } = await fixture();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  await fs.link(config.database.path, join(config.uploads.dir, 'attachment.bin'));

  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow('single-link regular database file');
  expect(await Bun.file(output).exists()).toBe(false);
  expect((await readdir(root)).some((name) => name.startsWith('.mango-backup-'))).toBe(false);
  expect((await lstat(config.database.path)).nlink).toBe(2);
});

it('leaves out a hard link to the configuration file, and lists it', async () => {
  const { config, output } = await fixture();
  await writeFile(config.configFilePath, '[auth]\nsecret="raw-config-sensitive-fixture"');
  await fs.link(config.configFilePath, join(config.uploads.dir, 'attachment.bin'));

  const manifest = await captureBackup(
    config,
    { output, checkpoints: true, includeSecrets: false },
    'test'
  );

  const files = await new Bun.Archive(await readFile(output)).files();
  expect(files.has('uploads/attachment.bin')).toBe(false);
  expect(manifest.skipped).toEqual([{ path: 'uploads/attachment.bin', reason: 'hard-link' }]);
});

it.skipIf(process.platform === 'win32')(
  'captures the rest around entries the archive cannot hold, and lists each with its reason',
  async () => {
    const { config, output } = await fixture();
    const skill = join(config.skills.dir, 'mine');
    await mkdir(join(skill, 'notes: draft'), { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), 'kept');
    await writeFile(join(skill, 'notes: draft', 'inner.md'), 'inside a skipped folder');
    await symlink(config.uploads.dir, join(skill, 'shared'), 'dir');
    await symlink('nowhere', join(skill, 'dangling'));
    expect(Bun.spawnSync(['mkfifo', join(skill, 'pipe')]).exitCode).toBe(0);

    const manifest = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    );

    const files = await new Bun.Archive(await readFile(output)).files();
    expect([...files.keys()].filter((path) => path.startsWith('skills/'))).toEqual([
      'skills/mine/SKILL.md',
    ]);
    expect(manifest.skipped).toEqual([
      { path: 'skills/mine/dangling', reason: 'symlink' },
      { path: 'skills/mine/notes: draft', reason: 'unsupported-name' },
      { path: 'skills/mine/pipe', reason: 'special-file' },
      { path: 'skills/mine/shared', reason: 'symlink' },
    ]);
    expect(JSON.parse((await files.get('manifest.json')?.text()) ?? '')).toEqual(manifest);
    expect(skippedEntryLines(manifest.skipped ?? [])).toEqual([
      'WARNING: the archive is missing 4 of your files or folders, with everything inside them:',
      '  "skills/mine/dangling": a symlink; copy its target into the folder to include it',
      '  "skills/mine/notes: draft": a name some systems cannot store; rename it to include it',
      '  "skills/mine/pipe": not a regular file',
      '  "skills/mine/shared": a symlink; copy its target into the folder to include it',
    ]);
  }
);

// macOS and Windows fold case, so two such names cannot exist there.
it.skipIf(process.platform !== 'linux')(
  'keeps one of two names that differ only in case, and lists the other',
  async () => {
    const { config, output } = await fixture();
    await writeFile(join(config.uploads.dir, 'Photo.png'), 'upper');
    await writeFile(join(config.uploads.dir, 'photo.png'), 'lower');

    const manifest = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    );

    expect(manifest.files.map(({ path }) => path)).toContain('uploads/Photo.png');
    expect(manifest.skipped).toEqual([{ path: 'uploads/photo.png', reason: 'name-collision' }]);
  }
);

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'names the file it may not read, and what to do about it',
  async () => {
    const { config, output } = await fixture();
    await mkdir(join(config.uploads.dir, 'album'));
    const locked = join(config.uploads.dir, 'album', 'locked.png');
    await writeFile(locked, 'private');
    await fs.chmod(locked, 0o000);

    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow(
      'Backup stopped at "uploads/album/locked.png": it cannot be read (EACCES). Give your user access to it, or move it.'
    );
  }
);

it.skipIf(process.platform === 'win32')(
  'excludes the actual file read through the paired environment symlink',
  async () => {
    const { root, config, output } = await fixture();
    const target = join(config.uploads.dir, 'user-notes.txt');
    await writeFile(target, 'GEMINI_API_KEY=paired-env-sensitive-fixture');
    const nested = join(config.uploads.dir, 'nested');
    await mkdir(nested);
    await symlink(nested, join(root, 'redirect'), 'dir');
    const envPath = getConfigEnvFilePath(config.configFilePath);
    await symlink('redirect/../user-notes.txt', envPath);
    expect(await readFile(envPath, 'utf8')).toBe('GEMINI_API_KEY=paired-env-sensitive-fixture');

    const manifest = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    );
    const files = await new Bun.Archive(await readFile(output)).files();
    expect(files.has('uploads/user-notes.txt')).toBe(false);
    expect(manifest.exclusions).toContain('uploads/user-notes.txt');
  }
);

it.skipIf(process.platform === 'win32')(
  'excludes a credential left at the legacy atomic write target',
  async () => {
    const { root, config, output } = await fixture();
    const directory = basename(config.uploads.dir);
    const physical = join(root, 'physical');
    await mkdir(join(physical, 'nested'), { recursive: true });
    await mkdir(join(physical, directory));
    await symlink(join(physical, 'nested'), join(root, 'redirect'), 'dir');
    const envPath = getConfigEnvFilePath(config.configFilePath);
    await symlink(`redirect/../${directory}/written.txt`, envPath);
    await writeFile(join(physical, directory, 'written.txt'), 'original read target');
    // Older writers dropped the parent step before expanding redirect.
    await writeFile(
      join(config.uploads.dir, 'written.txt'),
      'GEMINI_API_KEY=legacy-env-sensitive-fixture'
    );
    expect(await readFile(envPath, 'utf8')).toBe('original read target');

    const manifest = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    );
    const files = await new Bun.Archive(await readFile(output)).files();
    expect(files.has('uploads/written.txt')).toBe(false);
    expect(manifest.exclusions).toContain('uploads/written.txt');
  }
);

it('excludes the unsafe file store and orphaned atomic secret writes under a captured root', async () => {
  const { config, output } = await fixture();
  const store = join(config.uploads.dir, 'fallback');
  config.secretStore = { unsafeFileFallbackDir: store };
  await mkdir(store);
  await writeFile(join(store, 'secrets.json'), '{"mango:connector":"fallback-sensitive-fixture"}');
  await writeFile(
    join(store, '.secrets.json.0123456789abcdef.tmp'),
    '{"mango:connector":"orphaned-sensitive-fixture"}'
  );
  await writeFile(join(store, 'ordinary.tmp'), 'a user file');

  const manifest = await captureBackup(
    config,
    { output, checkpoints: true, includeSecrets: false },
    'test'
  );
  const files = await new Bun.Archive(await readFile(output)).files();
  expect(files.has('uploads/fallback/secrets.json')).toBe(false);
  expect(files.has('uploads/fallback/.secrets.json.0123456789abcdef.tmp')).toBe(false);
  expect(manifest.exclusions).toContain('uploads/fallback/.secrets.json.0123456789abcdef.tmp');
  expect(await files.get('uploads/fallback/ordinary.tmp')?.text()).toBe('a user file');
});

it.each(['original archive', 'successor'])(
  'treats publication as committed when abort follows the hard link and preserves the %s',
  async (owner) => {
    const { root, config, output } = await fixture();
    const controller = new AbortController();
    const link = fs.link;
    let publishedDigest = '';
    async function publishThenAbort(
      source: Parameters<typeof link>[0],
      destination: Parameters<typeof link>[1]
    ) {
      await link(source, destination);
      expect(destination).toBe(output);
      publishedDigest = new Bun.CryptoHasher('sha256').update(await readFile(output)).digest('hex');
      if (owner === 'successor') {
        await rm(output);
        await writeFile(output, 'successor output', { flag: 'wx' });
      }
      controller.abort(new Error('fixture abort after publication'));
    }

    const publisher = spyOn(fs, 'link').mockImplementationOnce(publishThenAbort);
    try {
      const result = await captureBackup(
        config,
        { output, checkpoints: true, includeSecrets: false, signal: controller.signal },
        'test'
      ).catch((error: unknown) => error);
      expect(publisher).toHaveBeenCalledTimes(1);
      expect(controller.signal.aborted).toBe(true);
      if (owner === 'successor') {
        expect(
          await Bun.file(output)
            .text()
            .catch(() => 'missing output')
        ).toBe('successor output');
      } else {
        expect(await Bun.file(output).exists()).toBe(true);
        expect(new Bun.CryptoHasher('sha256').update(await readFile(output)).digest('hex')).toBe(
          publishedDigest
        );
      }
      expect(result).toMatchObject({ format: 'mangostudio-backup' });
      expect((await readdir(root)).some((name) => name.startsWith('.mango-backup-'))).toBe(false);
    } finally {
      publisher.mockRestore();
    }
  }
);

it('writes and flushes the archive through one exclusive descriptor', async () => {
  const { config, output } = await fixture();
  const open = fs.open;
  const flagsSeen: number[] = [];
  function recordArchiveOpen(...args: Parameters<typeof open>) {
    const [path, flags] = args;
    if (basename(String(path)) === 'archive.tar.gz') flagsSeen.push(Number(flags));
    return open(...args);
  }

  const opener = spyOn(fs, 'open').mockImplementation(recordArchiveOpen);
  try {
    await captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test');
    expect(flagsSeen).toHaveLength(1);
    // Windows can flush only a descriptor that may write.
    const expected = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
    expect((flagsSeen[0] ?? 0) & expected).toBe(expected);
    expect(await Bun.file(output).exists()).toBe(true);
  } finally {
    opener.mockRestore();
  }
});

it('reports success and releases capture ownership when cleanup fails after publication', async () => {
  const { config, output } = await fixture();
  const remove = fs.rm;
  async function removeStagingThenFail(...args: Parameters<typeof remove>) {
    await remove(...args);
    if (basename(String(args[0])).startsWith('.mango-backup-')) {
      throw new Error('fixture staging cleanup failure');
    }
  }
  const cleanup = spyOn(fs, 'rm').mockImplementation(removeStagingThenFail);
  const warning = spyOn(console, 'warn');
  try {
    const result = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    ).catch((error: unknown) => error);
    const release = await acquireCaptureLock(config.database.path);
    await release();
    expect(await Bun.file(output).exists()).toBe(true);
    expect(result).toMatchObject({ format: 'mangostudio-backup' });
    expect(warning).toHaveBeenCalledWith(
      'Backup archive was published, but capture cleanup failed.',
      expect.any(Error)
    );
  } finally {
    cleanup.mockRestore();
    warning.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')(
  'rejects a source swapped for a FIFO before opening without blocking on it',
  async () => {
    const { config, output } = await fixture();
    const media = join(config.uploads.dir, 'media.txt');
    const open = fs.open;
    let captureFlags: number | undefined;
    async function replaceMediaWithFifo(...args: Parameters<typeof open>) {
      const [path, flags, mode] = args;
      if (path !== media) return open(path, flags, mode);
      await rm(media);
      const fifo = Bun.spawnSync(['mkfifo', media]);
      expect(fifo.exitCode).toBe(0);
      expect((await lstat(media)).isFIFO()).toBe(true);
      captureFlags = Number(flags);
      // Keep the red run bounded even if capture omitted O_NONBLOCK.
      return open(path, captureFlags | constants.O_NONBLOCK, mode);
    }

    const opener = spyOn(fs, 'open').mockImplementation(replaceMediaWithFifo);
    try {
      await expect(
        captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
      ).rejects.toThrow(
        'Backup stopped at "uploads/media.txt": it is not a regular file any more.'
      );
      expect(captureFlags).toBeDefined();
      expect(Number(captureFlags) & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
      expect(await Bun.file(output).exists()).toBe(false);
    } finally {
      opener.mockRestore();
    }
  }
);

it('captures a portable descendant whose name begins with two dots', async () => {
  const { config, output } = await fixture();
  const directory = join(config.uploads.dir, '..archive');
  await mkdir(directory);
  await writeFile(join(directory, '..notes.txt'), 'portable descendant');
  await captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test');
  const files = await new Bun.Archive(await readFile(output)).files();
  expect(await files.get('uploads/..archive/..notes.txt')?.text()).toBe('portable descendant');
});

it('refuses an output inside a root directory whose name begins with two dots', async () => {
  const { config } = await fixture();
  const directory = join(config.uploads.dir, '..archive');
  await mkdir(directory);
  const output = join(directory, 'output.tar.gz');
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow('overlaps');
  expect(await Bun.file(output).exists()).toBe(false);
});

it('refuses equal configured roots before writing an archive', async () => {
  const { config, output } = await fixture();
  config.images.dir = config.uploads.dir;
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow('Configured backup roots overlap: uploads and images');
  expect(await Bun.file(output).exists()).toBe(false);
});

it.skipIf(process.platform === 'win32').each(['root', 'ancestor'])(
  'refuses to publish over the absent %s reached through a directory symlink',
  async (destination) => {
    const { root, config } = await fixture();
    const physical = join(root, 'physical');
    const nested = join(physical, 'nested');
    const physicalParent = join(physical, 'container');
    const alias = join(root, 'alias');
    await mkdir(nested, { recursive: true });
    await mkdir(physicalParent);
    await symlink(nested, join(root, 'redirect'), 'dir');
    await symlink('redirect/../container', alias, 'dir');
    const rootTail = destination === 'root' ? ['missing'] : ['missing', 'uploads'];
    config.uploads.dir = join(alias, ...rootTail);
    const output = join(physicalParent, 'missing');

    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow(/^Backup stopped at "uploads": the data root .* overlaps the archive/);
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.skipIf(process.platform === 'win32')(
  'refuses an absent root under a dangling directory symlink',
  async () => {
    const { root, config, output } = await fixture();
    const alias = join(root, 'dangling');
    await symlink('missing-parent', alias, 'dir');
    config.uploads.dir = join(alias, 'uploads');

    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('Backup cannot resolve a configured path through its ancestor');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.each(['config', 'env', 'secrets'] as const)(
  'refuses publication at the missing managed %s path',
  async (location) => {
    const { root, config } = await fixture();
    const secretDir = join(root, 'file-store');
    await mkdir(secretDir);
    config.secretStore = { unsafeFileFallbackDir: secretDir };
    const outputs = {
      config: config.configFilePath,
      env: getConfigEnvFilePath(config.configFilePath),
      secrets: join(secretDir, 'secrets.json'),
    };
    const output = outputs[location];
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('Backup destination overlaps a managed configuration or secret path');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it('refuses checkpoints nested inside uploads even when checkpoints are omitted', async () => {
  const { config, output } = await fixture();
  config.checkpoints.dir = join(config.uploads.dir, 'nested-checkpoints');
  await mkdir(config.checkpoints.dir);
  await writeFile(join(config.checkpoints.dir, 'private.txt'), 'omitted checkpoint');
  await expect(
    captureBackup(config, { output, checkpoints: false, includeSecrets: false }, 'test')
  ).rejects.toThrow('Configured backup roots overlap: uploads and checkpoints');
  expect(await Bun.file(output).exists()).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'detects root overlap through an intermediate directory symlink',
  async () => {
    const { root, config, output } = await fixture();
    const alias = join(root, 'uploads-alias');
    await symlink(config.uploads.dir, alias, 'dir');
    await mkdir(join(config.uploads.dir, 'nested-images'));
    config.images.dir = join(alias, 'nested-images');
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('Configured backup roots overlap: uploads and images');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.skipIf(process.platform === 'win32')(
  'detects a configured overlap when the nested checkpoint root is absent',
  async () => {
    const { root, config, output } = await fixture();
    const alias = join(root, 'uploads-alias');
    await symlink(config.uploads.dir, alias, 'dir');
    config.checkpoints.dir = join(alias, 'missing', 'checkpoints');
    await expect(
      captureBackup(config, { output, checkpoints: false, includeSecrets: false }, 'test')
    ).rejects.toThrow('Configured backup roots overlap: uploads and checkpoints');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.each(['COM¹', 'lpt².txt', 'COM³.tar.gz'])(
  'refuses the Windows-reserved superscript device name %s',
  (name) => {
    expect(portableBackupName(name)).toBe(false);
    expect(portableBackupName('notes³.txt')).toBe(true);
  }
);

it('rejects an already occupied destination before staging anything', async () => {
  const { config, output } = await fixture();
  await writeFile(output, 'existing archive', { flag: 'wx' });
  const stage = spyOn(fs, 'mkdtemp');
  try {
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('Backup destination already exists');
    expect(stage).not.toHaveBeenCalled();
    expect(await readFile(output, 'utf8')).toBe('existing archive');
  } finally {
    stage.mockRestore();
  }
});

it('names the database that is not there yet', async () => {
  const { config, output } = await capturePaths();

  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow(`there is no database at ${config.database.path}`);
});

it('names the destination folder that is not there', async () => {
  const { config, root } = await fixture();
  const output = join(root, 'no-such-folder', 'backup.tar.gz');

  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow(`Backup destination folder does not exist: ${dirname(output)}`);
});

it('preserves a destination that appears after the early availability check', async () => {
  const { config, output } = await fixture();
  const competingPublisher = {
    afterFilesStaged() {
      return writeFile(output, 'competing archive', { flag: 'wx' });
    },
  };
  await expect(
    captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test',
      competingPublisher
    )
  ).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(output, 'utf8')).toBe('competing archive');
});

/** A disk without hard links, as Linux reports it for exFAT. */
function refuseHardLinks() {
  return spyOn(fs, 'link').mockImplementation((from, to) =>
    Promise.reject(
      Object.assign(new Error(`EPERM: operation not permitted, link '${from}' -> '${to}'`), {
        code: 'EPERM',
      })
    )
  );
}

it('writes the archive to a disk without hard links', async () => {
  const { root, config, output } = await fixture();
  const links = refuseHardLinks();
  try {
    const manifest = await captureBackup(
      config,
      { output, checkpoints: true, includeSecrets: false },
      'test'
    );
    expect(links).toHaveBeenCalledTimes(1);
    await expectVerifiedByTar(output, manifest.files);
    if (process.platform !== 'win32') expect((await lstat(output)).mode & 0o777).toBe(0o600);
    expect((await readdir(root)).filter((name) => name.startsWith('.mango-backup-'))).toEqual([]);
  } finally {
    links.mockRestore();
  }
});

it('preserves a destination that appears late on a disk without hard links', async () => {
  const { config, output } = await fixture();
  const links = refuseHardLinks();
  try {
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test', {
        afterFilesStaged: () => writeFile(output, 'competing archive', { flag: 'wx' }),
      })
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(output, 'utf8')).toBe('competing archive');
  } finally {
    links.mockRestore();
  }
});

it('leaves no file behind when the archive cannot take its name', async () => {
  const { config, output } = await fixture();
  const links = refuseHardLinks();
  const renames = spyOn(fs, 'rename').mockRejectedValueOnce(
    Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
  );
  try {
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toMatchObject({ code: 'EIO' });
    expect(await Bun.file(output).exists()).toBe(false);
  } finally {
    renames.mockRestore();
    links.mockRestore();
  }
});

it('refuses an oversized file before copying and preserves an existing destination', async () => {
  const { root, config, output } = await fixture();
  const large = join(config.uploads.dir, 'large.bin');
  const mebibyte = 1024 * 1024;
  await writeFile(large, '');
  await truncate(large, mebibyte + 1);
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test', {
      limits: { fileBytes: mebibyte },
    })
  ).rejects.toThrow(
    'Backup stopped at "uploads/large.bin": it has 1.0 MiB, over the byte limit of 1.0 MiB per file. Move it out'
  );
  await rm(large);
  await writeFile(output, 'existing archive');
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow();
  expect(await readFile(output, 'utf8')).toBe('existing archive');
  expect((await readdir(root)).some((name) => name.startsWith('.mango-backup'))).toBe(false);
});

it('refuses overlapping output and nonportable names', async () => {
  const { config } = await fixture();
  await expect(
    captureBackup(
      config,
      {
        output: join(config.uploads.dir, 'backup.tar.gz'),
        checkpoints: true,
        includeSecrets: false,
      },
      'test'
    )
  ).rejects.toThrow('overlaps');
  for (const name of ['CON.txt', 'a:b', '../x', 'end.', 'x\\y'])
    expect(portableBackupName(name)).toBe(false);
  expect(portableBackupName('portable-fixture.md')).toBe(true);
});

it('parses explicit privacy flags and rejects unknown arguments', () => {
  expect(parseBackupArgs(['out.tar.gz'])).toEqual({
    output: 'out.tar.gz',
    checkpoints: true,
    includeSecrets: false,
  });
  expect(parseBackupArgs(['out.tar.gz', '--include-secrets', '--no-checkpoints'])).toEqual({
    output: 'out.tar.gz',
    checkpoints: false,
    includeSecrets: true,
  });
  expect(() => parseBackupArgs([])).toThrow('Missing');
  expect(() => parseBackupArgs(['--restore'])).toThrow('Unknown');
});

it('releases process ownership automatically after a crashed lock holder', async () => {
  const { config } = await fixture();
  const modulePath = fileURLToPath(new URL('../../../src/backup/capture-lock.ts', import.meta.url));
  const code = `import { acquireCaptureLock } from ${JSON.stringify(modulePath)};
    await acquireCaptureLock(${JSON.stringify(config.database.path)});
    console.log('locked'); await Bun.stdin.text();`;
  const child = Bun.spawn([process.execPath, '--eval', code], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    const reader = child.stdout.getReader();
    const ready = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('lock holder did not become ready')), 5000);
        timer.unref();
      }),
    ]);
    expect(new TextDecoder().decode(ready.value)).toContain('locked');
    reader.releaseLock();
    await expect(acquireCaptureLock(config.database.path)).rejects.toThrow('already in use');
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
  const release = await acquireCaptureLock(config.database.path);
  await release();
});

it('captures the complete current migrated schema with valid foreign keys', async () => {
  const { config, output } = await capturePaths();
  // Only capture needs a file. Seed it with one snapshot of the real migrated schema.
  const sqlite = new Database(':memory:');
  const db = new Kysely({ dialect: createBunSqliteDialect(sqlite) });
  try {
    const { error } = await new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(allMigrations) },
    }).migrateToLatest();
    if (error) throw error instanceof Error ? error : new Error('Fixture migrations failed.');
    sqlite.exec(`INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES('fixture-user','Fixture','backup-fixture@example.test',0,'2026-01-01','2026-01-01');
      INSERT INTO chats(id,title,createdAt,updatedAt,userId) VALUES('fixture-chat','Retained chat',1,1,'fixture-user');`);
    await writeFile(config.database.path, sqlite.serialize());
  } finally {
    await db.destroy();
  }
  await captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test');
  const files = await new Bun.Archive(await readFile(output)).files();
  const databaseEntry = files.get('database.sqlite');
  if (!databaseEntry) {
    throw new Error(
      `backup archive: expected database.sqlite | received entries: ${[...files.keys()].join(', ')}`
    );
  }
  const snapshot = Database.deserialize(await databaseEntry.arrayBuffer());
  try {
    expect(snapshot.query('SELECT id, title FROM chats').all()).toEqual([
      { id: 'fixture-chat', title: 'Retained chat' },
    ]);
    expect(snapshot.query('SELECT name FROM kysely_migration ORDER BY name').all()).toEqual(
      Object.keys(allMigrations)
        .sort()
        .map((name) => ({ name }))
    );
    expect(snapshot.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(snapshot.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  } finally {
    snapshot.close();
  }
});

it('refuses excessive nesting before publishing a partial archive', async () => {
  const { config, output } = await fixture();
  let directory = config.uploads.dir;
  for (let depth = 0; depth <= CAPTURE_LIMITS.depth; depth++) {
    directory = join(directory, 'nested');
    await mkdir(directory);
  }
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
  ).rejects.toThrow(
    /^Backup stopped at "uploads(?:\/nested)+": it is nested deeper than the depth limit of 32 folders\. Move it/
  );
  expect(await Bun.file(output).exists()).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'checks canonical output and config paths against data roots',
  async () => {
    const { root, config, output } = await fixture();
    await mkdir(join(config.uploads.dir, 'destination'));
    await symlink(join(config.uploads.dir, 'destination'), join(root, 'output-alias'));
    await expect(
      captureBackup(
        config,
        {
          output: join(root, 'output-alias', 'archive.tar.gz'),
          checkpoints: true,
          includeSecrets: false,
        },
        'test'
      )
    ).rejects.toThrow('overlaps');
    await writeFile(join(config.uploads.dir, 'raw-config.toml'), 'auth-sensitive-fixture');
    await symlink(join(config.uploads.dir, 'raw-config.toml'), join(root, 'config-alias'));
    config.configFilePath = join(root, 'config-alias');
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('overlaps');
  }
);

it.skipIf(process.platform === 'win32')(
  'refuses symlinks at configured roots, including dangling ones',
  async () => {
    const { root, config, output } = await fixture();
    const linkedRoot = join(root, 'linked-images');
    await symlink(config.uploads.dir, linkedRoot, 'dir');
    config.images.dir = linkedRoot;
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('symlink');
    expect(await Bun.file(output).exists()).toBe(false);
    await rm(linkedRoot);
    await symlink(join(root, 'absent-directory'), linkedRoot, 'dir');
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('symlink');
  }
);

for (const suffix of ['/', '/.']) {
  it.skipIf(process.platform === 'win32')(
    `refuses configured-root symlinks with a ${JSON.stringify(suffix)} suffix`,
    async () => {
      const { root, config, output } = await fixture();
      const linkedRoot = join(root, 'linked-images');
      await symlink(config.uploads.dir, linkedRoot, 'dir');
      config.images.dir = `${linkedRoot}${suffix}`;
      await expect(
        captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
      ).rejects.toThrow('symlink');
      expect(await Bun.file(output).exists()).toBe(false);
      await rm(linkedRoot);
      await symlink(join(root, 'absent-directory'), linkedRoot, 'dir');
      await expect(
        captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
      ).rejects.toThrow('symlink');
    }
  );
}

it.skipIf(process.platform === 'win32')(
  'refuses parent traversal across an intermediate symlink rather than capturing another root',
  async () => {
    const { root, config, output } = await fixture();
    const lexicalParent = join(root, 'a');
    const physicalParent = join(root, 'b');
    await mkdir(join(lexicalParent, 'images'), { recursive: true });
    await mkdir(join(physicalParent, 'child'), { recursive: true });
    await mkdir(join(physicalParent, 'images'));
    await symlink(join(physicalParent, 'child'), join(lexicalParent, 'link'), 'dir');
    await writeFile(join(physicalParent, 'images', 'sentinel.txt'), 'application reads this root');
    await writeFile(join(lexicalParent, 'images', 'sentinel.txt'), 'wrong lexical root');
    // Keep the parent traversal literal: path.join would erase the scenario.
    config.images.dir = `${lexicalParent}/link/../images`;
    expect(await readFile(`${config.images.dir}/sentinel.txt`, 'utf8')).toBe(
      'application reads this root'
    );
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('parent traversal');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.skipIf(process.platform === 'win32')(
  'checks the physical configuration path without collapsing a symlink and parent traversal',
  async () => {
    const { root, config, output } = await fixture();
    const lexicalParent = join(root, 'a');
    const physicalParent = join(root, 'b');
    await mkdir(lexicalParent);
    await mkdir(join(physicalParent, 'child'), { recursive: true });
    await mkdir(join(physicalParent, 'images'));
    await symlink(join(physicalParent, 'child'), join(lexicalParent, 'link'), 'dir');
    config.images.dir = join(physicalParent, 'images');
    await writeFile(
      join(config.images.dir, 'config.toml'),
      '[auth]\nsecret="config-sensitive-fixture"'
    );
    config.configFilePath = `${lexicalParent}/link/../images/config.toml`;
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('overlaps');
    expect(await Bun.file(output).exists()).toBe(false);
  }
);

it.skipIf(process.platform === 'win32')(
  'publishes to the physical output parent instead of a different lexical directory',
  async () => {
    const { root, config } = await fixture();
    const lexicalParent = join(root, 'a');
    const physicalParent = join(root, 'b');
    await mkdir(lexicalParent);
    await mkdir(join(physicalParent, 'child'), { recursive: true });
    await symlink(join(physicalParent, 'child'), join(lexicalParent, 'link'), 'dir');
    await captureBackup(
      config,
      {
        output: `${lexicalParent}/link/../archive.tar.gz`,
        checkpoints: true,
        includeSecrets: false,
      },
      'test'
    );
    expect(await Bun.file(join(physicalParent, 'archive.tar.gz')).exists()).toBe(true);
    expect(await Bun.file(join(lexicalParent, 'archive.tar.gz')).exists()).toBe(false);
  }
);

it('refuses a database over the limit before copying it', async () => {
  const { root, config, output } = await fixture();
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test', {
      limits: { fileBytes: 4096 },
    })
  ).rejects.toThrow('Backup stopped at "database.sqlite": the database has 0.1 MiB');
  expect((await readdir(root)).some((name) => name.startsWith('.mango-backup'))).toBe(false);
});

it.each([
  {
    limits: { totalBytes: 64 * 1024 },
    message: /for all files\. Move large files.*--no-checkpoints/,
  },
  { limits: { files: 2 }, message: /there are more than 2 files and folders\./ },
])('says which limit stopped it: $limits', async ({ limits, message }) => {
  const { config, output } = await fixture();
  await writeFile(join(config.uploads.dir, 'big.bin'), new Uint8Array(64 * 1024));
  await writeFile(join(config.uploads.dir, 'second.bin'), 'second');
  await expect(
    captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test', { limits })
  ).rejects.toThrow(message);
  expect(await Bun.file(output).exists()).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'refuses a substituted archive symlink without changing its target permissions',
  async () => {
    const { root, config, output } = await fixture();
    const target = join(root, 'outside-staging.txt');
    await writeFile(target, 'this is not an archive', { mode: 0o644 });
    await using targetFile = await fs.open(target, 'r');
    const originalMode = (await targetFile.stat()).mode & 0o777;
    const substituteArchive = {
      async afterFilesStaged() {
        const staging = (await readdir(root)).find((name) =>
          /^\.mango-backup-(?!database-)/.test(name)
        );
        const archive = join(root, staging as string, 'archive.tar.gz');
        await rm(archive);
        await symlink(target, archive);
      },
    };
    await expect(
      captureBackup(
        config,
        { output, checkpoints: true, includeSecrets: false },
        'test',
        substituteArchive
      )
    ).rejects.toThrow(/Backup archive .* was replaced while it was written/);
    expect(await Bun.file(output).exists()).toBe(false);
    expect((await targetFile.stat()).mode & 0o777).toBe(originalMode);
    expect(await targetFile.readFile('utf8')).toBe('this is not an archive');
  }
);

it('stops when a file changes size while it is read', async () => {
  const { config, output } = await fixture();
  const media = join(config.uploads.dir, 'media.txt');
  const open = fs.open;
  async function growBeforeOpen(...args: Parameters<typeof open>) {
    if (args[0] === media) await writeFile(media, 'media fixture that grew');
    return open(...args);
  }
  const opener = spyOn(fs, 'open').mockImplementation(growBeforeOpen);
  try {
    await expect(
      captureBackup(config, { output, checkpoints: true, includeSecrets: false }, 'test')
    ).rejects.toThrow('Backup stopped at "uploads/media.txt": its size changed during capture.');
  } finally {
    opener.mockRestore();
  }
});

it('captures files and a database over the old limits, with long and non-ASCII names', async () => {
  const { config, db, output } = await fixture();
  // Over the 32 MiB per file and 128 MiB in total that earlier versions allowed.
  db.exec('CREATE TABLE user(id TEXT, bytes BLOB)');
  db.query('INSERT INTO user VALUES (?, zeroblob(?))').run('large', 33 * 1024 * 1024);
  const longName = `${'long-folder-name-'.repeat(6)}/${'é'.repeat(60)}.bin`;
  await mkdir(join(config.uploads.dir, longName.split('/')[0] as string));
  await writeFile(join(config.uploads.dir, longName), 'long name');
  const big = new Uint8Array(33 * 1024 * 1024);
  for (let index = 0; index < big.length; index += 4096) big[index] = index % 251;
  for (const name of ['a.bin', 'b.bin', 'c.bin']) {
    await writeFile(join(config.uploads.dir, name), big);
  }

  const manifest = await captureBackup(
    config,
    { output, checkpoints: true, includeSecrets: false },
    'test'
  );

  expect(manifest.files.map(({ path }) => path)).toContain(`uploads/${longName}`);
  expect(manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0)).toBeGreaterThan(
    128 * 1024 * 1024
  );
  await expectVerifiedByTar(output, manifest.files);
  // Hashing, compressing and unpacking 132 MiB took over 15 s on a Windows runner.
}, 60_000);

it('keeps skills and agents that are named like a runtime folder', async () => {
  const { config, output } = await fixture();
  const names = ['audit', 'cache', 'log', 'logs', 'run', 'mine'];
  for (const name of names) {
    await mkdir(join(config.skills.dir, name), { recursive: true });
    await writeFile(join(config.skills.dir, name, 'SKILL.md'), `skill ${name}`);
  }
  await mkdir(join(config.agents.dir, 'audit'), { recursive: true });
  await writeFile(join(config.agents.dir, 'audit', 'AGENT.md'), 'agent audit');

  const manifest = await captureBackup(
    config,
    { output, checkpoints: false, includeSecrets: false },
    'test'
  );

  const captured = manifest.files.map((file) => file.path);
  expect(captured.filter((path) => path.startsWith('skills/'))).toEqual(
    [...names].sort().map((name) => `skills/${name}/SKILL.md`)
  );
  expect(captured).toContain('agents/audit/AGENT.md');
});

it('still skips secret names among skills, and runtime folders anywhere else', async () => {
  const { config, output } = await fixture();
  const skipped = [
    [config.skills.dir, 'secrets'],
    [config.skills.dir, '.git'],
    [join(config.skills.dir, 'mine'), 'cache'],
    [config.uploads.dir, 'logs'],
  ] as const;
  for (const [parent, name] of skipped) {
    await mkdir(join(parent, name), { recursive: true });
    await writeFile(join(parent, name, 'file.txt'), 'left out');
  }

  const manifest = await captureBackup(
    config,
    { output, checkpoints: false, includeSecrets: false },
    'test'
  );

  const expected = [
    'uploads/.env',
    'uploads/logs',
    'skills/.git',
    'skills/mine/cache',
    'skills/secrets',
  ];
  expect(manifest.files.filter((file) => file.path.endsWith('/file.txt'))).toEqual([]);
  expect(skippedPathLines(manifest.exclusions)).toEqual([
    'Left out of the archive (5):',
    ...expected.map((path) => `  "${path}"`),
  ]);
});

it('prints no skipped paths when there are none, and shortens a long list', () => {
  expect(skippedPathLines([])).toEqual([]);
  const lines = skippedPathLines(Array.from({ length: 23 }, (_, index) => `skills/a${index}/.env`));
  expect(lines).toHaveLength(22);
  expect(lines.at(-1)).toBe("  and 3 more, listed in the archive's manifest.json");
});

it.skipIf(process.platform === 'win32')(
  'unpacks the scripts of a skill as executable, and only those',
  async () => {
    const { config, output } = await fixture();
    const skill = join(config.skills.dir, 'gh');
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), 'body', { mode: 0o644 });
    await writeFile(join(skill, 'run.sh'), '#!/bin/sh', { mode: 0o755 });

    const manifest = await captureBackup(
      config,
      { output, checkpoints: false, includeSecrets: false },
      '1.0.0'
    );

    const unpacked = await expectVerifiedByTar(output, manifest.files);
    const mode = async (path: string) =>
      ((await lstat(join(unpacked, path))).mode & 0o777).toString(8);
    expect({
      'run.sh': await mode('skills/gh/run.sh'),
      'SKILL.md': await mode('skills/gh/SKILL.md'),
    }).toEqual({ 'run.sh': '700', 'SKILL.md': '600' });
  }
);
