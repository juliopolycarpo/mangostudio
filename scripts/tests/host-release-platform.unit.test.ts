// Guards which release target a script takes this machine for.

import { describe, expect, test } from 'bun:test';

import { hostReleasePlatform, identifyLibc } from '../lib/host-release-platform';
import { ALL_BINARY_TARGETS } from '../lib/release-targets';

describe('hostReleasePlatform', () => {
  test('resolves to a release platform on this operating system and CPU, or to nothing', () => {
    const host = hostReleasePlatform();
    if (host === null) return;

    const os = process.platform === 'win32' ? 'windows' : process.platform;
    expect(ALL_BINARY_TARGETS.map((target) => target.arch)).toContain(host);
    expect(host.startsWith(`${os}-${process.arch}`), `${host} on ${os}-${process.arch}`).toBe(true);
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
