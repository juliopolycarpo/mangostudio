/**
 * Lines a starting hub writes to its log for `serve -d`, whose parent process has only that
 * log to learn why the hub ended or why it is slow to answer.
 */

/** Printed before pending migrations run, which can take minutes on a large database. */
export const DATABASE_UPDATE_STARTED = '[migrate] Updating the database for this version...';

/** Printed once the migrations are committed. */
export const DATABASE_UPDATE_FINISHED = '[migrate] The database is up to date.';

const START_REFUSED = '[serve] Cannot start: ';

/** The log line for an error an operator can act on. // Usage: writeError(startRefusal(error.message)) */
export function startRefusal(message: string): string {
  return `${START_REFUSED}${message}`;
}

/** The reason a hub gave for not starting, or undefined when its log holds none. */
export function refusalInLog(log: string): string | undefined {
  const start = log.lastIndexOf(START_REFUSED);
  return start === -1 ? undefined : log.slice(start + START_REFUSED.length).trim();
}

/** Whether the hub that writes `log` is still migrating its database. */
export function isUpdatingDatabase(log: string): boolean {
  return log.lastIndexOf(DATABASE_UPDATE_STARTED) > log.lastIndexOf(DATABASE_UPDATE_FINISHED);
}
