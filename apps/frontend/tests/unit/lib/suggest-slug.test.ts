import { describe, expect, it } from 'bun:test';

import { suggestSlug } from '@/lib/suggest-slug';

describe('suggestSlug', () => {
  it.each([
    ['My Server', 'my-server'],
    ['  GitHub (work) ', 'github-work'],
    ['Memória e Ação', 'memoria-e-acao'],
    ['日本', ''],
  ])('reads %p as %p', (name, slug) => {
    expect(suggestSlug(name, 64)).toBe(slug);
  });

  it('does not end on the dash the cut lands on', () => {
    expect(suggestSlug('abc def', 4)).toBe('abc');
  });
});
