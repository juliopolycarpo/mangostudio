import { describe, expect, it } from 'bun:test';

import { compareText } from '../../../src/lib/compare-text';

describe('compareText', () => {
  it('orders by code unit rather than by locale', () => {
    expect(['b', 'a', 'B', 'a'].sort(compareText)).toEqual(['B', 'a', 'a', 'b']);
  });
});
