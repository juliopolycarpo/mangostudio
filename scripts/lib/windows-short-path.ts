// The 8.3 spelling of a Windows path. `aws-lc-sys` hands its sources to `cl` by that spelling, so
// `__FILE__` embeds it. Dependency-free: `scripts/build-runtime.ts` runs with
// `bun --no-install`.

import { dlopen, FFIType, ptr } from 'bun:ffi';

/**
 * `path` as `GetShortPathNameW` spells it. The path itself on other platforms, when it does not
 * exist, and on a volume that keeps no short names.
 *
 * @example
 * windowsShortPath('C:\\Users\\me\\.cargo'); // → 'C:\\Users\\me\\CARGO~1'
 */
export function windowsShortPath(path: string): string {
  if (process.platform !== 'win32') return path;

  const kernel32 = dlopen('kernel32.dll', {
    GetShortPathNameW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
      returns: FFIType.u32,
    },
  });
  try {
    const longPath = Buffer.from(`${path}\0`, 'utf16le');
    // A short path is never longer than what Windows accepts for a long one.
    const shortPath = Buffer.alloc(32_768 * 2);
    const length = kernel32.symbols.GetShortPathNameW(
      ptr(longPath),
      ptr(shortPath),
      shortPath.length / 2
    );
    return length === 0 ? path : shortPath.toString('utf16le', 0, length * 2);
  } finally {
    kernel32.close();
  }
}
