import { describe, expect, it } from 'bun:test';

import {
  latestNodeVersionsByMajor,
  normalizeNodeVersion,
  parseExactNodeVersion,
} from '@mangostudio/shared/environments/detection';

describe('exact Node versions', () => {
  it('reads a bare version with or without the v prefix', () => {
    expect(parseExactNodeVersion('v24.18.0')).toEqual({ major: 24, minor: 18, patch: 0 });
    expect(normalizeNodeVersion(' v24.18.0\n')).toBe('24.18.0');
    expect(normalizeNodeVersion('24.18.0')).toBe('24.18.0');
  });

  it('refuses anything around the version', () => {
    for (const value of ['24.18', '24.18.0-rc.1', 'node v24.18.0', '']) {
      expect(parseExactNodeVersion(value), `expected no version for "${value}"`).toBeNull();
      expect(normalizeNodeVersion(value), `expected no version for "${value}"`).toBeNull();
    }
  });
});

describe('latestNodeVersionsByMajor', () => {
  it('keeps the newest version of each major, comparing numbers', () => {
    const index = [
      { version: 'v24.9.0' },
      { version: 'v24.18.0' },
      { version: 'v24.18.1' },
      { version: 'v24.2.9' },
      { version: 'v22.1.0' },
    ];

    expect(latestNodeVersionsByMajor(index)).toEqual(
      new Map([
        [24, '24.18.1'],
        [22, '22.1.0'],
      ])
    );
  });

  it('skips rows without an exact version', () => {
    const index = [null, 'v24.0.0', {}, { version: 24 }, { version: 'v25.0.0-rc.1' }];

    expect(latestNodeVersionsByMajor(index)).toEqual(new Map());
  });

  it('answers null for an index that is not an array', () => {
    for (const index of [undefined, null, 'v24.0.0']) {
      expect(
        latestNodeVersionsByMajor(index),
        `expected null for ${JSON.stringify(index)}`
      ).toBeNull();
    }
  });
});
