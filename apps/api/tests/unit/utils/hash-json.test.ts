import { describe, expect, it } from 'bun:test';

import { computeHash, hashJson } from '../../../src/utils/hash';

describe('hashJson', () => {
  it('hashes the serialized value, so preview tokens survive a move of this helper', () => {
    expect(hashJson({ b: 1, a: ['é'] })).toBe(computeHash('{"b":1,"a":["é"]}'));
    expect(hashJson({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  });

  it('tells two key orders apart', () => {
    expect(hashJson({ a: 1, b: 2 })).not.toBe(hashJson({ b: 2, a: 1 }));
  });
});
