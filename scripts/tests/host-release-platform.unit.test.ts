// Guards which release target a script takes this machine for.

import { describe, expect, test } from 'bun:test';

import { hostReleasePlatform } from '../lib/host-release-platform';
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
