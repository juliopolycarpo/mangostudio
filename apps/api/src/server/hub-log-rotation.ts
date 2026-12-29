/**
 * Bounds the log files a background hub appends to. Whoever opened the file (`serve -d`,
 * systemd, launchd) holds it in append mode and keeps it for the life of the process, so
 * the file is copied aside and emptied in place: renaming it would leave the writer on the
 * renamed one, and `logs -f` reads a file that shrank from its start again.
 *
 * Windows Task Scheduler's `Out-File` refuses other writers while the hub runs, so there
 * the launcher rotates before each start instead (`renderScheduledTaskRunnerScript`).
 */

import { closeSync, copyFileSync, fstatSync, ftruncateSync, openSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { HUB_LOG_MAX_BYTES } from '@mangostudio/shared/machine/service';

/** How many `serve -d` starts keep their log. */
const KEPT_SERVER_LOGS = 5;

/**
 * Keep `path` under `maxBytes`, with what it held before in `<path>.1`. True when it rotated;
 * false when it is small enough or not there. Throws when it cannot be written.
 *
 * @example rotateLogFile('/home/j/.mango/logs/service.log');
 */
export function rotateLogFile(path: string, maxBytes: number = HUB_LOG_MAX_BYTES): boolean {
  if (readSize(path) <= maxBytes) return false;
  // Opened before the copy: a file that cannot be emptied must not replace the previous one.
  const log = openSync(path, 'r+');
  try {
    // Nothing awaits between the two calls, so the hub logs no line that only one of them sees.
    copyFileSync(path, `${path}.1`);
    ftruncateSync(log, 0);
  } finally {
    closeSync(log);
  }
  return true;
}

/**
 * The size of the file, or 0 when there is none. Opened for reading only: a Windows task's
 * `Out-File` refuses a second writer, and a small log there must be left alone without an error.
 */
function readSize(path: string): number {
  let file: number;
  try {
    file = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  try {
    return fstatSync(file).size;
  } finally {
    closeSync(file);
  }
}

/**
 * Delete the logs of all but the newest {@link KEPT_SERVER_LOGS} detached starts, whose names
 * sort by their start time. `current` stays whatever its name says about the clock. A log that
 * cannot be deleted, open in another program on Windows, waits for the next start.
 *
 * @example await pruneServerLogs(getLogsDir(), process.env.MANGO_LOG_FILE ?? '');
 */
export async function pruneServerLogs(logsDir: string, current: string): Promise<void> {
  const names = await readdir(logsDir).catch(() => [] as string[]);
  const older = names
    .filter((name) => /^server-\d{8}-\d{6}\.log$/.test(name) && name !== basename(current))
    .sort()
    .reverse()
    .slice(KEPT_SERVER_LOGS - 1);
  for (const name of older) {
    for (const path of [join(logsDir, name), join(logsDir, `${name}.1`)]) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }
}
