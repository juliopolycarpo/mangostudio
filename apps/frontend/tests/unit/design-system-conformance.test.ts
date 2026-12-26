/**
 * The flat design system, enforced as text.
 *
 * `docs/design/` is the contract; this is what keeps it a contract. Tailwind
 * cannot tell a class that belongs to the system from one that is simply
 * absent, and that is the dangerous half: the theme in `index.css` empties the
 * radius, shadow and type scales it replaces, so `rounded-2xl` or `text-lg`
 * compiles to *nothing* and the element silently loses its radius or size —
 * past `check`, past every component test, and into a screenshot nobody takes.
 * The same goes for the Material-era colour names this migration retired.
 *
 * So the scan reads every source file as text and fails with `file:line` for
 * anything outside the vocabulary. To keep a deliberate exception, add it to
 * {@link ALLOWED} with the reason — an exception that cannot say why is a bug.
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { Glob } from 'bun';

const SRC = join(import.meta.dir, '../../src');

interface Rule {
  /** What the rule protects, quoted back in the failure message. */
  readonly why: string;
  readonly pattern: RegExp;
  /**
   * A cheap test that is true wherever `pattern` can match: a plain literal or alternation with no
   * lookaround and no `\s`, run on the raw file. Blanking a comment turns its characters into
   * spaces, which a lookaround or `\s` in `pattern` can match but the raw text does not show, so
   * the needle must not depend on either. A file without a hit skips the rule's full scan, which
   * costs about ten times as much on the whole tree. `scanSource` tests plant one violation per
   * rule, so a needle that drifted from its pattern fails there. A rule that reads comments scans
   * the raw text anyway and has no need for one.
   */
  readonly needle?: RegExp;
  /** Comments describing a retired token are stale documentation, so some rules read them too. */
  readonly includeComments?: boolean;
  /** Class strings live in TypeScript; a stylesheet may use the property the rule bans. */
  readonly sourceOnly?: boolean;
}

/** A class token, with its variants, as Tailwind would scan it. */
const VARIANTS = String.raw`(?:[\w\[\]=&>*\-.()]+:)*`;
const COLOR_UTILS = `(?:bg|text|border(?:-[trblxy])?|ring|divide|outline|fill|stroke|from|via|to|shadow|decoration|accent|caret|placeholder)`;
const SEMANTIC_COLORS = `(?:fg|fg-muted|fg-subtle|stroke|stroke-strong|canvas|sidebar|surface|surface-raised|control|control-hover|control-pressed|fill-hover|fill-pressed|fill-selected|accent|accent-hover|accent-pressed|accent-fg|accent-subtle|on-accent|focus|success|success-subtle|warning|warning-subtle|danger|danger-subtle|danger-solid|on-danger|info|info-subtle|scrim|scrim-media|on-scrim-media|fill-media-hover|fill-media-pressed|agent-[a-z]+)`;
const edge = (body: string) =>
  new RegExp(String.raw`(?<![\w\-/])${VARIANTS}${body}(?![\w\-])`, 'g');

