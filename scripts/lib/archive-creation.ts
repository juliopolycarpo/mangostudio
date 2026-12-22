// Native archive writing with `Bun.Archive`. Every member is a lazy `Bun.file()`
// entry, so Bun streams it from disk and records the file's modification time:
// identical inputs produce identical bytes (the gzip header carries no
// timestamp), and no `tar`, `zip` or PowerShell has to exist on the host.

import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

/** One file to store: where it is on disk and what it is called in the archive. */
export interface ArchiveMember {
  /** Relative, `/`-separated name inside the archive. */
  readonly name: string;
  readonly path: string;
  /** Unix permissions to record. Absent keeps the permissions on disk. */
  readonly mode?: number;
}

/**
 * `tar` is stored, `tar.gz` is gzipped, `zip` is deflated. `level` is the
 * compression level (Bun's default is 6).
 */
export interface ArchiveWriteOptions {
  readonly format: 'tar' | 'tar.gz' | 'zip';
  readonly level?: number;
}

/**
 * Collect the regular files at `path`, named under `name`: the file itself, or
 * every file below a directory in sorted order. An empty `name` puts a
 * directory's contents at the archive root. Symlinks and special files throw,
 * because `Bun.file()` would silently store what a link points at.
 * // Usage: archiveMembers(join(root, 'dist-npm'), 'dist-npm')
 */
export function archiveMembers(path: string, name: string): ArchiveMember[] {
  const stats = lstatSync(path);
  if (stats.isFile()) return [{ name: name || basename(path), path }];
  if (!stats.isDirectory()) {
    throw new Error(
      `Cannot archive ${path}: expected a regular file or a directory | received ${
        stats.isSymbolicLink() ? 'a symlink' : 'a special file'
      }`
    );
  }
  return readdirSync(path)
    .sort()
    .flatMap((child) => archiveMembers(join(path, child), name ? `${name}/${child}` : child));
}

/**
 * Write `members` to `archivePath`, in the order given. A repeated name throws
 * rather than letting the last member win.
 * // Usage: await writeArchive('out.zip', [{ name: 'tool', path, mode: 0o755 }], { format: 'zip' })
 */
export async function writeArchive(
  archivePath: string,
  members: readonly ArchiveMember[],
  options: ArchiveWriteOptions
): Promise<void> {
  const entries = new Map<string, { data: Blob; mode?: number }>();
  for (const { name, path, mode } of members) {
    if (entries.has(name)) {
      throw new Error(
        `Cannot write ${archivePath}: expected unique names | received ${name} twice`
      );
    }
    const data = Bun.file(path);
    entries.set(name, mode === undefined ? { data } : { data, mode });
  }

  const { format, level } = options;
  let settings: Bun.ArchiveOptions | Bun.ZipArchiveOptions | undefined;
  if (format === 'zip') settings = { format, level };
  if (format === 'tar.gz') settings = { compress: 'gzip', level };
  await Bun.Archive.write(archivePath, Object.fromEntries(entries), settings);
}
