/**
 * An independent reader of the backup sets the Rust runtime writes. The
 * integration tests compare its answers with `library.backups`, so it must not
 * call the runtime for anything it reports.
 */

import type { Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  BackupSetOperation,
  LibraryBackupSet,
  LibraryLocationId,
} from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';
import { assertBackupId } from '@mangostudio/shared/library/machine';

interface BackupEntry {
  readonly locationId: LibraryLocationId;
  readonly slug: string;
  readonly kind: 'file' | 'directory';
  /** Path as the registry names it, for display. */
  readonly destinationPath: string;
  /** Where the write actually landed, after symlink resolution. */
  readonly resolvedPath: string;
  /** Copy of the pre-write content; absent when the apply created the path. */
  readonly backupPath?: string;
  /** Hash the apply wrote, so undo can tell whether anything moved since. */
  readonly writtenContentHash: string;
  /**
   * Manifest v2. The identity the coverage matrix uses, so a listed set can name
   * what it holds instead of counting anonymous entries. Absent on entries
   * written before v2 — `slug` is what the writer needed, and a slug alone
   * cannot be turned back into a resource key.
   */
  readonly resourceKey?: string;
}

interface BackupManifest {
  readonly version: 1 | 2 | 3;
  readonly backupId: string;
  readonly createdAtMs: number;
  readonly entries: BackupEntry[];
  /**
   * Manifest v3. Which environment the hub believed it was writing to.
   *
   * Recorded on the machine rather than only in the hub's index because the two
   * answer different questions: the index says a set exists, the manifest says
   * what is in it, and a store whose sets cannot name their own environment
   * cannot be re-indexed after a hub loses its database. Absent on v1/v2, which
   * read as `local` — before this field, every backup was Local's.
   *
   * A machine paired to two hubs would be told two different ids for one store.
   * That is tolerable precisely because nothing reads this to *decide* anything:
   * it is provenance for the listing, and restore always works off the entries.
   */
  readonly environmentId?: string;
  /**
   * Set holds the last remaining copy of a resource, so retention never evicts
   * it. Optional rather than a version bump: a manifest written before pinning
   * existed is simply an unpinned one, and an undo of it must keep working.
   */
  readonly pinned?: boolean;
  /** Resources this set is the only remaining copy of, for the disclosure UI. */
  readonly lastCopyResourceKeys?: string[];
  /**
   * Manifest v2. Which flow wrote this set, because undo means opposite things
   * either way: a removal set restores content, and a propagation set that
   * created paths deletes them. Recorded rather than inferred — a propagation
   * apply that only overwrote pre-existing files produces entries
   * indistinguishable from a removal's, and that is exactly the case where a
   * wrong guess deletes a file.
   *
   * Absent on a v1 manifest, which lists as `unknown` rather than as a guess.
   */
  readonly operation?: Exclude<BackupSetOperation, 'unknown'>;
}

export interface LibraryBackupReaderOptions {
  readonly backupRoot: string;
  readonly retentionCount?: number;
  readonly retentionBytes?: number;
}

/** The runtime's own defaults, for a store read without an explicit policy. */
const DEFAULT_RETENTION_COUNT = 10;
const DEFAULT_RETENTION_BYTES = 512 * 1024 * 1024;

const MANIFEST_NAME = 'manifest.json';

/** The manifest of one set, or null when it is missing or not one the runtime writes. */
export async function readBackupManifest(
  backupId: string,
  { backupRoot }: LibraryBackupReaderOptions
): Promise<BackupManifest | null> {
  assertBackupId(backupId);
  return await readManifestAt(join(backupRoot, backupId));
}

async function readManifestAt(setPath: string): Promise<BackupManifest | null> {
  let raw: string;
  try {
    raw = await readFile(join(setPath, MANIFEST_NAME), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface BackupSet {
  readonly id: string;
  readonly modifiedAtMs: number;
  readonly sizeBytes: number;
  readonly createdAtMs: number;
  readonly entryCount: number;
  readonly pinned: boolean;
  readonly lastCopyResourceKeys: string[];
  readonly operation: BackupSetOperation;
  readonly resourceKeys: string[];
  readonly manifestReadable: boolean;
}

/** A directory is a set when it holds a manifest or the `<locationId>/` shape an apply creates. */
async function describeBackupSet(id: string, path: string): Promise<BackupSet | null> {
  const entries = await readdir(path, { withFileTypes: true });
  const hasManifest = entries.some((entry) => entry.isFile() && entry.name === MANIFEST_NAME);
  const isBackupSet =
    hasManifest || entries.some((entry) => entry.isDirectory() && getLibraryLocation(entry.name));
  if (!isBackupSet) return null;

  const stats = await stat(path);
  const manifest = hasManifest ? await readManifestAt(path) : null;
  return {
    id,
    modifiedAtMs: stats.mtimeMs,
    sizeBytes: await directorySize(path),
    createdAtMs: manifest?.createdAtMs ?? Math.round(stats.mtimeMs),
    entryCount: manifest?.entries.length ?? 0,
    pinned: manifest?.pinned === true,
    lastCopyResourceKeys: manifest?.lastCopyResourceKeys ?? [],
    operation: manifest?.operation ?? 'unknown',
    resourceKeys: distinctResourceKeys(manifest),
    manifestReadable: manifest !== null,
  };
}

/**
 * Every resource the set holds, deduped and ordered so two reads of one set
 * render the same list. Empty for a v1 manifest: its entries carry a slug, and
 * a slug does not identify a resource on its own.
 */
function distinctResourceKeys(manifest: BackupManifest | null): string[] {
  const keys = new Set<string>();
  for (const entry of manifest?.entries ?? []) {
    if (entry.resourceKey) keys.add(entry.resourceKey);
  }
  return [...keys].sort();
}

async function directorySize(path: string): Promise<number> {
  const entries = await readdir(path, { withFileTypes: true });
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(path, entry.name);
      if (entry.isDirectory()) return directorySize(entryPath);
      if (!entry.isFile()) return 0;
      return (await stat(entryPath)).size;
    })
  );
  return sizes.reduce((total, size) => total + size, 0);
}

