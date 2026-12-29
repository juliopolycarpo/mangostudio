import { describe, expect, it } from 'bun:test';

import {
  markdownToMdcAdapter,
  MDC_DESCRIPTION_MAX_LENGTH,
  mdcToMarkdownAdapter,
  textUnderGeneratedMdcHeader,
} from '../../../../../src/modules/library/application/adapters/markdown-mdc';

const input = (content: string, from: 'markdown-plain' | 'mdc', to: 'markdown-plain' | 'mdc') => ({
  content,
  kind: 'instruction' as const,
  from,
  to,
  resourceKey: 'instruction:global',
});

describe('Markdown and MDC adapters', () => {
  it('round-trips the body exactly, including a code fence containing a delimiter', async () => {
    const markdown = '# Repository rules\n\n```md\n---\nnot: frontmatter\n```\n';
    const wrapped = await markdownToMdcAdapter.adapt(input(markdown, 'markdown-plain', 'mdc'));
    expect(wrapped.ok).toBe(true);
    if (!wrapped.ok) return;

    const unwrapped = await mdcToMarkdownAdapter.adapt(
      input(wrapped.content, 'mdc', 'markdown-plain')
    );
    expect(unwrapped).toMatchObject({ ok: true, content: markdown });
  });

  it('preserves CRLF body bytes through a round trip', async () => {
    const markdown = '\uFEFF# Repository rules\r\n\r\nKeep this ending.\r\n';
    const wrapped = await markdownToMdcAdapter.adapt(input(markdown, 'markdown-plain', 'mdc'));
    expect(wrapped.ok).toBe(true);
    if (!wrapped.ok) return;
    expect(wrapped.content).toContain('description: "Repository rules"');

    const unwrapped = await mdcToMarkdownAdapter.adapt(
      input(wrapped.content, 'mdc', 'markdown-plain')
    );
    expect(unwrapped).toMatchObject({ ok: true, content: markdown });
  });

  it('synthesizes one-line bounded metadata and reports both added fields', async () => {
    const heading = `# ${'A'.repeat(MDC_DESCRIPTION_MAX_LENGTH + 20)}\n\nBody.`;
    const result = await markdownToMdcAdapter.adapt(input(heading, 'markdown-plain', 'mdc'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const descriptionLine = result.content.split('\n')[1] ?? '';
    const description = JSON.parse(descriptionLine.slice('description: '.length));
    expect(description).not.toContain('\n');
    expect(description).toHaveLength(MDC_DESCRIPTION_MAX_LENGTH);
    expect(description.endsWith('…')).toBe(true);
    expect(result.notes.map((note) => note.field)).toEqual(['description', 'alwaysApply']);
  });

  it('reports every dropped frontmatter field exactly once', async () => {
    const result = await mdcToMarkdownAdapter.adapt(
      input(
        '---\ndescription: "Rule"\nglobs: "*.ts"\nalwaysApply: false\n---\n\n# Body\n',
        'mdc',
        'markdown-plain'
      )
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.content).toBe('# Body\n');
    expect(result.notes.map((note) => note.field)).toEqual(['alwaysApply', 'description', 'globs']);
    expect(new Set(result.notes.map((note) => note.field)).size).toBe(result.notes.length);
  });

  it('rejects plain Markdown presented as an MDC source', async () => {
    const result = await mdcToMarkdownAdapter.adapt(
      input('# No frontmatter\n', 'mdc', 'markdown-plain')
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-source' } });
  });
});

describe('textUnderGeneratedMdcHeader', () => {
  const generated = async (content: string) => {
    const wrapped = await markdownToMdcAdapter.adapt(input(content, 'markdown-plain', 'mdc'));
    if (!wrapped.ok) throw new Error(`expected a wrapped rule | received ${wrapped.error.code}`);
    return wrapped.content;
  };

  it.each([
    '# Rules\n\nKeep it short.\n',
    '\uFEFF# Rules\r\n\r\nKeep.\r\n',
    '\nLeading blank line.',
    '',
  ])('returns the exact text the adapter wrapped: %j', async (content) => {
    expect(textUnderGeneratedMdcHeader(await generated(content))).toBe(content);
  });

  it.each([
    ['an edited description', (rule: string) => rule.replace('"Rules"', '"Other"')],
    ['another flag', (rule: string) => rule.replace('true', 'false')],
    ['an added field', (rule: string) => rule.replace('---\n', '---\nglobs: "*.ts"\n')],
    ['CRLF header lines', (rule: string) => rule.replaceAll('\n', '\r\n')],
    ['a missing blank line', (rule: string) => rule.replace('---\n\n', '---\n')],
    ['no header', () => '# Rules\n'],
  ])('keeps a rule with %s whole', async (_case, edit) => {
    expect(textUnderGeneratedMdcHeader(edit(await generated('# Rules\n')))).toBeUndefined();
  });
});
