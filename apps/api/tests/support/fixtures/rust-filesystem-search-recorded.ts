/**
 * Filesystem search answers recorded from the retired in-process TypeScript
 * runtime, for `rust-filesystem-search-compat.integration.test.ts` to hold the
 * Rust runtime to. Recorded on Linux against that suite's fixture tree, in the
 * order the TypeScript walk returned them.
 *
 * Placeholders stand for the machine-dependent scratch paths: `<ROOT>` is the
 * fixture directory the search runs in, `<HOME>` its parent (the scratch
 * `MANGO_HOME`). Every path separator is `/`.
 *
 * The recorded order is the filesystem's own enumeration order, which is also
 * machine-dependent, so the suite compares matches order-insensitively; a
 * capped (`truncated`) glob result is held to membership in the uncapped one.
 */

import { posix } from 'node:path';

import type { RuntimeGrepResult } from '@mangostudio/shared/runtime-contract';

/** One `fs.glob` call and the TypeScript answer's `matches` and `truncated`. */
export interface RecordedGlob {
  readonly pattern: string;
  readonly includeDotfiles: boolean;
  readonly maxResults: number;
  readonly absolute: boolean;
  readonly matches: readonly string[];
  readonly truncated: boolean;
}

/** The uncapped relative answers for one pattern, without and with dotfiles. */
interface RecordedGlobPattern {
  readonly pattern: string;
  readonly visible: readonly string[];
  readonly withDotfiles: readonly string[];
}

/**
 * One `fs.grep` call and the TypeScript answer. `scansStarFile` marks answers
 * whose `filesScanned` counts the POSIX-only `a*b.txt` fixture.
 */
export interface RecordedGrep {
  readonly scansStarFile: boolean;
  readonly result: RuntimeGrepResult;
}

const RECORDED_GLOB_PATTERNS: readonly RecordedGlobPattern[] = [
  {
    pattern: '*',
    visible: ['a*b.txt', 'binary.txt', 'b.ts', 'a.txt', 'nested'],
    withDotfiles: ['a*b.txt', 'binary.txt', '.dot.txt', 'b.ts', 'a.txt', '.hidden', 'nested'],
  },
  {
    pattern: '**/*',
    visible: ['a*b.txt', 'binary.txt', 'b.ts', 'a.txt', 'nested', 'nested/c.txt'],
    withDotfiles: [
      'a*b.txt',
      'binary.txt',
      '.dot.txt',
      'b.ts',
      'a.txt',
      '.hidden',
      'nested',
      'nested/c.txt',
      '.hidden/.secret.txt',
      '.hidden/secret.txt',
    ],
  },
  {
    pattern: '*.txt',
    visible: ['a*b.txt', 'binary.txt', 'a.txt'],
    withDotfiles: ['a*b.txt', 'binary.txt', '.dot.txt', 'a.txt'],
  },
  {
    pattern: '**/*.txt',
    visible: ['a*b.txt', 'binary.txt', 'a.txt', 'nested/c.txt'],
    withDotfiles: [
      'a*b.txt',
      'binary.txt',
      '.dot.txt',
      'a.txt',
      'nested/c.txt',
      '.hidden/.secret.txt',
      '.hidden/secret.txt',
    ],
  },
  {
    pattern: '*.{txt,ts}',
    visible: ['a*b.txt', 'binary.txt', 'b.ts', 'a.txt'],
    withDotfiles: ['a*b.txt', 'binary.txt', '.dot.txt', 'b.ts', 'a.txt'],
  },
  { pattern: 'nested/**', visible: ['nested/c.txt'], withDotfiles: ['nested/c.txt'] },
  {
    pattern: '.hidden/*',
    visible: ['.hidden/secret.txt'],
    withDotfiles: ['.hidden/.secret.txt', '.hidden/secret.txt'],
  },
  { pattern: '[ab].*', visible: ['b.ts', 'a.txt'], withDotfiles: ['b.ts', 'a.txt'] },
  {
    pattern: '**',
    visible: ['a*b.txt', 'binary.txt', 'b.ts', 'a.txt', 'nested', 'nested/c.txt'],
    withDotfiles: [
      'a*b.txt',
      'binary.txt',
      '.dot.txt',
      'b.ts',
      'a.txt',
      '.hidden',
      'nested',
      'nested/c.txt',
      '.hidden/.secret.txt',
      '.hidden/secret.txt',
    ],
  },
  {
    pattern: './*.txt',
    visible: ['./a*b.txt', './binary.txt', './a.txt'],
    withDotfiles: ['./a*b.txt', './binary.txt', './.dot.txt', './a.txt'],
  },
  { pattern: '**/a.txt', visible: ['a.txt'], withDotfiles: ['a.txt'] },
  { pattern: 'nested', visible: ['nested'], withDotfiles: ['nested'] },
  { pattern: 'nested/', visible: ['nested'], withDotfiles: ['nested'] },
  {
    // Not as recorded: Bun matched this against the first component only. A leading `!` now
    // excludes what the rest matches against the whole path, so nested entries stay.
    pattern: '!*.ts',
    visible: ['a*b.txt', 'binary.txt', 'a.txt', 'nested', 'nested/c.txt'],
    withDotfiles: [
      'a*b.txt',
      'binary.txt',
      '.dot.txt',
      'a.txt',
      '.hidden',
      'nested',
      'nested/c.txt',
      '.hidden/.secret.txt',
      '.hidden/secret.txt',
    ],
  },
  {
    pattern: '../outside/*.txt',
    visible: ['../outside/parent.txt'],
    withDotfiles: ['../outside/parent.txt'],
  },
  { pattern: 'missing/*.txt', visible: [], withDotfiles: [] },
  { pattern: 'a.txt/*', visible: [], withDotfiles: [] },
  { pattern: 'a\\*b.txt', visible: ['a*b.txt'], withDotfiles: ['a*b.txt'] },
  {
    pattern: '<ROOT>/*.txt',
    visible: ['<ROOT>/a*b.txt', '<ROOT>/binary.txt', '<ROOT>/a.txt'],
    withDotfiles: ['<ROOT>/a*b.txt', '<ROOT>/binary.txt', '<ROOT>/.dot.txt', '<ROOT>/a.txt'],
  },
];

