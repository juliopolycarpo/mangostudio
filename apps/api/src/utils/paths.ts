import nodePath from 'node:path';

/**
 * Resolves `requestedPath` inside `root`, or null when it would escape.
 *
 * Any route that turns a stored or requested string into a file it reads needs
 * this check, and it is the kind of check that is subtly wrong when written
 * twice: comparing the resolved path with `startsWith(root)` matches a sibling
 * directory whose name merely begins with the root's, so containment is decided
 * on path segments instead. On Windows the way to another drive or to a network
 * share is an absolute path without any `..`, which counts as outside.
 *
 * @param path - The path rules, for a test of another platform's.
 */
export function resolveContainedPath(
  root: string,
  requestedPath: string,
  path: Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve' | 'sep'> = nodePath
): string | null {
  const rootPath = path.resolve(root);
  const filePath = path.resolve(rootPath, requestedPath);
  const relativePath = path.relative(rootPath, filePath);

  const leaves =
    relativePath === '..' ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath);
  return !relativePath || leaves ? null : filePath;
}
