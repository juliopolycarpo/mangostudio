import { expect, it } from 'bun:test';

import { formatTokensCompact } from '@/lib/format-tokens';

it.each([
  [999, '999'],
  [1_000, '1.0k'],
  [9_949, '9.9k'],
  [9_950, '10k'],
  [29_400, '29k'],
  [999_499, '999k'],
  [999_500, '1.0M'],
  [1_250_000, '1.3M'],
])('writes %d tokens as %s', (count, text) => {
  expect(formatTokensCompact(count)).toBe(text);
});