/** Every set under the root, newest first; none when the root does not exist yet. */
async function collectBackupSets(backupRoot: string): Promise<BackupSet[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(backupRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const candidates = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => describeBackupSet(entry.name, join(backupRoot, entry.name)))
  );
  return candidates
    .filter((backup): backup is BackupSet => backup !== null)
    .sort(
      (left, right) => right.modifiedAtMs - left.modifiedAtMs || right.id.localeCompare(left.id)
    );
}

/**
 * The sets retention would keep if it ran now, given the list newest first. A
 * pinned set and one without a readable manifest are kept whatever the budget,
 * and charged to it first.
 */
function selectRetained(
  backupSets: readonly BackupSet[],
  retentionCount: number,
  retentionBytes: number
): ReadonlySet<string> {
  const unconditional = backupSets.filter((backup) => backup.pinned || !backup.manifestReadable);
  const retained = new Set(unconditional.map((backup) => backup.id));
  let retainedBytes = unconditional.reduce((total, backup) => total + backup.sizeBytes, 0);
  let ordinaryCount = 0;
  for (const backup of backupSets) {
    if (retained.has(backup.id)) continue;
    if (ordinaryCount >= retentionCount) break;
    if (retainedBytes + backup.sizeBytes > retentionBytes) break;
    retained.add(backup.id);
    retainedBytes += backup.sizeBytes;
    ordinaryCount += 1;
  }
  return retained;
}

/** The rows `library.backups` should answer for this root. */
export async function listBackupSets({
  backupRoot,
  retentionCount = DEFAULT_RETENTION_COUNT,
  retentionBytes = DEFAULT_RETENTION_BYTES,
}: LibraryBackupReaderOptions): Promise<LibraryBackupSet[]> {
  const backupSets = await collectBackupSets(backupRoot);
  const retained = selectRetained(backupSets, retentionCount, retentionBytes);
  return backupSets.map((backup) => ({
    backupId: backup.id,
    createdAtMs: backup.createdAtMs,
    sizeBytes: backup.sizeBytes,
    entryCount: backup.entryCount,
    pinned: backup.pinned,
    lastCopyResourceKeys: backup.lastCopyResourceKeys,
    operation: backup.operation,
    resourceKeys: backup.resourceKeys,
    evictsNext: !retained.has(backup.id),
    manifestReadable: backup.manifestReadable,
  }));
}

/**
 * Every version reads. A v1 manifest predates `operation` and per-entry
 * `resourceKey`; a v2 predates `environmentId`. Their undo has to keep working
 * exactly as it did — backups are files on disk, so there is no migration and
 * nothing to backfill. Rejecting one would strand the copies it points at.
 */
function isManifest(value: unknown): value is BackupManifest {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<BackupManifest>;
  return (
    (candidate.version === 1 || candidate.version === 2 || candidate.version === 3) &&
    typeof candidate.backupId === 'string' &&
    typeof candidate.createdAtMs === 'number' &&
    (candidate.environmentId === undefined || typeof candidate.environmentId === 'string') &&
    (candidate.pinned === undefined || typeof candidate.pinned === 'boolean') &&
    (candidate.operation === undefined ||
      candidate.operation === 'propagation' ||
      candidate.operation === 'removal') &&
    (candidate.lastCopyResourceKeys === undefined ||
      (Array.isArray(candidate.lastCopyResourceKeys) &&
        candidate.lastCopyResourceKeys.every((key) => typeof key === 'string'))) &&
    Array.isArray(candidate.entries) &&
    candidate.entries.every(isBackupEntry)
  );
}

function isBackupEntry(value: unknown): value is BackupEntry {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<BackupEntry>;
  return (
    typeof candidate.locationId === 'string' &&
    typeof candidate.slug === 'string' &&
    (candidate.kind === 'file' || candidate.kind === 'directory') &&
    typeof candidate.destinationPath === 'string' &&
    typeof candidate.resolvedPath === 'string' &&
    typeof candidate.writtenContentHash === 'string' &&
    (candidate.backupPath === undefined || typeof candidate.backupPath === 'string') &&
    (candidate.resourceKey === undefined || typeof candidate.resourceKey === 'string')
  );
}
