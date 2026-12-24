import { afterEach, describe, expect, it } from 'bun:test';

import { lintConfiguredSource, removeSourceTrees } from './support/boundary-fixtures';

// The `apps/api/tests` override in bunfig.toml: fixture trees and module fakes go through
// one helper each. Every selector has a line here that only it rejects.

const API_TEST = 'apps/api/tests/unit/example.test.ts';

/** `line rule` of each problem the two policies' rules report for `lines`. */
function restrictedLines(path: string, lines: readonly string[]): string[] {
  const { output } = lintConfiguredSource(path, `${lines.join('\n')}\n`);
  return [
    ...output.matchAll(/line="(\d+)" column="\d+" rule="no-restricted-(syntax|properties)"/g),
  ].map(([, line, rule]) => `${line} ${rule}`);
}

/** What `restrictedLines` returns when every line has one problem of `rule`. */
const everyLine = (lines: readonly string[], rule: string): string[] =>
  lines.map((_, index) => `${index + 1} ${rule}`);

afterEach(removeSourceTrees);

describe('API test lint policy', () => {
  it('rejects every spelling of a tree removal', () => {
    const lines = [
      'rmSync(dir, { recursive: true, force: true });',
      "await rm(join(dir, 'x'), { force: true, recursive: true });",
      'await rimraf(dir, { "recursive": true });',
      'originalFs.rmSync(dir, { recursive: true });',
      'await fs.rm(dir, options);',
      'await rm(dir, { ...options });',
      'await Bun.$`rm -rf dir`;',
      'await $`cd dir && rm -r x`;',
      "Bun.spawn(['rm', '-rf', dir]);",
      "import { rm as removeTree } from 'node:fs/promises';",
      'const { rmSync: drop } = fs;',
    ];
    expect(restrictedLines(API_TEST, lines)).toEqual(everyLine(lines, 'syntax'));
  });

  it('rejects every usual spelling of a raw module mock', () => {
    const lines = [
      "await mock.module('real', () => ({}));",
      "await mock?.module('optional', () => ({}));",
      "await mock['module']('bracket', () => ({}));",
      'const { module: fake } = mock;',
      "jest.mock('jest-style', () => ({}));",
      "vi.mock('vitest-style', () => ({}));",
    ];
    expect(restrictedLines(API_TEST, lines)).toEqual(everyLine(lines, 'properties'));
  });

  it('allows single-file removals, other uses of mock, strings and comments', () => {
    const lines = [
      'rmSync(file, { force: true });',
      'await rm(file);',
      'mkdirSync(dir, { recursive: true });',
      "const script = 'rm(dir, { recursive: true })';",
      '// rmSync(dir, { recursive: true }); mock.module("commented")',
      'const { rmSync: rmdirSync } = fs;',
      'const handler = mock(() => 1);',
      'mock.restore();',
      'void handler.mock.calls[0];',
    ];
    expect(restrictedLines(API_TEST, lines)).toEqual([]);
  });

  it('leaves other tests alone', () => {
    const lines = ["mock.module('real', () => ({}));", 'rmSync(dir, { recursive: true });'];
    expect(restrictedLines('scripts/tests/example.unit.test.ts', lines)).toEqual([]);
  });

  // An override replaces a rule's options, so the block repeats the ones it would drop.
  it('keeps the restrictions that apply to every TypeScript file', () => {
    const name = '@mangostudio/shared/i18n/en';
    const lines = [
      'for (const key in value) use(key);',
      `await import('${name}');`,
      `await import(\`${name}\`);`,
      `require('${name}');`,
      `require(\`${name}\`);`,
      `module.require('${name}');`,
      `module.require(\`${name}\`);`,
      `type Messages = import('${name}').Messages;`,
      "import * as i18n from '@mangostudio/shared/i18n';",
    ];
    const elsewhere = restrictedLines('apps/api/src/example.ts', lines);
    expect(elsewhere).toEqual(everyLine(lines, 'syntax'));
    expect(restrictedLines(API_TEST, lines)).toEqual(elsewhere);
  });
});
