import { describe, expect, it } from 'bun:test';

import {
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
