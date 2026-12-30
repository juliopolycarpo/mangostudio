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

/** Counted texts that need no singular form. */
const NEVER_SHOWN_FOR_ONE = new Set([
  'environments.entities.runtime.implementation', // A runtime has dozens of methods.
  'environments.install.chainDescription', // One command has `confirmDescription`.
  'environments.machine.doctor.checks.core.detail.frontendEmbeddedFiles', // A whole bundle.
  'environments.machine.logs.truncated', // Only once the log is longer than the tail.
  'environments.runtimes.aliasReachable', // Only beside a second path.
  'environments.runtimes.versionCount', // One version has `singleVersion`.
  'settings.logs.externalAgentDiscovery.attempts', // Only after a second attempt.
  'tools.diff.appliedCount', // Only for a repeated replacement.
]);

/** The keys that may hold the singular of `path`: `xOne`, or `item` for `items`. */
function singularPaths(path: string): string[] {
  return [`${path.replace(/(?:Other|Many)$/, '')}One`, path.replace(/s$/, '')];
}

describe('counted nouns', () => {
  it.each(Object.entries(dictionaries))(
    '%s: has a singular form for each count and plural',
    (_locale, messages) => {
      const entries = leaves(messages as Tree);
      const paths = new Set(entries.map(([path]) => path));
      const offenders = entries
        .filter(([path, value]) => {
          if (path.endsWith('One') || NEVER_SHOWN_FOR_ONE.has(path)) return false;
          const counts =
            /\{(?:count|files)\} (?!(?:this|mais)\b)(?:[\p{Ll}-]+ )?\p{Ll}+s(?!\p{L})/u.test(value);
          return counts && !singularPaths(path).some((one) => one !== path && paths.has(one));
        })
        .map(([path]) => path);
      expect(offenders).toEqual([]);
    }
  );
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
