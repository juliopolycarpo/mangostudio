import { describe, expect, it } from 'bun:test';

import { changedFields, rebaseDraft } from '@/lib/rebase-draft';

describe('changedFields', () => {
  it('names only the edited fields, compared by content', () => {
    expect(
      changedFields({ zone: 'UTC', tags: ['a'], limit: 1 }, { zone: 'UTC', tags: ['a'], limit: 2 })
    ).toEqual({ limit: 2 });
  });

  it('counts a field set back to its first value after another value was sent', () => {
    expect(changedFields({ zone: 'UTC' }, { zone: 'UTC' }, { zone: 'Asia/Tokyo' })).toEqual({
      zone: 'UTC',
    });
  });

  it('keeps a cleared field as an edit', () => {
    const base: { limit?: number } = { limit: 1 };
    expect(Object.keys(changedFields(base, {}))).toEqual(['limit']);
  });
});

describe('rebaseDraft', () => {
  it('keeps the edited fields and takes the newer value of the others', () => {
    expect(rebaseDraft({ a: 1, b: 1 }, { a: 2, b: 1 }, { a: 3, b: 3 })).toEqual({ a: 2, b: 3 });
  });
});
