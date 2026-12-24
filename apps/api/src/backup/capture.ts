import { Database } from 'bun:sqlite';
import { constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  BACKUP_LIMITS,
  type BackupManifest,
  BackupManifestSchema,
  type BackupSkipReason,
} from '@mangostudio/shared/backup';
import Value from 'typebox/value';

import { getConfigEnvFilePath, type MangoConfig } from '../lib/config';
import { resolveLegacyAtomicWritePath } from '../lib/path-containment';
import { acquireCaptureLock } from './capture-lock';
import { BACKUP_EXCLUSIONS, redactBackupDatabase } from './privacy';
import { protectStaging } from './private-staging';

export const CAPTURE_LIMITS = BACKUP_LIMITS;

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

function overFileLimit(path: string, bytes: number): Error {
  return refusal(
    path,
    `it has ${describeBytes(bytes)}, over the byte limit of ${describeBytes(CAPTURE_LIMITS.fileBytes)} per file.`,
    'Move it out of the folder and run the backup again.'
  );
}

function overDatabaseLimit(bytes: number): Error {
  return refusal(
    'database.sqlite',
    `the database has ${describeBytes(bytes)}, over the byte limit of ${describeBytes(CAPTURE_LIMITS.fileBytes)} per file.`,
    'Copy the database file by hand while the Hub is stopped.'
  );
}

function overTotalLimit(path: string): Error {
  return refusal(
    path,
    `the archive would pass the byte limit of ${describeBytes(CAPTURE_LIMITS.totalBytes)} for all files.`,
    `Move large files out of the folders and run the backup again. ${LEAVE_OUT_CHECKPOINTS}`
  );
}