/** The normalized absolute path of a recorded match; `<HOME>` is the parent of `<ROOT>`. */
function absoluteMatch(match: string): string {
  if (match.startsWith('<ROOT>/')) return match;
  return match.startsWith('../')
    ? `<HOME>/${match.slice('../'.length)}`
    : posix.join('<ROOT>', match);
}

/**
 * Every pattern under the six option sets of the original recording. Only the
 * uncapped relative answers are stored: the recorded absolute answers were the
 * same matches as absolute paths, and the capped ones their first match.
 */
export const RECORDED_GLOBS: readonly RecordedGlob[] = RECORDED_GLOB_PATTERNS.flatMap(
  ({ pattern, visible, withDotfiles }) =>
    [
      { maxResults: 100, absolute: false },
      { maxResults: 1, absolute: false },
      { maxResults: 100, absolute: true },
    ].flatMap(({ maxResults, absolute }) =>
      [false, true].map((includeDotfiles) => {
        const all = includeDotfiles ? withDotfiles : visible;
        const kept = all.slice(0, maxResults);
        return {
          pattern,
          includeDotfiles,
          maxResults,
          absolute,
          matches: absolute ? kept.map(absoluteMatch) : kept,
          truncated: all.length > maxResults,
        };
      })
    )
);

/** `fs.grep` for `foo` under each `glob` filter, dotfiles excluded. */
export const RECORDED_GREP_FILTERS: readonly (RecordedGrep & { readonly glob: string })[] = [
  {
    glob: '.hidden/*',
    scansStarFile: false,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [{ file: '.hidden/secret.txt', line: 1, text: 'foo' }],
      filesScanned: 1,
      truncated: false,
    },
  },
  {
    glob: '../outside/*.txt',
    scansStarFile: false,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [{ file: '../outside/parent.txt', line: 1, text: 'foo' }],
      filesScanned: 1,
      truncated: false,
    },
  },
  {
    glob: './*.txt',
    scansStarFile: true,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [
        { file: './a*b.txt', line: 1, text: 'foo' },
        { file: './a.txt', line: 1, text: 'foofoo\r' },
      ],
      filesScanned: 3,
      truncated: false,
    },
  },
  {
    glob: 'missing/*.txt',
    scansStarFile: false,
    result: { pattern: 'foo', path: '.', matches: [], filesScanned: 0, truncated: false },
  },
  {
    glob: 'a.txt/*',
    scansStarFile: false,
    result: { pattern: 'foo', path: '.', matches: [], filesScanned: 0, truncated: false },
  },
  {
    glob: 'a\\*b.txt',
    scansStarFile: false,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [{ file: 'a*b.txt', line: 1, text: 'foo' }],
      filesScanned: 1,
      truncated: false,
    },
  },
];

