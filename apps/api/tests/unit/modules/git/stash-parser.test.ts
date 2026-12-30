import { describe, expect, it } from 'bun:test';

import { parseStashList } from '../../../../src/modules/git/domain/stash-parser';

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(64);

describe('parseStashList', () => {
  it('extracts hashes, indexes, branches, and messages from named and automatic stashes', () => {
    expect(
      parseStashList(
        `${HASH_A}\0stash@{0}\0On feat/write: preserve panel work\n` +
          `${HASH_B}\0stash@{1}\0WIP on main: 0123456 initial commit\n`
      )
    ).toEqual([
      { hash: HASH_A, index: 0, branch: 'feat/write', message: 'preserve panel work' },
      { hash: HASH_B, index: 1, branch: 'main', message: '0123456 initial commit' },
    ]);
  });

  it('keeps an unfamiliar subject as the message and ignores malformed selectors', () => {
    expect(
      parseStashList(`${HASH_A}\0stash@{3}\0custom subject\n${HASH_B}\0not-a-stash\0ignored\n`)
    ).toEqual([{ hash: HASH_A, index: 3, message: 'custom subject' }]);
  });

  it('returns an empty list for empty output', () => {
    expect(parseStashList('')).toEqual([]);
  });
});
