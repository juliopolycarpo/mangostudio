import nodePath from 'node:path';

type ContainmentRules = Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'sep'>;

/**
 * Whether `child` is `parent` itself or lies under it. Lexical: resolve links first when
 * they matter.
 *
 * Containment is decided on path segments: comparing with `startsWith(parent)` matches a
 * sibling whose name merely begins with the parent's, and only a whole `..` segment leaves
 * it, so a folder named `..x` is inside. On Windows the way to another drive or to a
 * network share is an absolute path without any `..`, which counts as outside.
 *
 * @param path - The path rules, for a test of another platform's.
 * @example isInside('/srv/.mango', '/srv/.mango/..old/b'); // true
 */
export function isInside(
  parent: string,
  child: string,
  path: ContainmentRules = nodePath
): boolean {
  const way = path.relative(parent, child);
  return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
}

/**
 * Resolves `requestedPath` inside `root`, or null when it would escape or names the root
 * itself. Any route that turns a stored or requested string into a file it reads needs
 * this check.
 *
 * @param path - The path rules, for a test of another platform's.
 */
export function resolveContainedPath(
  root: string,
  requestedPath: string,
  path: ContainmentRules & Pick<typeof nodePath, 'resolve'> = nodePath
): string | null {
  const rootPath = path.resolve(root);
  const filePath = path.resolve(rootPath, requestedPath);
  // Only the root itself counts as inside in both directions.
  const below = isInside(rootPath, filePath, path) && !isInside(filePath, rootPath, path);
  return below ? filePath : null;
}
