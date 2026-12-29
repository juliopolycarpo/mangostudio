import { Database } from 'bun:sqlite';
import { constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

import {
  BACKUP_LIMITS,
  type BackupManifest,
  BackupManifestSchema,
  type BackupSkipReason,
} from '@mangostudio/shared/backup';
import Value from 'typebox/value';

import { getConfigEnvFilePath, type MangoConfig } from '../lib/config';
import { resolveLegacyAtomicWritePath } from '../lib/path-containment';
import { type ArchiveMember, writeArchive } from './archive-writer';
import { acquireCaptureLock } from './capture-lock';
import { BACKUP_EXCLUSIONS, redactBackupDatabase } from './privacy';
import { protectStaging } from './private-staging';

export const CAPTURE_LIMITS = BACKUP_LIMITS;

const READ_CHUNK_BYTES = 256 * 1024;

export interface CaptureOptions {
  output: string;
  checkpoints: boolean;
  includeSecrets: boolean;
  signal?: AbortSignal;
}

interface Root {
  id: string;
  source: string;
}

/** Resolve only application-owned data, never a whole home or runtime installation. */
export function backupRoots(config: MangoConfig, checkpoints: boolean): Root[] {
  return [
    { id: 'uploads', source: config.uploads.dir },
    { id: 'images', source: config.images.dir },
    { id: 'tool-images', source: config.toolImages.dir },
    { id: 'agents', source: config.agents.dir },
    { id: 'skills', source: config.skills.dir },
    ...(checkpoints ? [{ id: 'checkpoints', source: config.checkpoints.dir }] : []),
  ];
}

/**
 * What the user writes beside `config.toml`: slash commands and the global instructions. Nobody
 * configures these places, and dotfile managers link them, so a link here is left out and named
 * like any other instead of stopping the capture.
 */
async function personalRoots(config: MangoConfig): Promise<(Root & { present: boolean })[]> {
  const home = dirname(resolve(config.configFilePath));
  const physicalHome = (await realpathIfPresent(home)) ?? home;
  return Promise.all(
    ['commands', 'AGENTS.md'].map(async (id) => {
      const source = join(physicalHome, id);
      try {
        await lstat(source);
        return { id, source, present: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { id, source, present: false };
        throw unreadable(id, error);
      }
    })
  );
}

/**
 * A capture that has to stop at one entry: where it is, what is wrong and what to do about it.
 * `path` is the name the entry would have in the archive, so it starts with the root ID.
 */
function refusal(path: string, problem: string, action: string): Error {
  // Quoted: a file name may hold control characters.
  return new Error(`Backup stopped at ${JSON.stringify(path)}: ${problem} ${action}`);
}

const LEAVE_OUT_CHECKPOINTS =
  'Checkpoints usually take the most space; --no-checkpoints leaves them out.';

function describeBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function overFileLimit(path: string, bytes: number, limit: number): Error {
  return refusal(
    path,
    `it has ${describeBytes(bytes)}, over the byte limit of ${describeBytes(limit)} per file.`,
    'Move it out of the folder and run the backup again.'
  );
}

function overDatabaseLimit(bytes: number, limit: number): Error {
  return refusal(
    'database.sqlite',
    `the database has ${describeBytes(bytes)}, over the byte limit of ${describeBytes(limit)} per file.`,
    'Copy the database file by hand while the Hub is stopped.'
  );
}

function overTotalLimit(path: string, limit: number): Error {
  return refusal(
    path,
    `the archive would pass the byte limit of ${describeBytes(limit)} for all files.`,
    `Move large files out of the folders and run the backup again. ${LEAVE_OUT_CHECKPOINTS}`
  );
}

function overCountLimit(path: string, limit: number): Error {
  return refusal(
    path,
    `there are more than ${limit} files and folders.`,
    `Move some out and run the backup again. ${LEAVE_OUT_CHECKPOINTS}`
  );
}

const STOP_WRITERS = 'Stop the programs that write there and run the backup again.';

const FREE_SPACE = 'Free some space where the archive is written, or choose another folder.';

/** Turns a raw filesystem error into a refusal that names the archive path. */
function unreadable(path: string, error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code !== 'string') return error;
  if (code === 'ENOENT') return refusal(path, 'it disappeared during the backup.', STOP_WRITERS);
  if (code === 'ENOSPC') return refusal(path, 'the disk is full.', FREE_SPACE);
  if (code === 'EACCES' || code === 'EPERM')
    return refusal(
      path,
      `it cannot be read (${code}).`,
      'Give your user access to it, or move it.'
    );
  return error;
}

function check(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}
function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function realpathIfPresent(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Resolve a present path or walk up to its first physically present ancestor. */
async function physicalBackupLocation(source: string): Promise<string> {
  const missing: string[] = [];
  let ancestor = source;
  for (;;) {
    const physical = await realpathIfPresent(ancestor);
    if (physical) return join(physical, ...missing.reverse());

    const entry = await lstat(ancestor).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    const parent = dirname(ancestor);
    if (entry || parent === ancestor) {
      throw new Error(
        `Backup cannot resolve a configured path through its ancestor: ${source} goes through ${ancestor}, a link that leads nowhere. Fix or remove that link.`
      );
    }
    missing.push(basename(ancestor));
    ancestor = parent;
  }
}

/** Refuse names that cannot round-trip safely on every supported platform. */
export function portableBackupName(name: string): boolean {
  return (
    name.length > 0 &&
    !/[\\\\/:*?"<>|]/u.test(name) &&
    Array.from(name).every((char) => char.charCodeAt(0) >= 0x20) &&
    !/[. ]$/u.test(name) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name) &&
    name !== '.' &&
    name !== '..'
  );
}

/** Folders a runtime writes for itself. They are also plausible names for a skill. */
const RUNTIME_FOLDER_NAME = /^(?:logs?|cache|audit|run)$/iu;

/** Roots whose top-level entries are named by the user, one per skill, agent or command. */
const USER_NAMED_ROOTS: ReadonlySet<string> = new Set(['skills', 'agents', 'commands']);

/** Whether the walk skips `name`, found directly in the archive folder `parent`. */
function excludedName(name: string, parent: string): boolean {
  // safe-file stages writes beside the destination as .<basename>.<16 hex>.tmp.
  if (/^\..+\.[0-9a-f]{16}\.tmp$/iu.test(name)) return true;
  if (RUNTIME_FOLDER_NAME.test(name)) return !USER_NAMED_ROOTS.has(parent);
  return /^(?:\.env(?:\..*)?|\.?credentials(?:\..*)?|tokens?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|auth\.json|.*\.(?:key|pem|p12|pfx)|node_modules|\.git)$/iu.test(
    name
  );
}

/**
 * Reads a regular file in chunks and requires the size the walk saw, because the archive names
 * a member's size before its bytes. `onChunk` sees every chunk, for the hash.
 */
async function* readFileOfSize(
  source: string,
  archivePath: string,
  size: number,
  onChunk: (chunk: Uint8Array) => void,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  // A regular file from the walk may be replaced by a FIFO before open.
  const input = await open(
    source,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const metadata = await input.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw refusal(archivePath, 'it is not a regular file any more.', STOP_WRITERS);
    }
    let total = 0;
    for (;;) {
      check(signal);
      // A new buffer per read: the compressor still holds the previous one.
      const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
      total += bytesRead;
      if (total > size || (bytesRead === 0 && total < size)) {
        throw refusal(archivePath, 'its size changed during capture.', STOP_WRITERS);
      }
      if (bytesRead === 0) return;
      const chunk = buffer.subarray(0, bytesRead);
      onChunk(chunk);
      yield chunk;
    }
  } finally {
    await input.close();
  }
}

/** Removes every directory, also when an earlier one fails, and then reports the first failure. */
async function removeDirectories(directories: ReadonlyArray<string | undefined>): Promise<void> {
  const removals = await Promise.allSettled(
    directories.flatMap((directory) =>
      directory ? [rm(directory, { recursive: true, force: true })] : []
    )
  );
  const failed = removals.find((removal) => removal.status === 'rejected');
  if (failed) throw failed.reason;
}

const DATABASE_STAGING_PREFIX = '.mango-backup-database-';

/**
 * A private folder beside the live database. The first copy still holds every credential, so it
 * never goes to the folder of the archive, which can be a synced folder or a removable drive.
 *
 * Also removes what a capture that crashed left here. The caller holds the capture lock, so no
 * other capture of this database is running.
 */
async function createDatabaseStaging(databasePath: string): Promise<string> {
  const directory = dirname(databasePath);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(DATABASE_STAGING_PREFIX)) continue;
    await rm(join(directory, name), { recursive: true, force: true });
  }
  const staging = await mkdtemp(join(directory, DATABASE_STAGING_PREFIX));
  try {
    await protectStaging(staging);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return staging;
}

