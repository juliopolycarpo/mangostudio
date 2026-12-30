/**
 * The separator of an absolute path. The runtime that reported the path may run
 * on another system than the hub, so the path itself says which one it uses.
 */
export function separatorOf(path: string): '/' | '\\' {
  return path.startsWith('/') ? '/' : '\\';
}

/**
 * An absolute path and every path above it.
 *
 * // Usage: pathWithAbove('/a/b') // => ['', '/a', '/a/b']
 */
export function pathWithAbove(path: string): string[] {
  const separator = separatorOf(path);
  const names = path.split(separator);
  return names.map((_, index) => names.slice(0, index + 1).join(separator));
}
