/**
 * Finds the file an `/uploads/` path names. Every reader that takes such a path
 * from a request goes through here, so none of them can leave the directory.
 */

import type { Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { sep } from 'node:path';

import { resolveContainedPath } from '../../../utils/paths';

/** An upload that exists as a regular file inside the uploads directory. */
export interface ResolvedUploadedFile {
  filePath: string;
  stats: Stats;
}

/**
 * True when every segment of `requestedPath` could be a stored upload name.
 *
 * Empty and `.`-leading segments are refused: no upload writer produces them
 * (attachment segments are sanitized, image uploads are timestamp-named), and
 * refusing them keeps dotfiles such as `.env` or `.git` unreachable. A NUL
 * truncates the path at the syscall boundary and a backslash is a separator on
 * Windows, so neither can appear inside a segment.
 */
function isServableUploadPath(requestedPath: string): boolean {
  return requestedPath
    .split('/')
    .every((segment) => segment !== '' && !segment.startsWith('.') && !/[\\\0]/.test(segment));
}

/** `realpath`, or null when the path does not resolve. */
function realpathOrNull(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}

/**
 * Resolves the upload `requestedPath` names inside `uploadsDir`, or null when
 * it is not a regular file contained in that directory.
 *
 * `requestedPath` is what follows `/uploads/`, already percent-decoded, so it
 * is not decoded again. The lexical check rejects
 * `..%2f` traversal; the realpath comparison rejects a symlink inside the
 * directory that resolves outside it. Both ends are resolved per request, so a
 * symlinked uploads directory works and one created after startup is found.
 *
 * @example
 * const file = await resolveUploadedFile('/data/uploads', 'Chat_abc/1710000000000/photo.png');
 * if (file) console.log(file.filePath, file.stats.size);
 */
export async function resolveUploadedFile(
  uploadsDir: string,
  requestedPath: string
): Promise<ResolvedUploadedFile | null> {
  if (!isServableUploadPath(requestedPath)) return null;
  const candidate = resolveContainedPath(uploadsDir, requestedPath);
  if (!candidate) return null;

  const [rootReal, fileReal] = await Promise.all([
    realpathOrNull(uploadsDir),
    realpathOrNull(candidate),
  ]);
  if (!rootReal || !fileReal?.startsWith(rootReal + sep)) return null;

  const stats = await stat(fileReal).catch(() => null);
  return stats?.isFile() ? { filePath: fileReal, stats } : null;
}
