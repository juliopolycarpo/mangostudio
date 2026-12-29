/**
 * A full disk is the one failure of the hub's own storage that its user can fix, so it gets
 * words of its own instead of the text of SQLite or of the filesystem.
 */

export const DISK_FULL_MESSAGE =
  "The hub's disk is full. Free some space on the computer that runs MangoStudio, then try again.";

/**
 * Whether `error` says this machine had no room to write. A filesystem code counts only with
 * the `errno` of a system error: an environment can report its own full disk by the same name.
 *
 * @example if (isDiskFull(error)) return DISK_FULL_MESSAGE;
 */
export function isDiskFull(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, errno } = error as NodeJS.ErrnoException;
  if (code === 'SQLITE_FULL') return true;
  return (code === 'ENOSPC' || code === 'EDQUOT') && typeof errno === 'number';
}
