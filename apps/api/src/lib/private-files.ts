/**
 * Keeps what the hub stores (chats, images, undo copies, logs, keys) away from the other
 * accounts of the machine.
 *
 * Windows is left alone: its folders inherit an access list from the profile folder, and mode
 * bits do nothing there.
 */

import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
} from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { type getConfig, getConfigEnvFilePath, getHomeMangoDir } from './config';
import { createDiagnosticLogger } from './logger';
import { getLogsDir } from './mango-paths';
import { PRIVATE_DIR_MODE, SECRET_FILE_MODE } from './safe-file';

const ACCESS_FOR_OTHERS = 0o007;
/** Set on folders many accounts share on purpose, such as `/tmp`. */
const STICKY = 0o1000;

const logger = createDiagnosticLogger('private-files');

/**
 * Writes a new private file and the folders it needs. Fails with `EEXIST`, touching nothing,
 * when the file is there. A write that fails, on a full disk for one, leaves no partial file:
 * no row would ever name it, so nothing else would remove it.
 *
 * Not `Bun.write`: it ignores its `mode` option (measured with Bun 1.5.0).
 *
 * @example await writePrivateFile('/home/j/.mango/uploads/chat/1/notes.txt', bytes);
 */
export async function writePrivateFile(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
  const handle = await open(path, 'wx', SECRET_FILE_MODE);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Best effort: a failed removal must not replace the write error.
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Creates the database file, and its folder, before SQLite does. SQLite would make it readable
 * for everybody, and gives `-wal` and `-shm` the mode of the database.
 *
 * Call it before this process opens the database: closing a second descriptor later would drop
 * the locks SQLite holds. A failure is left to SQLite, which names it.
 */
export function createPrivateDatabaseFile(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
    closeSync(openSync(path, 'wx', SECRET_FILE_MODE));
  } catch {
    // It exists, or SQLite is about to say why it cannot.
  }
}

type PrivateEntryKind = 'directory' | 'file';

/**
 * Takes the access of other accounts from one existing entry. The group keeps its access:
 * somebody may have given it to a backup account on purpose.
 *
 * Leaves alone a link, an entry of another account, one of another kind and a sticky folder.
 * Throws what the filesystem says, `ENOENT` included.
 */
export function closeToOtherAccounts(path: string, kind: PrivateEntryKind): void {
  // The checks and the change go through one descriptor, so the entry cannot be swapped in
  // between. O_NONBLOCK keeps a FIFO from blocking the start.
  const flags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    fsConstants.O_NONBLOCK |
    (kind === 'directory' ? fsConstants.O_DIRECTORY : 0);
  const descriptor = openSync(path, flags);
  try {
    const entry = fstatSync(descriptor);
    const isExpectedKind = kind === 'directory' ? entry.isDirectory() : entry.isFile();
    if (!isExpectedKind || entry.uid !== process.geteuid?.()) return;
    if ((entry.mode & ACCESS_FOR_OTHERS) === 0 || (entry.mode & STICKY) !== 0) return;
    fchmodSync(descriptor, entry.mode & 0o7777 & ~ACCESS_FOR_OTHERS);
  } finally {
    closeSync(descriptor);
  }
}

/** Nothing there, or a link, which stays as the user made it. */
const EXPECTED_ERRORS = new Set(['ENOENT', 'ELOOP', 'EMLINK', 'ENOTDIR']);

/**
 * Closes the stores of an existing installation to other accounts. Older versions made them
 * readable for everybody.
 *
 * It looks at the top of each store only, however large the store is: nobody can reach a file
 * below a folder they may not enter. Every store is listed beside the home, because the home
 * can be a link and a store can be configured elsewhere.
 *
 * Call it before the database is opened; see {@link createPrivateDatabaseFile}. It never
 * throws: a disk without permissions (exFAT, some network shares) must not stop the hub.
 *
 * @example closePrivateDataToOtherAccounts(getConfig());
 */
export function closePrivateDataToOtherAccounts(config: ReturnType<typeof getConfig>): void {
  if (process.platform === 'win32') return;
  const directories = [
    getHomeMangoDir(),
    getLogsDir(),
    config.uploads.dir,
    config.images.dir,
    config.toolImages.dir,
    config.checkpoints.dir,
  ];
  const files = [config.configFilePath, getConfigEnvFilePath(config.configFilePath)];
  if (config.database.path !== ':memory:') {
    files.push(...['', '-wal', '-shm'].map((suffix) => `${config.database.path}${suffix}`));
  }

  const failed: string[] = [];
  const close = (path: string, kind: PrivateEntryKind) => {
    try {
      closeToOtherAccounts(path, kind);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (!EXPECTED_ERRORS.has(code)) failed.push(`${path} (${code})`);
    }
  };
  for (const path of directories) close(path, 'directory');
  for (const path of files) close(path, 'file');
  if (failed.length > 0) logger.warn('still_open_to_other_accounts', { paths: failed });
}
