import { describe, expect, test } from 'bun:test';

import { canarySourcePrefix } from '../lib/canary-version';

describe('canarySourcePrefix', () => {
  test('names the source SHA digits of a canonical canary version', () => {
    expect(canarySourcePrefix('0.1.0-canary.1234abc')).toBe('1234abc');
    expect(canarySourcePrefix('0.1.0-canary.g0123456')).toBe('0123456');
  });

  test.each([
    ['a release', '0.1.0'],
    ['a leading v', 'v0.1.0-canary.1234abc'],
    ['a short SHA', '0.1.0-canary.1234ab'],
    ['an uppercase SHA', '0.1.0-canary.1234ABC'],
    ['a g before a prefix that needs none', '0.1.0-canary.g1234567'],
    ['an all-digit prefix with a zero and no g', '0.1.0-canary.0123456'],
    ['a root that is no version', '1.x-canary.1234abc'],
  ])('refuses %s', (_case, version) => {
    expect(canarySourcePrefix(version), version).toBeNull();
  });
});
