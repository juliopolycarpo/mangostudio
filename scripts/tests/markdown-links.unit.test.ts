import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { ROOT_DIR } from '../lib/config';

/** Fenced blocks and inline code hold sample links, so blank them and keep the line count. */
function withoutCode(markdown: string): string {
  return markdown
    .replace(/^([ \t]*)(```|~~~)[\s\S]*?^\1\2/gm, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/`[^`\n]*`/g, (code) => ' '.repeat(code.length));
}

/** Anchors GitHub gives a page: one per heading, numbered when repeated, plus explicit ids. */
function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  const prose = markdown.replace(/^([ \t]*)(```|~~~)[\s\S]*?^\1\2/gm, '');
  for (const [, heading = ''] of prose.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  for (const [, id = ''] of prose.matchAll(/(?:id|name)="([^"]+)"/g)) anchors.add(id);
  return anchors;
}

/**
 * Relative links of one page that lead nowhere, as `<page>:<line> <link>: <reason>`.
 * // Usage: brokenLinks('/repo', 'docs/a.md') -> ['docs/a.md:3 b.md: no such file']
 */
function brokenLinks(root: string, page: string): string[] {
  const path = join(root, page);
  const text = withoutCode(readFileSync(path, 'utf8'));
  const links = [
    ...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g),
    ...text.matchAll(/^\s*\[[^\]]+\]:\s+(\S+)/gm),
    ...text.matchAll(/(?:href|src|srcset)="([^"]+)"/g),
  ];
  return links.flatMap((match) => {
    const link = match[1] ?? '';
    if (/^(?:[a-z][a-z+.-]*:|\/\/)/i.test(link)) return [];
    const [file = '', anchor] = link.split('#');
    const name = decodeURIComponent(file.split('?')[0] ?? '');
    const target = name.startsWith('/') ? join(root, name) : resolve(dirname(path), name);
    const at = `${page}:${text.slice(0, match.index).split('\n').length} ${link}`;
    if (name !== '' && !existsSync(target)) return [`${at}: no such file`];
    const linked = name === '' ? path : target;
    if (!anchor || !linked.endsWith('.md')) return [];
    return anchorsOf(readFileSync(linked, 'utf8')).has(decodeURIComponent(anchor))
      ? []
      : [`${at}: no such heading`];
  });
}

test('every relative link in a tracked Markdown file leads to a file and a heading', () => {
  const listing = Bun.spawnSync(['git', 'ls-files', '-z', '--', '*.md'], { cwd: ROOT_DIR });
  expect(listing.exitCode, listing.stderr.toString()).toBe(0);
  const pages = listing.stdout
    .toString()
    .split('\0')
    .filter((page) => page !== '' && existsSync(join(ROOT_DIR, page)));
  expect(pages, 'tracked Markdown files').toContain('README.md');
  const broken = pages.flatMap((page) => brokenLinks(ROOT_DIR, page));
  expect(broken, `expected no broken relative link | received: ${broken.join(', ')}`).toEqual([]);
});
