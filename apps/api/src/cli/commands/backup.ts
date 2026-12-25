import type { BackupSkippedEntry, BackupSkipReason } from '@mangostudio/shared/backup';

import { captureBackup, type CaptureOptions } from '../../backup/capture';
import { BACKUP_EXCLUSIONS } from '../../backup/privacy';
import { getConfig, getVersion } from '../../lib/config';
import { isStateLive, readState } from '../../lib/server-state';
import { CliError } from '../errors';
import { writeLine } from '../output';
import { createProcessController } from '../process-control';

/** Parse the bounded capture command without loading application services. */
export function parseBackupArgs(args: string[]): CaptureOptions {
  let output: string | undefined;
  let checkpoints = true;
  let includeSecrets = false;
  for (const arg of args) {
    if (arg === '--no-checkpoints') checkpoints = false;
    else if (arg === '--include-secrets') includeSecrets = true;
    else if (arg.startsWith('-'))
      throw new CliError(
        'Unknown backup option. Usage: backup <archive.tar.gz> [--no-checkpoints] [--include-secrets]'
      );
    else if (output === undefined) output = arg;
    else throw new CliError('Backup accepts exactly one output archive.');
  }
  if (!output) throw new CliError('Missing backup archive path. Usage: backup <archive.tar.gz>');
  return { output, checkpoints, includeSecrets };
}

const MAX_SKIPPED_PATHS_SHOWN = 20;

/**
 * The lines that name the paths the capture left out, or none when it took them all.
 * The fixed categories every archive leaves out are not repeated here.
 *
 * @example
 * skippedPathLines(['skills/notes/.env']);
 */
export function skippedPathLines(exclusions: readonly string[]): string[] {
  const skipped = exclusions.filter((entry) => !BACKUP_EXCLUSIONS.includes(entry));
  if (skipped.length === 0) return [];
  const hidden = skipped.length - MAX_SKIPPED_PATHS_SHOWN;
  return [
    `Left out of the archive (${skipped.length}):`,
    // Quoted: a file name may hold control characters.
    ...skipped.slice(0, MAX_SKIPPED_PATHS_SHOWN).map((path) => `  ${JSON.stringify(path)}`),
    ...(hidden > 0 ? [`  and ${hidden} more, listed in the archive's manifest.json`] : []),
  ];
}

const SKIP_REASONS: Record<BackupSkipReason, string> = {
  symlink: 'a symlink; copy its target into the folder to include it',
  'special-file': 'not a regular file',
  'hard-link': 'a hard link to a file that has another name; copy it to include it',
  'unsupported-name': 'a name some systems cannot store; rename it to include it',
  'name-collision':
    'the same name as its neighbour apart from upper and lower case; rename it to include it',
};

/**
 * The warning that names user files the archive does not hold, or none when it holds them all.
 *
 * @example
 * skippedEntryLines([{ path: 'skills/shared', reason: 'symlink' }]);
 */
export function skippedEntryLines(skipped: readonly BackupSkippedEntry[]): string[] {
  if (skipped.length === 0) return [];
  const hidden = skipped.length - MAX_SKIPPED_PATHS_SHOWN;
  return [
    `WARNING: the archive is missing ${skipped.length} of your files or folders, with everything inside them:`,
    ...skipped
      .slice(0, MAX_SKIPPED_PATHS_SHOWN)
      .map(({ path, reason }) => `  ${JSON.stringify(path)}: ${SKIP_REASONS[reason]}`),
    ...(hidden > 0 ? [`  and ${hidden} more, listed in the archive's manifest.json`] : []),
  ];
}

/** Capture configured user data only after the running Hub has stopped. */
export async function runBackup(options: CaptureOptions): Promise<void> {
  const state = await readState();
  if (state && isStateLive(state, createProcessController().isAlive)) {
    throw new CliError('Stop the Hub and external data writers before backup.');
  }
  if (options.includeSecrets) {
    writeLine(
      'WARNING: --include-secrets exports only the configured Hub auth secret. Protect this archive. OS keychain, connector and vendor-managed credentials remain excluded.'
    );
  }
  const controller = new AbortController();
  const cancel = () =>
    controller.abort(new CliError('Backup canceled. No complete archive was published.'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    writeLine('Writing the archive. This can take several minutes for a large hub.');
    const manifest = await captureBackup(
      getConfig(),
      { ...options, signal: controller.signal },
      getVersion()
    );
    writeLine(
      `Backup captured: ${manifest.files.length} files. Reauthorize connectors and environments after recovery.`
    );
    for (const line of skippedPathLines(manifest.exclusions)) writeLine(line);
    for (const line of skippedEntryLines(manifest.skipped ?? [])) writeLine(line);
  } catch (error) {
    throw error instanceof CliError
      ? error
      : new CliError(error instanceof Error ? error.message : 'Backup failed.');
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}