/**
 * Writes the redacted database to `<staging>/database.sqlite`. Every step works on files, so a
 * large database needs disk space and not memory.
 */
async function stageDatabase(
  databasePath: string,
  staging: string,
  checkpoints: boolean
): Promise<string> {
  const rawPath = join(staging, 'database-unredacted.sqlite');
  const redactedPath = join(staging, 'database.sqlite');
  // SQLite creates both files: the one macOS ships refuses even an empty target. Until
  // they get their mode, the staging folder keeps other accounts out.
  try {
    // A second connection: the one that holds the write reservation is inside a transaction,
    // where SQLite refuses VACUUM. The copy includes the committed write-ahead log.
    const reader = new Database(databasePath, { create: false });
    try {
      reader.query('VACUUM INTO ?').run(rawPath);
    } finally {
      reader.close();
    }
    await chmod(rawPath, 0o600);
    const raw = new Database(rawPath, { create: false });
    try {
      // This file is thrown away whatever happens, so it needs neither a journal nor a sync.
      raw.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;');
      redactBackupDatabase(raw, checkpoints);
      // Copies live rows only, which leaves the deleted credential bytes behind.
      raw.query('VACUUM INTO ?').run(redactedPath);
    } finally {
      raw.close();
    }
    await chmod(redactedPath, 0o600);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'SQLITE_FULL') {
      throw refusal('database.sqlite', 'the disk is full.', FREE_SPACE);
    }
    throw error;
  }
  await rm(rawPath);
  return redactedPath;
}

