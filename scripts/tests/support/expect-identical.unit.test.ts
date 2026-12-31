import { describe, expect, it } from 'bun:test';

import { expectIdentical } from './expect-identical';

describe('expectIdentical', () => {
  it('names the area only when one is given', () => {
    expect(() => expectIdentical('pid', 1, 1)).not.toThrow();
    expect(() => expectIdentical('pid', 1, 2)).toThrow(/^expected pid: 1 \| received: 2$/);
    expect(() => expectIdentical('pid', 1, 2, 'guardian')).toThrow(
      '(guardian): expected pid: 1 | received: 2'
    );
  });
});
