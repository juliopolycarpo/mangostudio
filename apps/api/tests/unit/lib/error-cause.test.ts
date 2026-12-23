import { describe, expect, it } from 'bun:test';

import { firstInCauseChain } from '../../../src/lib/error-cause';

/** Nested errors named by position: `link-0` wraps `link-1` and so on. */
function chainOf(length: number): Error {
  let error = new Error(`link-${length - 1}`);
  for (let index = length - 2; index >= 0; index -= 1) {
    error = new Error(`link-${index}`, { cause: error });
  }
  return error;
}

const named = (name: string) => (link: Error) => (link.message === name ? name : undefined);

describe('firstInCauseChain', () => {
  it('prefers the outermost link that answers', () => {
    expect(firstInCauseChain(chainOf(3), (link) => link.message)).toBe('link-0');
    expect(firstInCauseChain(chainOf(3), named('link-2'))).toBe('link-2');
  });

  it('looks at four links and no further', () => {
    expect(firstInCauseChain(chainOf(5), named('link-3'))).toBe('link-3');
    expect(firstInCauseChain(chainOf(5), named('link-4'))).toBeUndefined();
  });

  it('ends on a cyclic cause and on a cause that is not an error', () => {
    const cyclic = new Error('cyclic');
    cyclic.cause = cyclic;
    expect(firstInCauseChain(cyclic, named('missing'))).toBeUndefined();
    expect(firstInCauseChain(new Error('outer', { cause: 'text' }), named('text'))).toBeUndefined();
    expect(firstInCauseChain('text', () => 'picked')).toBeUndefined();
  });
});
