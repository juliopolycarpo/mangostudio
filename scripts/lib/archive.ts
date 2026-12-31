// Native archive reading. `Bun.Archive` replaces the `tar`, `unzip`, PowerShell
// and bsdtar subprocesses everywhere this repository reads an archive; writing is
// in `archive-creation.ts`.
//
// Each reader names the format it accepts, so a caller cannot be handed the
// other one. `.tar.xz` and `.tar.bz2` are not readable: callers that ingest
// third-party assets have to pin gzipped or stored tarballs, or zip.

import { ZipFile } from 'node:zlib';

// Bun 1.5 implements Node's experimental `ZipFile` before the pinned
// `@types/node` declares it. Only what this module calls is declared.
declare module 'node:zlib' {
  export class ZipFile {
    static open(path: string): Promise<ZipFile>;
    keys(): IterableIterator<string>;
    close(): Promise<void>;
  }
}

/** An opened archive: its entry listing, and extraction of the same file. */
export interface ArchiveReader {
  /**
   * Entry names as the archive stores them, so a caller can refuse an unsafe
   * one. A tar lists regular files only (`Bun.Archive#files()` reports no
   * symlinks or directories); a zip lists every entry.
   */
  readonly entries: readonly string[];
  extract(destination: string): Promise<void>;
}

/**
 * Whether an entry name stays inside the extraction directory on both POSIX and
 * Windows: not empty, no NUL, no leading separator or drive prefix, no `..`.
 *
 * @example
 * isSafeArchiveEntry('nested/../../evil'); // false
 */
export function isSafeArchiveEntry(entry: string): boolean {
  return (
    entry.length > 0 &&
    !entry.includes('\0') &&
    !/^(?:[\\/]|[A-Za-z]:)/.test(entry) &&
    !entry.split(/[\\/]/).includes('..')
  );
}

/**
 * Open a gzipped or stored tar for listing and extraction, reading the file
 * once. Compression is detected from the bytes, not the name, so a stored
 * distribution bundle and a gzipped one open the same way.
 * Use this when entries must be judged before anything is written to disk.
 * // Usage: const archive = await openTarArchive(bundle)
 */
export async function openTarArchive(archivePath: string): Promise<ArchiveReader> {
  let entries: string[];
  let archive: Bun.Archive;
  try {
    archive = await readTar(archivePath);
    entries = [...(await archive.files()).keys()];
  } catch (caught) {
    throw new Error(`Failed to read archive ${archivePath}: ${describe(caught)}`);
  }

  return {
    entries,
    extract: (destination: string): Promise<void> =>
      extractOrThrow(archive, archivePath, destination),
  };
}

/**
 * Extract a gzipped tar without listing it first. For archives this repository
 * produced itself, where a listing pass would decompress a second time to judge
 * entries that are already known.
 * // Usage: await extractTarArchive(archivePath, extractDir)
 */
export async function extractTarArchive(archivePath: string, destination: string): Promise<void> {
  let archive: Bun.Archive;
  try {
    archive = await readTar(archivePath);
  } catch (caught) {
    throw new Error(`Failed to read archive ${archivePath}: ${describe(caught)}`);
  }
  await extractOrThrow(archive, archivePath, destination);
}

/**
 * List a ZIP before extraction so the caller can reject unsafe entry paths.
 * The listing comes from `node:zlib`, which reports names verbatim:
 * `Bun.Archive#files()` has already rewritten `../a` to `a`.
 * // Usage: const zip = await openZipArchive('tools.zip')
 */
export async function openZipArchive(archivePath: string): Promise<ArchiveReader> {
  let entries: string[];
  try {
    const zip = await ZipFile.open(archivePath);
    try {
      entries = [...zip.keys()];
    } finally {
      await zip.close();
    }
  } catch (caught) {
    throw new Error(`Failed to read archive ${archivePath}: ${describe(caught)}`);
  }

  return {
    entries,
    extract: (destination: string): Promise<void> => extractZipArchive(archivePath, destination),
  };
}

/**
 * Extract a ZIP whose entries the caller has already judged, without listing it again.
 * // Usage: await extractZipArchive('tools.zip', 'tools')
 */
export async function extractZipArchive(archivePath: string, destination: string): Promise<void> {
  // A `Bun.file` rather than bytes: Bun reads the index and streams the entries.
  const archive = new Bun.Archive(Bun.file(archivePath), { format: 'zip' });
  await extractOrThrow(archive, archivePath, destination);
}

async function readTar(archivePath: string): Promise<Bun.Archive> {
  return new Bun.Archive(await Bun.file(archivePath).bytes(), { format: 'tar' });
}

async function extractOrThrow(
  archive: Bun.Archive,
  archivePath: string,
  destination: string
): Promise<void> {
  try {
    await archive.extract(destination);
  } catch (caught) {
    throw new Error(`Failed to extract archive ${archivePath}: ${describe(caught)}`);
  }
}

function describe(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