/**
 * Gives the finished archive its name, and never replaces a file that has it. Staging is in the
 * same directory, so both names are on one filesystem.
 *
 * exFAT and some network shares have no hard links, and each system reports that with another
 * code. There, an exclusive create takes the name and a rename replaces that empty file.
 */
async function publishArchive(archivePath: string, output: string): Promise<void> {
  try {
    await link(archivePath, output);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
  }
  await (await open(output, 'wx', 0o600)).close();
  try {
    await rename(archivePath, output);
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
}

function encodeManifest(manifest: BackupManifest): Uint8Array {
  if (!Value.Check(BackupManifestSchema, manifest)) {
    const [invalid] = Value.Errors(BackupManifestSchema, manifest);
    throw new Error(
      `Invalid backup manifest at ${invalid?.instancePath ?? '/'}: ${invalid?.message ?? 'unknown shape'}. This is a bug in MangoStudio; please report it.`
    );
  }
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/**
 * Capture a stopped Hub's configured roots. The caller must also refuse a live
 * pre-lock Hub. External editors/runtimes must be stopped by the operator.
 */
export async function captureBackup(
  config: MangoConfig,
  options: CaptureOptions,
  version: string,
  hooks: {
    /** Runs once every file is in the archive, before the check for changes. */
    afterFilesStaged?: () => Promise<void>;
    limits?: Partial<Record<keyof typeof BACKUP_LIMITS, number>>;
  } = {}
): Promise<BackupManifest> {
  const limits = { ...CAPTURE_LIMITS, ...hooks.limits };
  check(options.signal);
  if (config.database.path === ':memory:') throw new Error('Backup requires a persisted database.');
  // Consult the filesystem before simplifying these selectors: lexical '..'
  // removal across a symlink can change the output parent or hide a config
  // file actually inside a data root from the overlap/privacy guard.
  const outputFolder = await realpathIfPresent(dirname(options.output));
  if (!outputFolder) {
    throw new Error(
      `Backup destination folder does not exist: ${resolve(dirname(options.output))}. Create it or choose another path.`
    );
  }
  const output = join(outputFolder, basename(options.output));
  const occupied = await lstat(output).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (occupied) {
    throw Object.assign(
      new Error(`Backup destination already exists: ${output}. Choose another name or move it.`),
      { code: 'EEXIST' }
    );
  }
  const environmentFile = getConfigEnvFilePath(config.configFilePath);
  const fallbackDir = config.secretStore.unsafeFileFallbackDir.trim();
  const configuredPaths = [
    config.configFilePath,
    environmentFile,
    ...(fallbackDir ? [join(fallbackDir, 'secrets.json')] : []),
  ];
  const configurationPath = await physicalBackupLocation(config.configFilePath);
  const managedPaths = new Set([
    configurationPath,
    ...(await Promise.all(configuredPaths.slice(1).map(physicalBackupLocation))),
    // Older atomic writes may have left credentials at lexically resolved
    // destinations that differ from the current filesystem paths.
    ...configuredPaths.map(resolveLegacyAtomicWritePath),
  ]);
  if ([...managedPaths].some((path) => inside(output, path))) {
    throw new Error(
      `Backup destination overlaps a managed configuration or secret path: ${output}. Choose another path.`
    );
  }
  const databasePath = await realpathIfPresent(config.database.path);
  if (!databasePath) {
    throw new Error(
      `Nothing to back up: there is no database at ${config.database.path}. Start the Hub once to create it, or correct the database path it is configured with.`
    );
  }
  const configuredRoots = await Promise.all(
    backupRoots(config, true).map(async (root) => {
      // Collapsing '..' across an earlier symlink can select a different
      // directory from the one the application reads. Refuse that ambiguity.
      const components =
        process.platform === 'win32' ? root.source.split(/[\\/]/u) : root.source.split('/');
      if (components.includes('..')) {
        throw refusal(
          root.id,
          `the configured folder ${root.source} contains parent traversal ('..').`,
          "Configure the folder without '..'."
        );
      }
      // Remove lexical trailing separators/dot components before lstat: both
      // "link/" and "link/." otherwise follow the final symlink on POSIX.
      const source = resolve(root.source);
      try {
        // Inspect the configured directory entry before canonicalizing it:
        // realpath alone would hide both live and dangling root symlinks.
        const entry = await lstat(source);
        if (entry.isSymbolicLink()) {
          throw refusal(
            root.id,
            `the configured folder ${source} is a symlink.`,
            'Configure the folder it points to.'
          );
        }
        if (!entry.isDirectory()) {
          throw refusal(
            root.id,
            `the configured folder ${source} is not a directory.`,
            'Configure a directory, or move the file away.'
          );
        }
        return { ...root, source: await realpath(source), present: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { ...root, source, present: false };
        throw unreadable(root.id, error);
      }
    })
  );
  const locations = await Promise.all(
    configuredRoots.map(async (root) => ({
      id: root.id,
      path: root.present ? root.source : await physicalBackupLocation(root.source),
    }))
  );
  for (const [index, root] of locations.entries()) {
    const overlap = locations
      .slice(0, index)
      .find((other) => inside(root.path, other.path) || inside(other.path, root.path));
    if (overlap) {
      throw new Error(
        `Configured backup roots overlap: ${overlap.id} and ${root.id}. Configure separate folders: ${overlap.path} and ${root.path}.`
      );
    }
    if (
      inside(root.path, output) ||
      inside(output, root.path) ||
      inside(root.path, databasePath) ||
      inside(root.path, configurationPath)
    ) {
      throw refusal(
        root.id,
        `the data root ${root.path} overlaps the archive, the database or the configuration file.`,
        'Write the archive to another folder, or configure the folder elsewhere.'
      );
    }
  }
  const resolvedRoots = [
    ...configuredRoots.filter((root) => options.checkpoints || root.id !== 'checkpoints'),
    ...(await personalRoots(config)),
  ];
  const release = await acquireCaptureLock(databasePath);
  let staging: string | undefined;
  let databaseStaging: string | undefined;
  let source: Database | undefined;
  let published = false;
  let entriesSeen = 0;
  try {
    check(options.signal);
    staging = await mkdtemp(join(dirname(output), '.mango-backup-'));
    await protectStaging(staging);
    databaseStaging = await createDatabaseStaging(databasePath);
    source = new Database(databasePath, { create: false });
    source.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    const pages = source.query('PRAGMA page_count').get() as { page_count: number };
    const pageSize = source.query('PRAGMA page_size').get() as { page_size: number };
    const databaseBytes = pages.page_count * pageSize.page_size;
    if (databaseBytes > limits.fileBytes) throw overDatabaseLimit(databaseBytes, limits.fileBytes);
    // The reservation keeps a concurrent writer from changing the referenced media rows.
    const stagedDatabase = await stageDatabase(databasePath, databaseStaging, options.checkpoints);
    const manifest: BackupManifest = {
      format: 'mangostudio-backup',
      schemaVersion: 1,
      compression: 'gzip',
      createdAt: new Date().toISOString(),
      applicationVersion: version,
      consistency: 'stopped-hub-with-database-write-reservation',
      checkpoints: options.checkpoints,
      portableSecrets: options.includeSecrets ? ['hub-auth-secret'] : [],
      exclusions: [...BACKUP_EXCLUSIONS],
      skipped: [],
      roots: resolvedRoots,
      files: [],
    };
    const skip = (path: string, reason: BackupSkipReason) =>
      manifest.skipped?.push({ path, reason });
    let totalBytes = 0;
    /** What each captured file and folder looked like, by its name in the archive. */
    const fingerprints = new Map<string, { source: string; seen: string }>();
    const fingerprint = async (path: string) => {
      const value = await lstat(path, { bigint: true });
      return `${value.dev}:${value.ino}:${value.mode}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
    };
    /** Adds one file to the manifest while the archive reads it. */
    const member = (
      name: string,
      path: string,
      size: number,
      executable = false
    ): ArchiveMember => {
      check(options.signal);
      if (size > limits.fileBytes) throw overFileLimit(name, size, limits.fileBytes);
      if (totalBytes + size > limits.totalBytes) throw overTotalLimit(name, limits.totalBytes);
      if (manifest.files.length >= limits.files) throw overCountLimit(name, limits.files);
      totalBytes += size;
      async function* hashedContent(): AsyncGenerator<Uint8Array> {
        const hash = new Bun.CryptoHasher('sha256');
        try {
          yield* readFileOfSize(path, name, size, (chunk) => hash.update(chunk), options.signal);
        } catch (error) {
          throw unreadable(name, error);
        }
        manifest.files.push({ path: name, sizeBytes: size, sha256: hash.digest('hex') });
      }
      return { name, size, executable, content: hashedContent() };
    };
    const walk = async function* (
      root: string,
      path: string,
      prefix: string,
      depth: number
    ): AsyncGenerator<ArchiveMember> {
      check(options.signal);
      if (depth > limits.depth) {
        throw refusal(
          prefix,
          `it is nested deeper than the depth limit of ${limits.depth} folders.`,
          'Move it closer to the top folder and run the backup again.'
        );
      }
      const meta = await lstat(path);
      if (!meta.isDirectory() && !meta.isFile()) {
        skip(prefix, meta.isSymbolicLink() ? 'symlink' : 'special-file');
        return;
      }
      const canonicalPath = await realpath(path);
      if (!inside(root, canonicalPath)) {
        throw refusal(prefix, 'it moved out of its folder during the backup.', STOP_WRITERS);
      }
      if (meta.isFile() && managedPaths.has(canonicalPath)) {
        manifest.exclusions.push(prefix);
        return;
      }
      // Another name of the file may be a secret this capture leaves out.
      if (meta.isFile() && meta.nlink !== 1) {
        skip(prefix, 'hard-link');
        return;
      }
      fingerprints.set(prefix, { source: path, seen: await fingerprint(path) });
      if (meta.isFile()) {
        // Windows has no execute bit; Node derives one there from the file name.
        const executable = process.platform !== 'win32' && (meta.mode & 0o100) !== 0;
        yield member(prefix, path, meta.size, executable);
        return;
      }
      const names: string[] = [];
      const directory = await opendir(path);
      for await (const entry of directory) {
        if (++entriesSeen > limits.files) throw overCountLimit(prefix, limits.files);
        names.push(entry.name);
      }
      const folded = new Set<string>();
      for (const name of names.sort()) {
        if (excludedName(name, prefix)) {
          manifest.exclusions.push(`${prefix}/${name}`);
          continue;
        }
        const key = name.normalize('NFC').toLowerCase();
        const child = `${prefix}/${name}`;
        if (!portableBackupName(name) || folded.has(key)) {
          skip(child, folded.has(key) ? 'name-collision' : 'unsupported-name');
          continue;
        }
        folded.add(key);
        try {
          yield* walk(root, join(path, name), child, depth + 1);
        } catch (error) {
          throw unreadable(child, error);
        }
      }
    };
    /** Every member in archive order. The manifest is last, because it holds their hashes. */
    const archiveMembers = async function* (): AsyncGenerator<ArchiveMember> {
      yield member('database.sqlite', stagedDatabase, (await stat(stagedDatabase)).size);
      // Reconstruct a portable configuration; raw config and .env are never copied.
      const configPath = join(staging as string, 'config.json');
      const configText = JSON.stringify({
        schemaVersion: 1,
        compression: 'gzip',
        roots: Object.fromEntries(resolvedRoots.map((root) => [root.id, root.id])),
        ...(options.includeSecrets && { auth: { secret: config.auth.secret } }),
      });
      await writeFile(configPath, configText, { mode: 0o600 });
      yield member('config.json', configPath, Buffer.byteLength(configText));
      for (const root of resolvedRoots) {
        if (!root.present) continue;
        try {
          yield* walk(root.source, root.source, root.id, 0);
        } catch (error) {
          throw unreadable(root.id, error);
        }
      }
      await hooks.afterFilesStaged?.();
      await assertUnchanged();
      const manifestBytes = encodeManifest(manifest);
      if (totalBytes + manifestBytes.byteLength > limits.totalBytes) {
        throw overTotalLimit('manifest.json', limits.totalBytes);
      }
      check(options.signal);
      yield {
        name: 'manifest.json',
        size: manifestBytes.byteLength,
        content: Readable.from([manifestBytes]),
      };
    };
    /** Fails the entire capture if any observed file or directory changed or disappeared. */
    const assertUnchanged = async () => {
      for (const root of resolvedRoots.filter((root) => !root.present)) {
        try {
          await lstat(root.source);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        throw refusal(root.id, 'the folder appeared: it changed during capture.', STOP_WRITERS);
      }
      for (const [name, { source: path, seen }] of fingerprints) {
        check(options.signal);
        const now = await fingerprint(path).catch((error: unknown) => {
          throw unreadable(name, error);
        });
        if (now !== seen) throw refusal(name, 'it changed during capture.', STOP_WRITERS);
      }
    };
    const archivePath = join(staging, 'archive.tar.gz');
    try {
      await writeArchive(archivePath, archiveMembers(), new Date(manifest.createdAt));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error;
      throw refusal(basename(output), 'the disk is full.', FREE_SPACE);
    }
    // Once this succeeds, the archive is complete and belongs to its caller.
    check(options.signal);
    await publishArchive(archivePath, output);
    published = true;
    return manifest;
  } finally {
    const cleanup = async () => {
      try {
        source?.close();
      } finally {
        try {
          await removeDirectories([databaseStaging, staging]);
        } finally {
          await release();
        }
      }
    };
    if (published) {
      await cleanup().catch((error: unknown) => {
        console.warn('Backup archive was published, but capture cleanup failed.', error);
      });
    } else {
      await cleanup();
    }
  }
}
