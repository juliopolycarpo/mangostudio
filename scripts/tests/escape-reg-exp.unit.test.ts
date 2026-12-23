import { expect, test } from 'bun:test';

import { escapeRegExp } from '../lib/escape-reg-exp';

test('makes every special character match only itself', () => {
  const special = String.raw`.*+?^${'$'}{}()|[]\a-z`;

  expect(new RegExp(`^${escapeRegExp(special)}$`).test(special)).toBe(true);
  expect(new RegExp(`^${escapeRegExp('1.2')}$`).test('1x2')).toBe(false);
});
