import { expect, test } from 'bun:test';

import { ROOT_DIR } from '../lib/config';
import { readText } from './support/read-text';

const TRANSLATED_ROOT = 'docs/pt-br/';

test('docs/README.md lists exactly the pages that have no Portuguese counterpart', () => {
  const listing = Bun.spawnSync(['git', 'ls-files', '-z', '--', 'docs/*.md'], { cwd: ROOT_DIR });
  expect(listing.exitCode, listing.stderr.toString()).toBe(0);
  const pages = listing.stdout.toString().split('\0').filter(Boolean);
  const translated = new Set(
    pages
      .filter((page) => page.startsWith(TRANSLATED_ROOT))
      .map((page) => page.slice(TRANSLATED_ROOT.length))
  );
  const untranslated = pages
    .filter((page) => !page.startsWith(TRANSLATED_ROOT))
    .map((page) => page.slice('docs/'.length))
    .filter((page) => !translated.has(page));
  const coverage = readText('docs/README.md').split(
    '## Portuguese coverage and English fallbacks'
  )[1];
  const listed = [...(coverage ?? '').matchAll(/^\| \[`([^`]+)`\]/gm)].map(([, page]) => page);

  expect(listed.toSorted()).toEqual(untranslated.toSorted());
});
