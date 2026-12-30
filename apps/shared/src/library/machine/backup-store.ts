/**
 * What the hub decides about library backups: where they go and how many are
 * kept. The runtime that holds the files writes, prunes and restores them
 * (`crates/mangostudio-runtime/src/library/mutation/backup_store.rs`).
 */

export interface BackupStoreDeps {
  readonly backupDir: () => string;
  readonly retentionCount: () => number;
  readonly retentionBytes: () => number;
}

/**
 * One path segment that cannot be `.` or `..`, so a caller-supplied id can
 * never move a backup outside the configured backup root.
 */
const BACKUP_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

export function assertBackupId(backupId: string): void {
  if (!BACKUP_ID_PATTERN.test(backupId)) {
    throw new TypeError(`Invalid library backup id: "${backupId}".`);
  }
}
