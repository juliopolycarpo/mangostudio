// One containment rule for the scripts. No imports beyond Node, so every script
// can use it, the ones that run before an install included.

import { isAbsolute, relative, sep } from 'node:path';

/**
 * Whether `child` is `parent` itself or lies under it. Lexical: resolve links
 * first when they matter.
 *
 * Only a whole `..` segment leaves the parent, so a folder named `..x` is inside.
 * The way to another Windows drive has no `..` at all and is absolute instead.
 *
 * @example
 * isInside('/repo', '/repo/..cache/a'); // true
 * isInside('/repo', '/repo-other'); // false
 */
export function isInside(parent: string, child: string): boolean {
  const way = relative(parent, child);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}
