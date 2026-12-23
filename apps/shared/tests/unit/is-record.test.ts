import { describe, expect, it } from 'bun:test';

import { isRecord } from '../../src/utils/is-record';

describe('isRecord', () => {
  it('accepts objects, with or without keys', () => {
    expect([{}, { a: 1 }].map(isRecord)).toEqual([true, true]);
  });

  it('refuses null, arrays and scalars', () => {
    expect([null, [], [{}], 'text', 1, undefined].map(isRecord)).not.toContain(true);
  });
});