const RULES: readonly Rule[] = [
  {
    why: 'Material-era colour vocabulary was retired — use the tokens in docs/design/foundations.md',
    includeComments: true,
    pattern: new RegExp(
      [
        `surface-container`,
        String.raw`\bon-surface\b`,
        String.raw`\bon-primary\b`,
        String.raw`\bon-background\b`,
        `outline-variant`,
        `primary-container`,
        `accent-muted`,
        `surface-dim`,
        `--color-(?:primary|error|tertiary|background|outline|on-(?:surface|primary|background|error)|surface-c)`,
        String.raw`\b${COLOR_UTILS}-(?:primary|error|tertiary|background|outline)(?![\w\-])`,
      ].join('|'),
      'g'
    ),
  },
  {
    why: 'glass and gradients are not part of the flat system — use surface-raised + stroke, or a solid fill',
    includeComments: true,
    pattern:
      /glass-(?:panel|elevated|bg|border|ring|shadow)|--glass-|backdrop-blur|backdrop-filter|\b(?:bg|from|via|to)-gradient|(?:linear|radial|conic)-gradient|--gradient-/g,
  },
  {
    why: 'one interface family: Manrope and the headline/body/label font roles were retired',
    includeComments: true,
    pattern: /\bfont-(?:headline|body|label)\b|--font-(?:headline|body|label)\b|manrope/gi,
  },
  {
    why: 'radii are xs/sm/md/lg (4/6/8/12) plus rounded-full for status — larger names compile to nothing',
    pattern: edge(
      String.raw`rounded(?:-(?:[trbl]|tl|tr|bl|br|s|e|ss|se|es|ee))?(?:-(?:xl|2xl|3xl|4xl)|(?=["'\`\s}]))`
    ),
    needle: /rounded/,
  },
  {
    why: 'shadows exist only as shadow-popover and shadow-dialog (floating surfaces)',
    pattern: edge(
      String.raw`(?:shadow(?:-(?:sm|md|lg|xl|2xl|inner|xs))?(?=["'\`\s}])|drop-shadow(?:-\w+)?)`
    ),
    needle: /shadow/,
  },
  {
    why: 'type scale is text-micro/xs/sm/base/title/headline — other sizes compile to nothing',
    pattern: edge(String.raw`text-(?:lg|xl|2xl|3xl|4xl|5xl|6xl|\[\d+(?:\.\d+)?(?:px|rem|em)\])`),
    needle: /text-(?:lg|xl|2xl|3xl|4xl|5xl|6xl|\[\d)/,
  },
  {
    why: 'weights are 400/500/600 — use font-medium or font-semibold',
    pattern: edge(`font-(?:bold|extrabold|black|thin|extralight|light)`),
    needle: /font-(?:bold|extrabold|black|thin|extralight|light)/,
  },
  {
    why: 'upper-case and letter-spacing belong to .micro-label only; badges and buttons are sentence case',
    sourceOnly: true,
    pattern: edge(`(?:uppercase|tracking-(?:wide|wider|widest))`),
    needle: /uppercase|tracking-(?:wide|wider|widest)/,
  },
  {
    why: 'tints are tokens (*-subtle, fill-*), not opacity modifiers — a second /NN in one rule also downlevels badly',
    pattern: edge(String.raw`${COLOR_UTILS}-${SEMANTIC_COLORS}/\d+`),
    needle: /\/\d/,
  },
  {
    why: 'raw palette colours do not follow the theme — use a token from foundations.md',
    pattern: edge(
      String.raw`${COLOR_UTILS}-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:/\d+)?`
    ),
    needle:
      /-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d/,
  },
  {
    why: 'a colour in a class is a token — an arbitrary [#hex], [rgb()], [var()] or [color-mix()] value is an untracked tint',
    sourceOnly: true,
    pattern: edge(
      String.raw`${COLOR_UTILS}-\[(?:color:|#|rgba?\(|hsla?\(|oklch\(|color-mix\(|var\(--color-)[^\]]*\]`
    ),
    needle: /-\[(?:color:|#|rgba?\(|hsla?\(|oklch\(|color-mix\(|var\(--color-)/,
  },
  {
    why: 'scrims are bg-scrim (bg-scrim-media under text on a picture); a raw black or white overlay does not follow the theme',
    pattern: edge(String.raw`(?:bg|border|text|ring|from|via|to)-(?:black|white)(?:/\d+)?`),
    needle: /-(?:black|white)/,
  },
  {
    why: 'hover and press change colour only — no scale, no transition-all',
    pattern: edge(
      String.raw`(?:(?:hover|active|group-hover|focus):)?(?:scale-[\w.\[\]]+)|transition-all`
    ),
    needle: /scale-|transition-all/,
  },
  {
    why: 'an EmptyState icon is ICON_LG from @/lib/icon-sizes (20px) — five settings pages drew a literal 24px, larger than components.md says',
    sourceOnly: true,
    pattern: /<EmptyState\b[^>]*?\bicon=\{<\w+\s+size=\{\d+\}/g,
    needle: /<EmptyState/,
  },
  {
    why: 'spacing steps are 0.5/1/1.5/2/3/4/5/6/8/12 — 10px and 14px paddings, gaps and margins are off the grid',
    pattern: edge(
      String.raw`-?(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y)-(?:2\.5|3\.5)`
    ),
    needle: /-(?:2\.5|3\.5)/,
  },
  {
    why: 'numbers and dates follow the language chosen in the app — pass the locale of useI18n(), not the browser default',
    sourceOnly: true,
    pattern: /\.toLocale(?:Date|Time)?String\(\s*(?:\)|undefined\b)/g,
    needle: /\.toLocale(?:Date|Time)?String\(/,
  },
];

/** `file` (relative to src) → rules it may break, each with the reason. */
const ALLOWED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'components/ui/ToolAvatar.tsx': {
    'type scale is text-micro/xs/sm/base/title/headline — other sizes compile to nothing':
      'monogram sizes inside 16–24px avatar tiles: a glyph drawn in the tile, not running text',
    'upper-case and letter-spacing belong to .micro-label only; badges and buttons are sentence case':
      'a monogram is a glyph in a tile; the contract fixes it at two characters and the tile upper-cases them',
  },
  'components/ui/ContextRing.tsx': {
    'type scale is text-micro/xs/sm/base/title/headline — other sizes compile to nothing':
      'the percentage drawn inside the 20px ring of a sidebar row is a data glyph, not running text; the composer prints its figure beside the ring at 12px',
  },
};

/** Looks up one exact file/rule exception using POSIX or Windows path separators. */
function isAllowed(file: string, why: string): boolean {
  return Boolean(ALLOWED[file.replaceAll('\\', '/')]?.[why]);
}

function stripComments(source: string, file: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ');
  let out = source.replace(/\/\*[\s\S]*?\*\//g, blank);
  if (!file.endsWith('.css'))
    out = out.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (m, p: string) => p + blank(m.slice(p.length)));
  return out;
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

/** One file's violations, as `file:line  hit   ← why` lines. `file` is relative to src. */
function scanSource(file: string, raw: string): string[] {
  const found: string[] = [];
  // Stripping comments is a scan of its own, so a file nothing needs it for never pays it.
  let code: string | undefined;
  for (const rule of RULES) {
    if (isAllowed(file, rule.why)) continue;
    if (rule.sourceOnly && file.endsWith('.css')) continue;
    if (rule.needle && !rule.needle.test(raw)) continue;
    const text = rule.includeComments ? raw : (code ??= stripComments(raw, file));
    for (const match of text.matchAll(rule.pattern)) {
      const hit = match[0].trim();
      if (!hit) continue;
      found.push(`${file}:${lineOf(text, match.index ?? 0)}  ${hit}   ← ${rule.why}`);
    }
  }
  return found;
}

/** Reads in bounded batches: a Windows file open is slow, and a long serial chain of them adds up. */
const READ_BATCH_SIZE = 64;

async function readSources(files: readonly string[]): Promise<string[]> {
  const sources: string[] = [];
  for (let start = 0; start < files.length; start += READ_BATCH_SIZE) {
    const batch = files.slice(start, start + READ_BATCH_SIZE);
    sources.push(...(await Promise.all(batch.map((file) => Bun.file(join(SRC, file)).text()))));
  }
  return sources;
}

async function violations(): Promise<string[]> {
  const files = [...new Glob('**/*.{ts,tsx,css}').scanSync({ cwd: SRC, absolute: false })].filter(
    (file) => !file.endsWith('routeTree.gen.ts')
  );
  const sources = await readSources(files);
  return files.flatMap((file, index) => scanSource(file, sources[index] ?? '')).sort();
}

describe('design system conformance', () => {
  const typeScaleRule =
    'type scale is text-micro/xs/sm/base/title/headline — other sizes compile to nothing';

  it.each([
    'components/ui/ToolAvatar.tsx',
    'components\\ui\\ToolAvatar.tsx',
    'components/ui/ContextRing.tsx',
    'components\\ui\\ContextRing.tsx',
  ])('recognizes the declared type scale exception for %s', (file) => {
    expect(isAllowed(file, typeScaleRule)).toBe(true);
  });

  it.each([
    ['components/ui/Unlisted.tsx', typeScaleRule],
    ['components\\ui\\Unlisted.tsx', typeScaleRule],
    ['nested/components\\ui\\ToolAvatar.tsx', typeScaleRule],
    [
      'components\\ui\\ContextRing.tsx',
      'upper-case and letter-spacing belong to .micro-label only; badges and buttons are sentence case',
    ],
    [
      'components/ui/ToolAvatar.tsx',
      'raw palette colours do not follow the theme — use a token from foundations.md',
    ],
    [
      'components\\ui\\ToolAvatar.tsx',
      'raw palette colours do not follow the theme — use a token from foundations.md',
    ],
  ])('rejects an undeclared exception for %s: %s', (file, why) => {
    expect(isAllowed(file, why)).toBe(false);
  });

  // One planted violation per rule. The needle skips a rule's full scan, so a needle that stopped
  // matching what its pattern matches would hide that rule everywhere; this is what catches it.
  const PLANTED: readonly (readonly [rule: number, file: string, source: string])[] = [
    [0, 'a.tsx', `const c = 'bg-surface-container-high';`],
    [1, 'a.tsx', `const c = 'glass-panel';`],
    [2, 'a.tsx', `const c = 'font-headline';`],
    [3, 'a.tsx', `const c = 'rounded-2xl';`],
    [4, 'a.tsx', `const c = 'shadow-md';`],
    [5, 'a.tsx', `const c = 'text-lg';`],
    [6, 'a.tsx', `const c = 'font-bold';`],
    [7, 'a.tsx', `const c = 'uppercase';`],
    [8, 'a.tsx', `const c = 'bg-accent/50';`],
    [9, 'a.tsx', `const c = 'bg-red-500';`],
    [10, 'a.tsx', `const c = 'bg-[#fff]';`],
    [11, 'a.tsx', `const c = 'bg-black/50';`],
    [12, 'a.tsx', `const c = 'hover:scale-105';`],
    [13, 'a.tsx', `const c = <EmptyState icon={<Icon size={24} />} />;`],
    [14, 'a.tsx', `const c = 'p-2.5';`],
    [15, 'a.tsx', `const c = count.toLocaleString();`],
    // The other branches of each needle's alternation: a needle that lost one would still pass
    // on the first sample of its rule.
    [4, 'a.tsx', `const c = 'shadow';`],
    [4, 'a.tsx', `const c = 'drop-shadow-md';`],
    [5, 'a.tsx', `const c = 'text-[14px]';`],
    [6, 'a.tsx', `const c = 'font-light';`],
    [7, 'a.tsx', `const c = 'tracking-wide';`],
    [9, 'a.tsx', `const c = 'text-blue-600';`],
    [10, 'a.tsx', `const c = 'bg-[rgba(0,0,0,0.5)]';`],
    [10, 'a.tsx', `const c = 'bg-[var(--color-surface)]';`],
    [11, 'a.tsx', `const c = 'text-white';`],
    [12, 'a.tsx', `const c = 'transition-all';`],
    [14, 'a.tsx', `const c = 'p-3.5';`],
    [15, 'a.tsx', `const c = date.toLocaleDateString(undefined, options);`],
    [3, 'a.css', `.a { @apply rounded-2xl; }`],
    // A comment is blanked to spaces before the scan, and a space ends the class token.
    [3, 'a.tsx', `const c = 'rounded/* retired */';`],
    [13, 'a.tsx', `const c = <EmptyState icon={<Icon /* retired */ size={24} />} />;`],
  ];

  it('plants one violation for every rule', () => {
    expect(new Set(PLANTED.map(([rule]) => rule)).size).toBe(RULES.length);
  });

  it.each(PLANTED)('reports a violation of rule %i planted in %s: %s', (rule, file, source) => {
    const why = RULES[rule]?.why ?? 'no such rule';
    const reported = scanSource(file, source);
    expect(reported.filter((line) => line.endsWith(`← ${why}`))).not.toEqual([]);
  });

  it('reports nothing for a file inside the vocabulary', () => {
    expect(
      scanSource('a.tsx', `const c = 'rounded-md shadow-popover text-sm font-medium';`)
    ).toEqual([]);
  });

  it('keeps every source file inside the flat design vocabulary', async () => {
    const found = await violations();
    // A bare `toEqual([])` prints a wall of JSON; the joined list is what a
    // person fixing it actually wants to read.
    expect(found.join('\n')).toBe('');
  });

  it('does not allow an exception for a file that no longer exists', async () => {
    for (const file of Object.keys(ALLOWED)) {
      expect(await Bun.file(join(SRC, file)).exists()).toBe(true);
    }
  });
});
