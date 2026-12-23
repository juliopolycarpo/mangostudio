/**
 * Hub bindings for the backup store. The durable copies live on the runtime
 * host; this module only supplies the root and retention from hub config.
 */

import { type BackupStoreDeps, createBackupStoreDeps } from '@mangostudio/shared/library/machine';

import { getConfig } from '../../../lib/config';

/** Hub default: backup root and retention come from hub config, never the runtime. */
export const defaultBackupStoreDeps: BackupStoreDeps = createBackupStoreDeps({
  backupRoot: () => getConfig().library.backupDir,
  retentionCount: () => getConfig().library.backupRetentionCount,
  retentionBytes: () => getConfig().library.backupRetentionBytes,
});
