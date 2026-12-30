import { describe, expect, it } from 'bun:test';

import { renderHook } from '@testing-library/react';

import { useFirstLoad } from '@/hooks/use-first-load';

describe('useFirstLoad', () => {
  it('is true until the first answer and never again', () => {
    const { result, rerender } = renderHook(({ isPending }) => useFirstLoad(isPending), {
      initialProps: { isPending: true },
    });
    const received = [result.current];
    for (const isPending of [true, false, true, false]) {
      rerender({ isPending });
      received.push(result.current);
    }
    expect(received).toEqual([true, true, false, false, false]);
  });
});
