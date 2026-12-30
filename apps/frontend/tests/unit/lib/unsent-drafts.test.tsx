import { describe, expect, it } from 'bun:test';

import { act, renderHook } from '@testing-library/react';

import {
  discardUnsentDraft,
  keepUnsentDraft,
  readUnsentDraft,
  useUnsentDraft,
} from '../../../src/lib/unsent-drafts';

const EMPTY = { title: '', body: '' };

describe('unsent drafts', () => {
  it('keeps, reads and discards by key', () => {
    keepUnsentDraft('a', 'one');
    expect(readUnsentDraft<string>('a')).toBe('one');
    expect(readUnsentDraft('b')).toBeUndefined();
    discardUnsentDraft('a');
    expect(readUnsentDraft('a')).toBeUndefined();
  });

  it('follows writes made outside the mounted form', () => {
    const { result } = renderHook(() => useUnsentDraft('a', EMPTY));
    act(() => result.current[1]({ title: 't' }));
    expect(result.current[0]).toEqual({ title: 't', body: '' });
    act(() => keepUnsentDraft('a', { title: 'later', body: 'b' }));
    expect(result.current[0]).toEqual({ title: 'later', body: 'b' });
    act(() => discardUnsentDraft('a'));
    expect(result.current[0]).toBe(EMPTY);
  });
});
