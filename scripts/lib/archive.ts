// Native gzipped-tar reading. `Bun.Archive` replaces the `tar -tzf` / `tar -xzf`
// subprocess pair everywhere this repository *reads* an archive, which also
// retires the Windows path rewriting those calls needed (MSYS tar cannot open a
// backslash path, so every call site carried a `--force-local` plus a
// backslash-to-slash rewrite; libarchive takes the path as given).
//
// Reading only. Archive *creation* stays on `tar` and `zip` — see
// `docs/reference/tooling.md` for the measurements and the reason.
//
// Two limits of the native reader, first found on `1.4.0-canary.1+32e87032b`
// and unchanged on the pinned `1.4.2+744846f84`:
//
// - **gzip or stored only.** A plain `.tar` and a `.tar.gz` are both detected
//   from the bytes, but `.tar.xz` and `.tar.bz2` throw `Unrecognized archive
//   format` where GNU tar would have auto-detected them. Callers that ingest
//   third-party assets have to pin gzipped or uncompressed tarballs.
// - **zip is not readable at all**, so the zip halves of the release lane keep
//   their `unzip`/PowerShell subprocesses. Canary `1.4.6-canary.1+c275db7d8`
//   started reading zip while stable `1.4.5` still refuses it, so this module
//   rejects zip bytes itself: a tar reader that opens zip on one Bun and not on
//   another would let a caller depend on behavior the pinned Bun lacks.
//
// The constructor takes bytes, not a `BunFile`: a lazy `Bun.file()` handle is
// accepted by the `Blob` overload and then fails with `Unrecognized archive
// format`, so every caller here reads the file first.

/** An opened archive: its entry listing, and extraction of the same instance. */
export interface ArchiveReader {
  /**
   * File entries, in archive order. Symlink and directory entries are absent —
   * `Bun.Archive#files()` reports regular files only.
   */
  readonly entries: readonly string[];
  extract(destination: string): Promise<void>;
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
    archive = new Bun.Archive(tarBytesOrThrow(await Bun.file(archivePath).bytes()));
    entries = [...(await archive.files()).keys()];
  } catch (caught) {
    throw new Error(`Failed to read archive ${archivePath}: ${describe(caught)}`);
  }

  return {
    entries,
    extract: async (destination: string): Promise<void> => {
      await extractOrThrow(archive, archivePath, destination);
    },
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
    archive = new Bun.Archive(tarBytesOrThrow(await Bun.file(archivePath).bytes()));
  } catch (caught) {
    throw new Error(`Failed to read archive ${archivePath}: ${describe(caught)}`);
  }
  await extractOrThrow(archive, archivePath, destination);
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

/**
 * Return `bytes` unless they open with a zip signature (`PK` followed by a local
 * file header, an empty-archive end record, or a spanning marker). Throws the
 * same `Unrecognized archive format` message older Bun releases raise for zip.
 * // Usage: new Bun.Archive(tarBytesOrThrow(bytes))
 */
export function tarBytesOrThrow(bytes: Uint8Array): Uint8Array {
  const isZip =
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    bytes[3] === bytes[2] + 1;
  if (isZip) throw new Error('Unrecognized archive format: zip is not a tar archive');
  return bytes;
}

function describe(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
