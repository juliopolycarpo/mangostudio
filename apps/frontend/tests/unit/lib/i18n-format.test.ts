/**
 * The relative-time helper, and the formatter cache behind it.
 *
 * The cache is not an optimization nobody can observe: the command palette maps
 * every chat in the account through here before its overlay paints, so the
 * construction count per locale is the thing worth pinning down.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { Glob } from 'bun';

import {
  formatClockTime,
  formatDateTime,
  formatMessage,
  formatRelativeTime,
} from '@/lib/i18n-format';

const SRC = join(import.meta.dir, '../../../src');

const NOW = Date.UTC(2026, 7, 24, 12, 0, 0);
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** Counts constructions while `run` executes, then puts `Intl` back. */
function countFormatters(run: () => void): number {
  const original = Intl.RelativeTimeFormat;
  let constructed = 0;
  class Counting extends original {
    constructor(locale?: Intl.LocalesArgument, options?: Intl.RelativeTimeFormatOptions) {
      super(locale, options);
      constructed += 1;
    }
  }
  (Intl as { RelativeTimeFormat: typeof Intl.RelativeTimeFormat }).RelativeTimeFormat = Counting;
  try {
    run();
  } finally {
    (Intl as { RelativeTimeFormat: typeof Intl.RelativeTimeFormat }).RelativeTimeFormat = original;
  }
  return constructed;
}

describe('formatMessage', () => {
  it('substitutes named placeholders and leaves unknown ones readable', () => {
    expect(formatMessage('New chat with {runner}', { runner: 'codex' })).toBe(
      'New chat with codex'
    );
    expect(formatMessage('New chat with {runner}')).toBe('New chat with {runner}');
  });

  it.each(['$&', '$$', '$`', "$'", '$1', '{path}'])('inserts %s as written', (value) => {
    expect(formatMessage('Open {branch} in {path}', { branch: value, path: '/repo' })).toBe(
      `Open ${value} in /repo`
    );
  });
});

describe('message template policy', () => {
  // `template.replace('{name}', value)` reads `$&`, `$$`, `` $` `` and `$'` in the
  // value as patterns, so a branch called `fix$$x` was shown and stashed as `fix$x`.
  const HAND_FILLED = /\.replace(?:All)?\(\s*(?:['"`]|\/\\?)\{\w+\\?\}/g;

  /** Each `file:line  call` in `source` that fills a `{name}` placeholder by hand. */
  function handFilledPlaceholders(file: string, source: string): string[] {
    return [...source.matchAll(HAND_FILLED)].map(
      (match) => `${file}:${source.slice(0, match.index).split('\n').length}  ${match[0]}`
    );
  }

  it.each([
    `label.replace('{name}', name)`,
    `label.replaceAll("{name}", name)`,
    'label.replace(`{name}`, name)',
    `label.replace(\n  '{name}',\n  name\n)`,
    `label.replace(/{name}/g, name)`,
    String.raw`label.replace(/\{name\}/g, name)`,
  ])('recognizes the hand-filled placeholder in %j', (source) => {
    expect(handFilledPlaceholders('a.ts', source)).toHaveLength(1);
  });

  it('fills every template in src through formatMessage', async () => {
    const files = [...new Glob('**/*.{ts,tsx}').scanSync({ cwd: SRC })].sort();
    const found: string[] = [];
    for (const file of files) {
      found.push(...handFilledPlaceholders(file, await Bun.file(join(SRC, file)).text()));
    }

    expect(files.length, `expected source files under ${SRC} | received none`).toBeGreaterThan(0);
    expect(
      found.join('\n'),
      'expected formatMessage(template, { name }) from @/lib/i18n-format | received .replace calls'
    ).toBe('');
  });
});

describe('formatClockTime', () => {
  // Shapes, not exact strings: the hour depends on the machine's time zone,
  // the clock convention does not.
  it('uses a 12-hour clock with a meridiem in English', () => {
    expect(formatClockTime(NOW, 'en')).toMatch(/^\d{1,2}:\d{2}\s(AM|PM)$/);
  });

  it('uses a 24-hour clock in Portuguese instead of an English meridiem', () => {
    expect(formatClockTime(NOW, 'pt-BR')).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe('formatRelativeTime', () => {
  it('picks the largest unit that fits', () => {
    expect(formatRelativeTime(NOW - 2 * DAY, 'en', NOW)).toBe('2 days ago');
    expect(formatRelativeTime(NOW - 5 * MINUTE, 'en', NOW)).toBe('5 minutes ago');
    expect(formatRelativeTime(NOW, 'en', NOW)).toBe('now');
  });

  it('counts whole units, so the largest one never overflows', () => {
    expect(formatRelativeTime(NOW - 60 * MINUTE + 1000, 'en', NOW)).toBe('59 minutes ago');
    expect(formatRelativeTime(NOW - DAY + 1000, 'en', NOW)).toBe('23 hours ago');
    expect(formatRelativeTime(NOW - 500, 'en', NOW)).toBe('now');
  });

  it('constructs one formatter per locale, however many rows go through it', () => {
    // Locales nothing else in the suite touches, so the shared cache cannot
    // make this vacuous by already holding an entry.
    const constructed = countFormatters(() => {
      for (let index = 0; index < 20; index += 1) {
        formatRelativeTime(NOW - index * DAY, 'en-AU', NOW);
      }
    });

    expect(constructed).toBe(1);
  });

  it('keeps a separate formatter per locale', () => {
    const constructed = countFormatters(() => {
      formatRelativeTime(NOW - DAY, 'en-NZ', NOW);
      formatRelativeTime(NOW - DAY, 'en-IE', NOW);
    });

    expect(constructed).toBe(2);
    expect(formatRelativeTime(NOW - 5 * MINUTE, 'pt-BR', NOW)).toBe('há 5 minutos');
  });
});

const TIMESTAMP = 1_700_000_000_000;

describe('formatDateTime', () => {
  it('uses the selected language and clock convention across locale switches', () => {
    const english = formatDateTime(TIMESTAMP, 'en');
    const portuguese = formatDateTime(TIMESTAMP, 'pt-BR');

    expect(english).toMatch(/^Nov \d{1,2}, 2023/);
    expect(english).toMatch(/\d{1,2}:\d{2}\s(AM|PM)$/);
    expect(portuguese).toMatch(/^\d{1,2} de nov\. de 2023/);
    expect(portuguese).toMatch(/\d{2}:\d{2}$/);
    expect(portuguese).not.toMatch(/AM|PM/);
    expect(formatDateTime(TIMESTAMP, 'en')).toBe(english);
  });

  it('keeps the viewer timezone when selecting the language', () => {
    const timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const expected = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: timezone,
    }).format(TIMESTAMP);

    expect(formatDateTime(TIMESTAMP, 'pt-BR')).toBe(expected);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8_640_000_000_000_001])(
    'retains the Intl RangeError for invalid timestamp %s',
    (timestamp) => {
      expect(() => formatDateTime(timestamp, 'en')).toThrow(RangeError);
      expect(() => formatDateTime(timestamp, 'pt-BR')).toThrow(RangeError);
    }
  );
});
