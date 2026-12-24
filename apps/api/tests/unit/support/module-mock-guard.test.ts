import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blankNonCode } from '../../support/blank-non-code';
import { scanSourcePaths } from '../../support/source-scan';

const TESTS_ROOT = join(import.meta.dir, '../..');

/** The one file allowed to call `mock.module()`: it is the wrapper every other file goes through. */
const WRAPPER_PATH = 'support/mocks/module-mocks.ts';

/**
 * The spellings somebody would write: `mock.module`, `mock['module']`,
 * `{ module } = mock`, and `jest.mock` / `vi.mock`. A reminder to use the wrapper,
 * not a wall: an alias of `mock` gets past it.
 */
const RAW_MODULE_MOCK =
  /\bmock\s*[?!]?\s*\.\s*module\b|\bmock\s*(?:\?\.)?\s*\[|\bmodule\b[^{}\n]*\}\s*=\s*mock\b|\b(?:jest|vi)\s*\.\s*mock\b/g;

/** 1-based line numbers of every raw module mock in `source`, ignoring comments and string text. */
function rawModuleMockLines(source: string): number[] {
  const code = blankNonCode(source);
  const lines = [...code.matchAll(RAW_MODULE_MOCK)].map(
    (match) => code.slice(0, match.index).split('\n').length
  );
  return [...new Set(lines)];
}

describe('raw mock.module() guard', () => {
  test('no file calls mock.module() directly', async () => {
    const paths = await scanSourcePaths(TESTS_ROOT, '**/*.{ts,tsx}');
    expect(paths.length, `(test sources): expected files under ${TESTS_ROOT}`).toBeGreaterThan(0);

    const offenders = paths
      .filter((path) => path !== WRAPPER_PATH)
      .sort()
      .flatMap((path) =>
        rawModuleMockLines(readFileSync(join(TESTS_ROOT, path), 'utf8')).map(
          (line) => `tests/${path}:${line}`
        )
      );

    expect(
      offenders,
      `(raw mock.module): expected no direct call outside ${WRAPPER_PATH} | received: ${offenders.join(', ')}. Use \`const mockModule = moduleMockerFor(import.meta.dir)\` from tests/support/mocks/module-mocks.ts: it snapshots the real module and the global afterEach restores it, so the fake cannot leak into a later test`
    ).toEqual([]);
  });

  test('reports every usual spelling', () => {
    const source = [
      "await mock.module('real', () => ({}));",
      "void mock . module('spaced', () => ({}));",
      "await mock?.module('optional', () => ({}));",
      "await mock['module']('bracket', () => ({}));",
      'const { module: fake } = mock;',
      "jest.mock('jest-style', () => ({}));",
      "vi.mock('vitest-style', () => ({}));",
    ];

    expect(rawModuleMockLines(source.join('\n'))).toEqual(source.map((_, index) => index + 1));
  });

  test('skips comments, string text and the other uses of mock', () => {
    const source = [
      "import { describe, expect, mock, spyOn, test } from 'bun:test';",
      "// mock.module('commented')",
      '/* mock.module("block") */',
      'const text = "mock.module(\\"quoted\\")";',
      'const handler = mock(() => 1);',
      'const typed = mock<() => number>(() => 1);',
      'mock.restore();',
      'void handler.mock.calls;',
      'void handler.mock.calls[0];',
      'const labels = { mock: true };',
    ].join('\n');

    expect(rawModuleMockLines(source)).toEqual([]);
  });
});