/** `fs.grep` for each ECMAScript `pattern`, case-insensitive, at each per-file cap. */
export const RECORDED_GREP_PATTERNS: readonly (RecordedGrep & {
  readonly pattern: string;
  readonly maxMatchesPerFile: number;
})[] = [
  {
    pattern: 'foo',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 2, text: 'foo' },
        { file: 'a.txt', line: 1, text: 'foofoo\r' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
      ],
      filesScanned: 5,
      truncated: true,
    },
  },
  {
    pattern: 'foo',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: 'foo',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 2, text: 'foo' },
        { file: 'a.txt', line: 1, text: 'foofoo\r' },
        { file: 'a.txt', line: 2, text: 'FOO' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '(?<word>foo)\\k<word>',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '(?<word>foo)\\k<word>',
      path: '.',
      matches: [{ file: 'a.txt', line: 1, text: 'foofoo\r' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '(?<word>foo)\\k<word>',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '(?<word>foo)\\k<word>',
      path: '.',
      matches: [{ file: 'a.txt', line: 1, text: 'foofoo\r' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '(?<=foo)foo',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '(?<=foo)foo',
      path: '.',
      matches: [{ file: 'a.txt', line: 1, text: 'foofoo\r' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '(?<=foo)foo',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '(?<=foo)foo',
      path: '.',
      matches: [{ file: 'a.txt', line: 1, text: 'foofoo\r' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^..$',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '^..$',
      path: '.',
      matches: [{ file: 'a.txt', line: 3, text: '😀' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^..$',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '^..$',
      path: '.',
      matches: [{ file: 'a.txt', line: 3, text: '😀' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '\\w+',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '\\w+',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 1, text: 'é １２ _ 1' },
        { file: 'a.txt', line: 1, text: 'foofoo\r' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
      ],
      filesScanned: 5,
      truncated: true,
    },
  },
  {
    pattern: '\\w+',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '\\w+',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 1, text: 'é １２ _ 1' },
        { file: 'b.ts', line: 2, text: 'foo' },
        { file: 'a.txt', line: 1, text: 'foofoo\r' },
        { file: 'a.txt', line: 2, text: 'FOO' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
        { file: 'nested/c.txt', line: 2, text: 'hit' },
        { file: 'nested/c.txt', line: 3, text: 'hit' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '\\d+',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '\\d+',
      path: '.',
      matches: [{ file: 'b.ts', line: 1, text: 'é １２ _ 1' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '\\d+',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '\\d+',
      path: '.',
      matches: [{ file: 'b.ts', line: 1, text: 'é １２ _ 1' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '\\bfoo\\b',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '\\bfoo\\b',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 2, text: 'foo' },
        { file: 'a.txt', line: 2, text: 'FOO' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '\\bfoo\\b',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '\\bfoo\\b',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 1, text: 'foo' },
        { file: 'b.ts', line: 2, text: 'foo' },
        { file: 'a.txt', line: 2, text: 'FOO' },
        { file: 'nested/c.txt', line: 1, text: '\ufefffoo' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^$',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '^$',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 2, text: '' },
        { file: 'b.ts', line: 3, text: '' },
        { file: 'a.txt', line: 4, text: '' },
        { file: 'nested/c.txt', line: 4, text: '' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^$',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '^$',
      path: '.',
      matches: [
        { file: 'a*b.txt', line: 2, text: '' },
        { file: 'b.ts', line: 3, text: '' },
        { file: 'a.txt', line: 4, text: '' },
        { file: 'nested/c.txt', line: 4, text: '' },
      ],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^\ufefffoo',
    maxMatchesPerFile: 1,
    scansStarFile: true,
    result: {
      pattern: '^\ufefffoo',
      path: '.',
      matches: [{ file: 'nested/c.txt', line: 1, text: '\ufefffoo' }],
      filesScanned: 5,
      truncated: false,
    },
  },
  {
    pattern: '^\ufefffoo',
    maxMatchesPerFile: 100,
    scansStarFile: true,
    result: {
      pattern: '^\ufefffoo',
      path: '.',
      matches: [{ file: 'nested/c.txt', line: 1, text: '\ufefffoo' }],
      filesScanned: 5,
      truncated: false,
    },
  },
];
