/**
 * A Markdown column written `---:` reaches the page as `<td align="right">`, and
 * a stylesheet rule that matches that cell and sets `text-align` overrides it.
 * happy-dom does not apply the attribute to computed style, so this checks which
 * of the stylesheet's `text-align` rules match the cell.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

const MARKDOWN_CSS = join(import.meta.dir, '../../src/styles/markdown-content.css');

async function textAlignSelectorsMatching(cell: Element): Promise<string[]> {
  const css = (await Bun.file(MARKDOWN_CSS).text()).replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{[^{}]*\btext-align\s*:[^{}]*\}/g)]
    .flatMap((rule) => (rule[1] ?? '').split(','))
    .map((selector) => selector.trim())
    .filter((selector) => cell.matches(selector));
}

function tableCell(tag: 'th' | 'td', align: string | null): Element {
  const root = document.createElement('div');
  root.className = 'markdown-content';
  const attribute = align ? ` align="${align}"` : '';
  root.innerHTML = `<table><tbody><tr><${tag}${attribute}>1</${tag}></tr></tbody></table>`;
  const cell = root.querySelector(tag);
  if (!cell) throw new Error(`expected a <${tag}> in the table | received: ${root.innerHTML}`);
  return cell;
}

describe('markdown-content.css table alignment', () => {
  for (const tag of ['th', 'td'] as const) {
    it(`leaves an aligned <${tag}> to its align attribute`, async () => {
      for (const align of ['right', 'center']) {
        expect(await textAlignSelectorsMatching(tableCell(tag, align))).toEqual([]);
      }
    });

    it(`aligns a plain <${tag}> left`, async () => {
      expect(await textAlignSelectorsMatching(tableCell(tag, null))).toEqual([
        `.markdown-content ${tag}:not([align])`,
      ]);
    });
  }
});
