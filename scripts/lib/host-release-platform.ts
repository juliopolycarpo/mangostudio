// Which release target the machine running a script is, libc included.

import { existsSync } from 'node:fs';

import type { ReleasePlatformId } from './release-targets';
import { isJsonRecord } from './script-guards';

/**
 * ELF interpreters of the two Linux C libraries, by `process.arch`. The path is
 * fixed per libc and architecture.
 */
const LIBC_LOADERS = {
  x64: {
    musl: ['/lib/ld-musl-x86_64.so.1'],
    glibc: ['/lib64/ld-linux-x86-64.so.2', '/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2'],
  },
  arm64: {
    musl: ['/lib/ld-musl-aarch64.so.1'],
    glibc: ['/lib/ld-linux-aarch64.so.1', '/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1'],
  },
} as const satisfies Record<string, { musl: readonly string[]; glibc: readonly string[] }>;

/**
 * Which C library this Linux host runs, or null when neither can be positively
 * identified.
 *
 * `process.platform` reports `linux` for both, and the difference decides which
 * binaries can execute here. Null is a real answer rather than a failure: a
 * caller treats an unidentified host as matching no release target, because
 * guessing wrong would accept a musl binary as the glibc artifact.
 *
 * The glibc that this very Bun runs on settles it. The loader files come second,
 * for a Bun that does not report it: a glibc host has the musl one too once
 * `musl-tools` is installed. Musl is looked for first, as Alpine can carry a
 * glibc loader (`gcompat`).
 *
 * @example
 * identifyLibc('x64', undefined, existsSync); // → 'musl' on Alpine
 */
export function identifyLibc(
  arch: 'x64' | 'arm64',
  glibcVersion: unknown,
  exists: (path: string) => boolean
): 'glibc' | 'musl' | null {
  if (typeof glibcVersion === 'string' && glibcVersion.length > 0) return 'glibc';
  if (LIBC_LOADERS[arch].musl.some(exists)) return 'musl';
  return LIBC_LOADERS[arch].glibc.some(exists) ? 'glibc' : null;
}

function reportedGlibcVersion(): unknown {
  const report: unknown = process.report?.getReport();
  const header = isJsonRecord(report) ? report.header : undefined;
  return isJsonRecord(header) ? header.glibcVersionRuntime : undefined;
}

/**
 * Release platform this build is running on, or null when the host is not one
 * of the release targets — or is a Linux whose libc could not be identified.
 * // Usage: hostReleasePlatform() // → 'linux-x64' on a CI runner
 */
export function hostReleasePlatform(): ReleasePlatformId | null {
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
  if (!arch) return null;

  switch (process.platform) {
    case 'linux': {
      const libc = identifyLibc(arch, reportedGlibcVersion(), existsSync);
      if (!libc) return null;
      return libc === 'musl' ? `linux-${arch}-musl` : `linux-${arch}`;
    }
    case 'darwin':
      return `darwin-${arch}`;
    case 'win32':
      return `windows-${arch}`;
    default:
      return null;
  }
}
