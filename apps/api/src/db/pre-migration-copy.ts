/**
 * Copies of the database, saved before the migrations of a new version change it.
 *
 * A migration cannot be undone, so an older version refuses the migrated database. The copy is
 * what a user can go back to by hand. Nothing here ever restores one: the current database may
 * hold newer chats.
 *
 * Copies live in `database-copies` beside the database. The caller holds the capture lock, so
 * one process at a time writes there. A copy under way is `*.partial`. A complete one stays
 * `*.pending` until the migrations commit, so a hub that keeps failing in a migration replaces
 * one file instead of adding a copy per start and pushing out the older ones.
 */

import { Database as SQLiteDatabase } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { type Kysely, sql } from 'kysely';

import type { Database } from './types';

/** The copies kept for one database. The oldest are deleted after a successful migration. */
export const KEPT_DATABASE_COPIES = 2;

/** Free space to leave after the copy and the migration's own writes. */
const FREE_SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

const UNSAFE_FILE_CHARACTERS = /[^\w.-]+/gu;

/** Directory that holds the copies of the database at `databasePath`. */
export function databaseCopiesDir(databasePath: string): string {
  return join(dirname(databasePath), 'database-copies');
}

function copyPrefix(databasePath: string): string {
  return `${basename(databasePath)}.before-`;
}

export interface PreMigrationCopyRequest {
  readonly db: Kysely<Database>;
  readonly databasePath: string;
  /** The version about to migrate the database. */
  readonly version: string;
  readonly now?: Date;
  /** Free bytes on the filesystem that holds the directory. */
  readonly freeBytes?: (directory: string) => Promise<number>;
}

export interface PreMigrationCopy {
  /** Where the copy is once {@link keepPendingCopies} ran. */
  readonly path: string;
}

const PENDING_SUFFIX = '.pending';
const PARTIAL_SUFFIX = '.partial';
/** SQLite's own journal of a copy under way, left when the process is killed there. */
const PARTIAL_JOURNAL_SUFFIX = `${PARTIAL_SUFFIX}-journal`;

async function freeBytesOf(directory: string): Promise<number> {
  const { bavail, bsize } = await statfs(directory);
  return bavail * bsize;
}

async function sizeOf(path: string): Promise<number> {
  return existsSync(path) ? (await stat(path)).size : 0;
}

/** Flushes a file, so a power loss cannot leave a complete-looking name on missing bytes. */
async function flushFile(path: string): Promise<void> {
  // Windows flushes only a descriptor that can write.
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Names in the copies directory that belong to `databasePath` and end in `suffix`. */
async function copyNames(databasePath: string, suffix: string): Promise<string[]> {
  const directory = databaseCopiesDir(databasePath);
  if (!existsSync(directory)) return [];
  const prefix = copyPrefix(databasePath);
  return (await readdir(directory)).filter(
    (name) => name.startsWith(prefix) && name.endsWith(`.sqlite${suffix}`)
  );
}

/** Finished copies of one database, newest first. */
export async function listDatabaseCopies(databasePath: string): Promise<string[]> {
  const directory = databaseCopiesDir(databasePath);
  const names = await copyNames(databasePath, '');
  const copies = await Promise.all(
    names.map(async (name) => {
      const path = join(directory, name);
      return { path, savedAt: (await stat(path)).mtimeMs };
    })
  );
  return copies.sort((a, b) => b.savedAt - a.savedAt).map(({ path }) => path);
}

/**
 * Copies the database before its migrations run. Throws when the copy cannot be made, with
 * nothing left behind; the caller decides whether to go on.
 *
 * `VACUUM INTO` reads one consistent state including the write-ahead log, on the hub's own
 * connection. Copying the file instead would close a second descriptor on it, which drops the
 * locks SQLite holds for this process.
 *
 * @example
 * const copy = await saveDatabaseCopy({ db, databasePath, version: '1.9.0' });
 * // run the migrations, then
 * await keepPendingCopies(databasePath);
 */
export async function saveDatabaseCopy(
  request: PreMigrationCopyRequest
): Promise<PreMigrationCopy> {
  const { db, databasePath } = request;
  const directory = databaseCopiesDir(databasePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Left by a start that died before its migrations committed: the database still holds
  // everything that is in them.
  for (const suffix of [PARTIAL_SUFFIX, PARTIAL_JOURNAL_SUFFIX, PENDING_SUFFIX]) {
    for (const name of await copyNames(databasePath, suffix)) await rm(join(directory, name));
  }

  const databaseBytes = (await sizeOf(databasePath)) + (await sizeOf(`${databasePath}-wal`));
  // The migrations may rewrite as much again into the write-ahead log.
  const neededBytes = databaseBytes * 2 + FREE_SPACE_MARGIN_BYTES;
  const freeBytes = await (request.freeBytes ?? freeBytesOf)(directory);
  if (freeBytes < neededBytes) {
    throw new Error(
      `not enough disk space in ${directory}: ${toMegabytes(freeBytes)} MB free, ${toMegabytes(neededBytes)} MB needed`
    );
  }

  const stamp = (request.now ?? new Date()).toISOString().replace(/[-:]|\.\d+/gu, '');
  const version = request.version.replaceAll(UNSAFE_FILE_CHARACTERS, '_');
  const path = join(directory, `${copyPrefix(databasePath)}${version}-${stamp}.sqlite`);
  const partialPath = `${path}${PARTIAL_SUFFIX}`;
  try {
    await sql`VACUUM INTO ${partialPath}`.execute(db);
    await chmod(partialPath, 0o600);
    await flushFile(partialPath);
    await rename(partialPath, `${path}${PENDING_SUFFIX}`);
  } catch (error) {
    await rm(partialPath, { force: true });
    throw error;
  }
  return { path };
}

/**
 * Gives a complete copy its final name and deletes all but the newest
 * {@link KEPT_DATABASE_COPIES}. Call once no migration is pending any more; a start that finds
 * nothing to migrate calls it too, for a hub that died between the commit and this step.
 */
export async function keepPendingCopies(databasePath: string): Promise<void> {
  const directory = databaseCopiesDir(databasePath);
  const pending = await copyNames(databasePath, PENDING_SUFFIX);
  if (pending.length === 0) return;
  for (const name of pending) {
    await rename(join(directory, name), join(directory, name.slice(0, -PENDING_SUFFIX.length)));
  }
  const copies = await listDatabaseCopies(databasePath);
  await Promise.all(copies.slice(KEPT_DATABASE_COPIES).map((copy) => rm(copy, { force: true })));
}

function toMegabytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

/** The newest copy whose migrations are all in `knownMigrations`, or undefined. */
export async function newestCopyFor(
  databasePath: string,
  knownMigrations: ReadonlySet<string>
): Promise<string | undefined> {
  for (const path of await listDatabaseCopies(databasePath)) {
    const migrations = migrationsInFile(path);
    if (migrations?.every((name) => knownMigrations.has(name))) return path;
  }
  return undefined;
}

function migrationsInFile(path: string): string[] | undefined {
  try {
    const copy = new SQLiteDatabase(path, { readonly: true });
    try {
      const rows = copy.query('SELECT name FROM kysely_migration').all() as { name: string }[];
      return rows.map(({ name }) => name);
    } finally {
      copy.close();
    }
  } catch {
    // Not a readable database, so not one to recommend.
    return undefined;
  }
}
