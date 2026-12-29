/**
 * A data folder the hub may not write is, like a full disk, something only its user can
 * fix, so it gets a sentence that names the folder instead of the text and stack of a
 * filesystem or SQLite error.
 */

import { dirname, isAbsolute, relative } from 'node:path';

import { CliError } from '../cli/errors';
import { getHomeMangoDir } from './config';

const DENIED_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS']);

/** Whether SQLite could not write, or could not create, one of its files. */
export function isSqliteNotWritable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as NodeJS.ErrnoException;
  return code !== undefined && /^SQLITE_(READONLY|CANTOPEN)/.test(code);
}

function isWithin(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return !way.startsWith('..') && !isAbsolute(way);
}

/**
 * What to tell someone whose hub could not write its own data, or null when `error` is
 * something else. A denied filesystem call counts only for a path inside the hub's home
 * or database folder: any other is not this message's to explain.
 *
 * @example
 * const refusal = unwritableStorageMessage(error, { homeDir, databasePath });
 */
export function unwritableStorageMessage(
  error: unknown,
  { homeDir, databasePath }: { homeDir: string; databasePath: string }
): string | null {
  const databaseDir = dirname(databasePath);
  // The capture lock words every failure to take it as "busy" and keeps the reason here.
  if (error instanceof Error && isSqliteNotWritable(error.cause)) error = error.cause;
  if (isSqliteNotWritable(error)) {
    return `MangoStudio could not write its database in ${databaseDir}. Make that folder and the files in it writable by your user account, then start it again.`;
  }
  if (!(error instanceof Error)) return null;
  const { code, path } = error as NodeJS.ErrnoException;
  if (code === undefined || !DENIED_CODES.has(code) || path === undefined) return null;
  if (!isWithin(homeDir, path) && !isWithin(databaseDir, path)) return null;
  return `MangoStudio could not write ${path}. Make ${dirname(path)} writable by your user account, then start it again.`;
}

/**
 * `error` as the operator error that says which folder to make writable, or unchanged.
 *
 * @example catch (error) { throw storageRefusal(error, getConfig().database.path); }
 */
export function storageRefusal(error: unknown, databasePath: string): unknown {
  const message = unwritableStorageMessage(error, { homeDir: getHomeMangoDir(), databasePath });
  return message === null ? error : new CliError(message);
}
