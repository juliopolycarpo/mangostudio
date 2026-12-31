// Guards which release target a script takes this machine for.

import { describe, expect, test } from 'bun:test';

import { hostReleasePlatform, identifyLibc } from '../lib/host-release-platform';
import { ALL_BINARY_TARGETS } from '../lib/release-targets';

describe('hostReleasePlatform', () => {
  const supported =
    ['linux', 'darwin', 'win32'].includes(process.platform) &&
    ['x64', 'arm64'].includes(process.arch);

  test.skipIf(!supported)('names the release platform of this operating system and CPU', () => {
    const host = hostReleasePlatform();
    const os = process.platform === 'win32' ? 'windows' : process.platform;
    const expected = `${os}-${process.arch}`;

    expect(host, `expected a ${expected} release platform | received: null`).not.toBeNull();
    expect(ALL_BINARY_TARGETS.map((target) => String(target.arch))).toContain(String(host));
    expect(String(host), `${host} on ${expected}`).toStartWith(expected);
  });

  test.skipIf(supported)('resolves to nothing on an unsupported host', () => {
    expect(hostReleasePlatform()).toBeNull();
  });
});

describe('identifyLibc', () => {
  const MUSL = '/lib/ld-musl-x86_64.so.1';
  const GLIBC = '/lib64/ld-linux-x86-64.so.2';

  test.each([
    ['glibc with musl-tools installed', '2.43', [MUSL, GLIBC], 'glibc'],
    ['glibc whose loader is elsewhere', '2.43', [], 'glibc'],
    ['glibc that Bun does not report', undefined, [GLIBC], 'glibc'],
    ['musl', undefined, [MUSL], 'musl'],
    ['musl with a glibc loader beside it', undefined, [MUSL, GLIBC], 'musl'],
    ['an unknown C library', undefined, [], null],
  ] as const)('recognises %s', (_host, version, files, expected) => {
    const present: readonly string[] = files;
    expect(identifyLibc('x64', version, (path) => present.includes(path))).toBe(expected);
  });
});
