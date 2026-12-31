import { describe, expect, it } from 'bun:test';

import { expectCount, expectRetained } from '../../support/expect-outcomes';

describe('expectCount and expectRetained', () => {
  it('names the expected and received counts, with the unit when given', () => {
    expect(() => expectCount('page', 2, 2)).not.toThrow();
    expect(() => expectCount('page', 2, 3)).toThrow('expected page: 2 | received: 3');
    expect(() => expectCount('page', 2, 3, 'images')).toThrow(
      'expected page: 2 images | received: 3'
    );
    expect(() => expectRetained('hot key', false)).toThrow(
      'expected hot key retained: true | received: false'
    );
  });
});