function overCountLimit(path: string): Error {
  return refusal(
    path,
    `there are more than ${CAPTURE_LIMITS.files} files and folders.`,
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

/** Roots whose top-level entries are named by the user, one per skill or agent. */
const USER_NAMED_ROOTS: ReadonlySet<string> = new Set(['skills', 'agents']);

/** Whether the walk skips `name`, found directly in the archive folder `parent`. */
function excludedName(name: string, parent: string): boolean {
  // safe-file stages writes beside the destination as .<basename>.<16 hex>.tmp.
  if (/^\..+\.[0-9a-f]{16}\.tmp$/iu.test(name)) return true;
  if (RUNTIME_FOLDER_NAME.test(name)) return !USER_NAMED_ROOTS.has(parent);
  return /^(?:\.env(?:\..*)?|\.?credentials(?:\..*)?|tokens?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|auth\.json|.*\.(?:key|pem|p12|pfx)|node_modules|\.git)$/iu.test(
    name
  );
}

/** Copy with bounded reads so a growing source cannot exhaust staging. */
async function copyBounded(
  source: string,
  destination: string,
  archivePath: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<void> {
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
    const output = await open(destination, 'wx', 0o600);
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let total = 0;
      for (;;) {
        check(signal);
        const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes)
          throw refusal(
            archivePath,
            'it grew over the byte limit during the backup.',
            STOP_WRITERS
          );
        let written = 0;
        while (written < bytesRead) {
          check(signal);
          const { bytesWritten } = await output.write(
            buffer,
            written,
            bytesRead - written,
            total - bytesRead + written
          );
          if (bytesWritten <= 0)
            throw refusal(archivePath, 'its copy could not be written.', FREE_SPACE);
          written += bytesWritten;
        }
      }
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

/**
 * Capture a stopped Hub's configured roots. The caller must also refuse a live
 * pre-lock Hub. External editors/runtimes must be stopped by the operator.
 */
export async function captureBackup(
  config: MangoConfig,
  options: CaptureOptions,
  version: string,
  hooks: { afterFilesStaged?: () => Promise<void> } = {}
): Promise<BackupManifest> {
  check(options.signal);
  if (config.database.path === ':memory:') throw new Error('Backup requires a persisted database.');
  // Consult the filesystem before simplifying these selectors: lexical '..'
  // removal across a symlink can change the output parent or hide a config
  // file actually inside a data root from the overlap/privacy guard.
  const output = join(await realpath(dirname(options.output)), basename(options.output));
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
  const databasePath = await realpath(config.database.path);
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
  const resolvedRoots = configuredRoots.filter(
    (root) => options.checkpoints || root.id !== 'checkpoints'
  );
  const release = await acquireCaptureLock(databasePath);
  let staging: string | undefined;
  let source: Database | undefined;
  let published = false;
  let entriesSeen = 0;
  try {
    check(options.signal);
    staging = await mkdtemp(join(dirname(output), '.mango-backup-'));
    await protectStaging(staging);
    if ((await stat(databasePath)).size > CAPTURE_LIMITS.fileBytes)
      throw overDatabaseLimit((await stat(databasePath)).size);
    source = new Database(databasePath, { create: false });
    source.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    const pages = source.query('PRAGMA page_count').get() as { page_count: number };
    const pageSize = source.query('PRAGMA page_size').get() as { page_size: number };
    if (pages.page_count * pageSize.page_size > CAPTURE_LIMITS.fileBytes) {
      throw overDatabaseLimit(pages.page_count * pageSize.page_size);
    }
    // serialize() includes the committed WAL state while the write reservation
    // prevents a concurrent DB writer from changing referenced media rows.
    const serialized = source.serialize();
    if (serialized.byteLength > CAPTURE_LIMITS.fileBytes) {
      throw overDatabaseLimit(serialized.byteLength);
    }
    // sqlite3_deserialize cannot reopen an in-memory WAL database. The bytes
    // already contain committed WAL pages; reset only this private image's
    // read/write format header to rollback mode (SQLite deserialize contract).
    serialized[18] = 1;
    serialized[19] = 1;
    const snapshot = Database.deserialize(serialized);
    try {
      redactBackupDatabase(snapshot, options.checkpoints);
      const bytes = snapshot.serialize();
      if (bytes.byteLength > CAPTURE_LIMITS.totalBytes) throw overTotalLimit('database.sqlite');
      await writeFile(join(staging, 'database.sqlite'), bytes, { mode: 0o600 });
    } finally {
      snapshot.close();
    }
    const files: Record<string, Uint8Array> = {};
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
    const add = async (name: string, path: string) => {
      check(options.signal);
      const file = Bun.file(path);
      const size = (await stat(path)).size;
      if (size > CAPTURE_LIMITS.fileBytes) throw overFileLimit(name, size);
      if (totalBytes + size > CAPTURE_LIMITS.totalBytes) throw overTotalLimit(name);
      if (manifest.files.length >= CAPTURE_LIMITS.files) throw overCountLimit(name);
      const bytes = new Uint8Array(await file.arrayBuffer());
      totalBytes += size;
      manifest.files.push({
        path: name,
        sizeBytes: size,
        sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      });
      files[name] = bytes;
    };
    await add('database.sqlite', join(staging, 'database.sqlite'));
    // Reconstruct a portable configuration; raw config and .env are never copied.
    await writeFile(
      join(staging, 'config.json'),
      JSON.stringify({
        schemaVersion: 1,
        compression: 'gzip',
        roots: Object.fromEntries(resolvedRoots.map((root) => [root.id, root.id])),
        ...(options.includeSecrets && { auth: { secret: config.auth.secret } }),
      }),
      { mode: 0o600 }
    );
    await add('config.json', join(staging, 'config.json'));
    const walk = async (
      root: string,
      path: string,
      prefix: string,
      depth: number
    ): Promise<void> => {
      check(options.signal);
      if (depth > CAPTURE_LIMITS.depth) {
        throw refusal(
          prefix,
          `it is nested deeper than the depth limit of ${CAPTURE_LIMITS.depth} folders.`,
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
        if (meta.size > CAPTURE_LIMITS.fileBytes) throw overFileLimit(prefix, meta.size);
        if (totalBytes + meta.size > CAPTURE_LIMITS.totalBytes) throw overTotalLimit(prefix);
        const staged = join(staging as string, prefix);
        await mkdir(dirname(staged), { recursive: true, mode: 0o700 });
        await copyBounded(
          path,
          staged,
          prefix,
          Math.min(CAPTURE_LIMITS.fileBytes, CAPTURE_LIMITS.totalBytes - totalBytes),
          options.signal
        );
        await chmod(staged, 0o600);
        await add(prefix, staged);
        return;
      }
      const names: string[] = [];
      const directory = await opendir(path);
      for await (const entry of directory) {
        if (++entriesSeen > CAPTURE_LIMITS.files) throw overCountLimit(prefix);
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
        await walk(root, join(path, name), child, depth + 1).catch((error: unknown) => {
          throw unreadable(child, error);
        });
      }
    };
    for (const root of resolvedRoots) {
      if (!root.present) continue;
      await walk(root.source, root.source, root.id, 0).catch((error: unknown) => {
        throw unreadable(root.id, error);
      });
    }
    await hooks.afterFilesStaged?.();
    for (const root of resolvedRoots.filter((root) => !root.present)) {
      try {
        await lstat(root.source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      throw refusal(root.id, 'the folder appeared: it changed during capture.', STOP_WRITERS);
    }
    // Fail the entire capture if any observed file/directory changed or disappeared.
    for (const [name, { source: path, seen }] of fingerprints) {
      check(options.signal);
      const now = await fingerprint(path).catch((error: unknown) => {
        throw unreadable(name, error);
      });
      if (now !== seen) throw refusal(name, 'it changed during capture.', STOP_WRITERS);
    }
    if (!Value.Check(BackupManifestSchema, manifest)) {
      const [invalid] = Value.Errors(BackupManifestSchema, manifest);
      throw new Error(
        `Invalid backup manifest at ${invalid?.instancePath ?? '/'}: ${invalid?.message ?? 'unknown shape'}. This is a bug in MangoStudio; please report it.`
      );
    }
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    if (
      manifestBytes.byteLength > CAPTURE_LIMITS.fileBytes ||
      totalBytes + manifestBytes.byteLength > CAPTURE_LIMITS.totalBytes
    ) {
      throw overTotalLimit('manifest.json');
    }
    await writeFile(join(staging, 'manifest.json'), manifestBytes, { mode: 0o600 });
    files['manifest.json'] = manifestBytes;
    check(options.signal);
    const archivePath = join(staging, 'archive.tar.gz');
    await Bun.Archive.write(archivePath, files, { compress: 'gzip', level: 6 });
    // Inspect and flush the same opened file, rather than checking a pathname
    // and reopening a potentially different entry. Staging is owner-private;
    // O_NOFOLLOW also refuses a substituted final symlink where supported.
    // Windows FlushFileBuffers requires write access on the descriptor.
    const archiveHandle = await open(archivePath, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try {
      const archive = await archiveHandle.stat();
      if (!archive.isFile()) {
        throw new Error(
          `Backup archive ${archivePath} is not a regular file any more. Choose a folder that only your user can write to.`
        );
      }
      if (archive.size > CAPTURE_LIMITS.archiveBytes) {
        throw new Error(
          `Backup archive has ${describeBytes(archive.size)}, over the compressed byte limit of ${describeBytes(CAPTURE_LIMITS.archiveBytes)}. ${LEAVE_OUT_CHECKPOINTS}`
        );
      }
      check(options.signal);
      await archiveHandle.chmod(0o600);
      await archiveHandle.sync();
    } finally {
      await archiveHandle.close();
    }
    // Same-directory staging guarantees the same filesystem. Once the
    // exclusive link succeeds, the archive is complete and belongs to its caller.
    check(options.signal);
    await link(archivePath, output);
    published = true;
    return manifest;
  } finally {
    const cleanup = async () => {
      try {
        source?.close();
      } finally {
        try {
          if (staging) await rm(staging, { recursive: true, force: true });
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
