// Which release target the machine running a script is, libc included.

import { existsSync } from 'node:fs';

import type { ReleasePlatformId } from './release-targets';
import { isJsonRecord } from './script-guards';

/**
 * ELF interpreters that identify a Linux host's C library, by `process.arch`.
 *
 * The path is fixed per libc and architecture, so finding one is a positive
 * identification rather than an inference from something correlated with it.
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
 * Loader paths are checked before Bun's own report, and the musl loader before
 * the glibc one: `glibcVersionRuntime` is a useful third signal for a layout the
 * two lists do not cover, but a Bun that stopped populating it would otherwise
 * make every glibc host look unidentifiable.
 */
function hostLibc(arch: 'x64' | 'arm64'): 'glibc' | 'musl' | null {
  const loaders = LIBC_LOADERS[arch];
  if (loaders.musl.some((path) => existsSync(path))) return 'musl';
  if (loaders.glibc.some((path) => existsSync(path))) return 'glibc';

  const report: unknown = process.report?.getReport();
  const header = isJsonRecord(report) ? report.header : undefined;
  const glibcVersion = isJsonRecord(header) ? header.glibcVersionRuntime : undefined;
  return typeof glibcVersion === 'string' && glibcVersion.length > 0 ? 'glibc' : null;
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
      const libc = hostLibc(arch);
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
