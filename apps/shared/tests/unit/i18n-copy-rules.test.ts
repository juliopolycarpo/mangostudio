/**
 * The copy rules of `docs/design/patterns.md`, held to both dictionaries so a
 * new string cannot quietly break them: one ellipsis character, one product
 * name, and the badge words sentence-cased (the CSS no longer upper-cases them).
 */

import { describe, expect, it } from 'bun:test';

import { en, ptBR } from '../../src/i18n';

type Tree = { readonly [key: string]: string | Tree };

function leaves(tree: Tree, prefix = ''): Array<[path: string, value: string]> {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [[`${prefix}${key}`, value] as [string, string]]
      : leaves(value, `${prefix}${key}.`)
  );
}

const dictionaries = { en, 'pt-BR': ptBR } as const;

describe.each(Object.entries(dictionaries))('%s copy rules', (_locale, messages) => {
  const entries = leaves(messages as Tree);

  it('writes the ellipsis as the single character, never three dots', () => {
    const offenders = entries.filter(([, value]) => value.includes('...')).map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('spells the product MangoStudio, one word', () => {
    const offenders = entries
      .filter(([, value]) => /mango\s+studio/i.test(value))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it('names the settings page that adds a model key wherever it says to add one', () => {
    const page = `→ ${messages.settings.tabs.connectors}`;
    expect(messages.onboarding.agents.noModels).toContain(page);
    expect(messages.environments.overview.setup.agent.explanation).toContain(page);
  });

  it('capitalises the file change badges, which render exactly as written', () => {
    const { opCreate, opOverwrite, opUpdate, opDelete, opMove } = messages.tools.diff;
    for (const badge of [opCreate, opOverwrite, opUpdate, opDelete, opMove]) {
      expect(badge.charAt(0)).toBe(badge.charAt(0).toUpperCase());
      expect(badge.slice(1)).toBe(badge.slice(1).toLowerCase());
    }
  });
});

describe('dictionary parity', () => {
  it('keeps en and pt-BR on exactly the same keys', () => {
    // Sorted: `en` is assembled from its eager part and the feature namespaces,
    // so its top-level order differs from pt-BR's single file. The key set is the contract.
    const enKeys = leaves(en as Tree)
      .map(([path]) => path)
      .sort();
    const ptKeys = leaves(ptBR as Tree)
      .map(([path]) => path)
      .sort();
    expect(enKeys).toEqual(ptKeys);
  });
});
