import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ToolArgumentError } from '../../../../src/services/tools/arg-parsing';
import {
  executeGrep,
  GREP_DEFAULT_MAX_FILE_BYTES,
  GREP_DEFAULT_MAX_PER_FILE,
  GREP_DEFAULT_MAX_RESULTS,
  GREP_MAX_MAX_RESULTS,
  GREP_MIN_MAX_RESULTS,
  GrepPatternError,
  type GrepToolResult,
  normalizeGrepToolSettings,
  register as registerGrepTool,
} from '../../../../src/services/tools/builtin/grep';
import { executeTool } from '../../../../src/services/tools/registry';
import type { ToolContext } from '../../../../src/services/tools/types';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import {
  ABSENT_STRING_ARGUMENTS,
  NON_STRING_ARGUMENTS,
  REJECTED_STRING_ARGUMENTS,
  useToolRegistry,
} from './support/tool-registry-harness';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'grep-tool-test-'));
});

afterEach(() => {
  removeFixtureDirSync({ role: 'grep-tool', path: tempDir });
});

function makeContext(parameters: Record<string, unknown> = {}): ToolContext {
  return { userId: 'u1', chatId: 'c1', parameters };
}

function seedFile(filePath: string, content: string): Promise<number> {
  return Bun.write(filePath, content);
}

async function seedTree(): Promise<void> {
  await seedFile(
    join(tempDir, 'a.ts'),
    ['// TODO: rewrite', 'export const a = 1;', 'console.log("done");'].join('\n')
  );
  await seedFile(
    join(tempDir, 'b.ts'),
    ['export const TODO_LIST = [];', '// nothing here'].join('\n')
  );
  mkdirSync(join(tempDir, 'nested'));
  await seedFile(join(tempDir, 'nested', 'c.txt'), 'TODO at nested level');
}

describe('normalizeGrepToolSettings', () => {
  it('returns defaults for missing parameters', () => {
    const settings = normalizeGrepToolSettings({});
    expect(settings.maxResults).toBe(GREP_DEFAULT_MAX_RESULTS);
    expect(settings.maxMatchesPerFile).toBe(GREP_DEFAULT_MAX_PER_FILE);
    expect(settings.maxFileSizeBytes).toBe(GREP_DEFAULT_MAX_FILE_BYTES);
    expect(settings.includeDotfiles).toBe(false);
  });

  it('clamps numeric settings to bounds', () => {
    expect(normalizeGrepToolSettings({ maxResults: 0 }).maxResults).toBe(GREP_MIN_MAX_RESULTS);
    expect(normalizeGrepToolSettings({ maxResults: 99_999 }).maxResults).toBe(GREP_MAX_MAX_RESULTS);
  });
});

describe('executeGrep', () => {
  it('returns line matches across files in a directory', async () => {
    await seedTree();
    const result = await executeGrep(
      { pattern: 'TODO', path: tempDir },
      { ...makeContext(), workdir: tempDir }
    );

    expect(result.matches.length).toBe(3);
    expect(result.filesScanned).toBeGreaterThanOrEqual(3);
    expect(result.truncated).toBe(false);

    const files = result.matches.map((m) => m.file).sort();
    expect(files).toEqual(['a.ts', 'b.ts', join('nested', 'c.txt')]);

    const lines = result.matches.map((m) => m.line).sort();
    expect(lines).toEqual([1, 1, 1]);
  });

  it('falls back to absolute matches when no workdir anchors them', async () => {
    await seedTree();
    const result = await executeGrep({ pattern: 'TODO', path: tempDir }, makeContext());

    const files = result.matches.map((m) => m.file).sort();
    expect(files).toEqual([
      join(tempDir, 'a.ts'),
      join(tempDir, 'b.ts'),
      join(tempDir, 'nested', 'c.txt'),
    ]);
  });

  it('uses the chat workdir when path is omitted', async () => {
    await seedFile(join(tempDir, 'workdir.txt'), 'find this marker');

    const result = await executeGrep({ pattern: 'marker' }, { ...makeContext(), workdir: tempDir });

    expect(result.path).toBe(tempDir);
    expect(result.matches).toHaveLength(1);
  });

  it('reports matches relative to the workdir, not to a deeper search root', async () => {
    await seedTree();

    const result = await executeGrep(
      { pattern: 'nested level', path: 'nested' },
      { ...makeContext(), workdir: tempDir }
    );

    expect(result.path).toBe('nested');
    // `c.txt` would name a file that does not exist at the workdir root.
    expect(result.matches).toEqual([
      { file: join('nested', 'c.txt'), line: 1, text: 'TODO at nested level' },
    ]);
  });

  it('reports a match outside the workdir as an absolute path', async () => {
    // Both roots live inside the per-test temp dir, which is not itself the
    // workdir here — so the existing hooks own the cleanup.
    const root = join(tempDir, 'root');
    const outside = join(tempDir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    await seedFile(join(outside, 'note.txt'), 'TODO elsewhere');

    const result = await executeGrep(
      { pattern: 'TODO', path: outside },
      { ...makeContext(), workdir: root }
    );

    expect(result.matches.map((match) => match.file)).toEqual([join(outside, 'note.txt')]);
  });

  it('respects the glob filter on directory searches', async () => {
    await seedTree();
    const result = await executeGrep(
      { pattern: 'TODO', path: tempDir, glob: '*.ts' },
      makeContext()
    );
    expect(result.matches.every((m) => m.file.endsWith('.ts'))).toBe(true);
    expect(result.matches.some((m) => m.file === join('nested', 'c.txt'))).toBe(false);
  });

  it('matches a glob without a slash at any depth, as its description says', async () => {
    await seedFile(join(tempDir, 'src', 'a.ts'), 'needle');

    const result = await executeGrep(
      { pattern: 'needle', glob: '*.ts' },
      { ...makeContext(), workdir: tempDir }
    );

    expect(result.matches.map((match) => match.file)).toEqual([join('src', 'a.ts')]);
  });

  it('says which files it left out of a folder and why', async () => {
    await seedFile(join(tempDir, 'big.log'), 'needle\n'.repeat(500));
    await seedFile(join(tempDir, 'data.bin'), 'needle\0');
    await seedFile(join(tempDir, '.github', 'ci.yml'), 'needle');
    const context = { ...makeContext({ maxFileSizeBytes: 1000 }), workdir: tempDir };

    const folder = await executeGrep({ pattern: 'needle' }, context);
    expect(folder).toMatchObject({
      matches: [],
      filesScanned: 0,
      skippedHidden: 1,
      skippedLargeFiles: 1,
      skippedBinaryFiles: 1,
    });

    const named = await executeGrep({ pattern: 'needle', path: 'big.log' }, context);
    expect(named.matches[0]).toEqual({ file: 'big.log', line: 1, text: 'needle' });
    await expect(executeGrep({ pattern: 'needle', path: 'data.bin' }, context)).rejects.toThrow(
      'Cannot search "data.bin": it is a binary file.'
    );
  });

  it('answers from the project, not from node_modules, and says what it left out', async () => {
    await seedFile(join(tempDir, 'src', 'app.js'), 'needle');
    for (let index = 0; index < 10; index += 1) {
      await seedFile(join(tempDir, 'node_modules', `package-${index}`, 'index.js'), 'needle');
    }
    const context = { ...makeContext({ maxResults: 5 }), workdir: tempDir };

    const project = await executeGrep({ pattern: 'needle' }, context);
    expect(project.matches.map((match) => match.file)).toEqual([join('src', 'app.js')]);
    expect(project).toMatchObject({ truncated: false, skippedNodeModules: 1 });

    const dependency = await executeGrep(
      { pattern: 'needle', path: join('node_modules', 'package-3') },
      context
    );
    expect(dependency.matches.map((match) => match.file)).toEqual([
      join('node_modules', 'package-3', 'index.js'),
    ]);
    expect(dependency).not.toHaveProperty('skippedNodeModules');
  });

  it('searches a single file when path is a file', async () => {
    await seedTree();
    const result = await executeGrep(
      { pattern: 'console', path: join(tempDir, 'a.ts') },
      { ...makeContext(), workdir: tempDir }
    );
    expect(result.filesScanned).toBe(1);
    expect(result.matches).toHaveLength(1);
    // The same convention a directory search follows, so the two cannot disagree.
    expect(result.matches[0]?.file).toBe('a.ts');
    expect(result.matches[0]?.line).toBe(3);
    expect(result.matches[0]?.text).toContain('console.log');
  });

  it('matches case-insensitively when configured', async () => {
    await seedFile(join(tempDir, 'casing.txt'), 'Hello\nhello\nHELLO');
    const result = await executeGrep(
      { pattern: 'hello', path: tempDir, caseInsensitive: true },
      makeContext()
    );
    expect(result.matches).toHaveLength(3);
  });

  it('throws GrepPatternError when the regex is invalid', async () => {
    await seedTree();
    let captured: unknown;
    try {
      await executeGrep({ pattern: '(', path: tempDir }, makeContext());
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(GrepPatternError);
  });

  it('caps total matches with maxResults and reports truncation', async () => {
    for (let i = 0; i < 10; i++) {
      await seedFile(join(tempDir, `f${i}.txt`), 'match-me');
    }
    const result = await executeGrep(
      { pattern: 'match-me', path: tempDir },
      makeContext({ maxResults: 4 })
    );
    expect(result.matches).toHaveLength(4);
    expect(result.truncated).toBe(true);
  });

  it('caps per-file matches with maxMatchesPerFile', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `match-${i}`).join('\n');
    await seedFile(join(tempDir, 'many.txt'), lines);
    const result = await executeGrep(
      { pattern: 'match-', path: tempDir },
      { ...makeContext({ maxMatchesPerFile: 3 }), workdir: tempDir }
    );
    expect(result.matches.filter((m) => m.file === 'many.txt')).toHaveLength(3);
  });

  it('skips files larger than maxFileSizeBytes', async () => {
    const big = 'a'.repeat(5000);
    await seedFile(join(tempDir, 'big.txt'), `${big}\nTODO\n`);
    const result = await executeGrep(
      { pattern: 'TODO', path: tempDir },
      makeContext({ maxFileSizeBytes: 1000 })
    );
    expect(result.matches.some((m) => m.file === 'big.txt')).toBe(false);
  });

  it('skips binary files by null-byte sniff', async () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 0, 4]);
    await Bun.write(join(tempDir, 'data.bin'), bytes);
    await seedFile(join(tempDir, 'data.txt'), 'plain TODO here');
    const result = await executeGrep(
      { pattern: 'TODO', path: tempDir },
      { ...makeContext(), workdir: tempDir }
    );
    expect(result.matches.some((m) => m.file === 'data.bin')).toBe(false);
    expect(result.matches.some((m) => m.file === 'data.txt')).toBe(true);
  });

  it('rejects searches outside allowed paths', async () => {
    await seedTree();
    let threw = false;
    try {
      await executeGrep(
        { pattern: 'TODO', path: tempDir },
        makeContext({ allowedPaths: ['/other'] })
      );
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('not in the allowed paths');
    }
    expect(threw).toBe(true);
  });

  it('rejects searches inside denied paths', async () => {
    await seedTree();
    let threw = false;
    try {
      await executeGrep(
        { pattern: 'TODO', path: tempDir },
        makeContext({ deniedPaths: [tempDir] })
      );
    } catch (error) {
      threw = true;
      expect((error as Error).message).toContain('in the denied paths');
    }
    expect(threw).toBe(true);
  });
});

describe('grep registry contract', () => {
  const harness = useToolRegistry('grep-registry', registerGrepTool);

  function runGrep(args: Record<string, unknown>): Promise<GrepToolResult> {
    return executeTool('grep', args, harness.context()) as Promise<GrepToolResult>;
  }

  beforeEach(async () => {
    await seedFile(
      harness.path('a.ts'),
      ['TODO: rewrite', 'const TODO = 1;', 'const spaced =   3;'].join('\n')
    );
    mkdirSync(harness.path('nested'));
    await seedFile(harness.path('nested', 'c.txt'), 'todo at nested level');
  });

  it('rejects a missing pattern', async () => {
    await expect(runGrep({})).rejects.toThrow('Missing required field "pattern".');
  });

  for (const [label, value] of [...NON_STRING_ARGUMENTS, ['an empty string', '']] as const) {
    it(`rejects ${label} pattern with the missing-field error, not a TypeError`, async () => {
      const error = await runGrep({ pattern: value }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ToolArgumentError);
      expect((error as Error).message).toBe('Missing required field "pattern".');
    });
  }

  it('keeps leading whitespace in the pattern instead of searching for something else', async () => {
    const result = await runGrep({ pattern: ' TODO' });

    expect(result.pattern).toBe(' TODO');
    expect(result.matches).toEqual([{ file: 'a.ts', line: 2, text: 'const TODO = 1;' }]);
  });

  it('keeps trailing whitespace in the pattern', async () => {
    const result = await runGrep({ pattern: '=   ' });

    expect(result.matches).toEqual([{ file: 'a.ts', line: 3, text: 'const spaced =   3;' }]);
  });

  it('accepts a whitespace-only pattern as the literal regex it is', async () => {
    const result = await runGrep({ pattern: '   ' });

    expect(result.pattern).toBe('   ');
    expect(result.matches.map((match) => match.line)).toEqual([3]);
  });

  it('defaults path to the chat workdir when it is absent', async () => {
    const result = await runGrep({ pattern: 'TODO' });

    expect(result.path).toBe(harness.dir);
    expect(result.matches.map((match) => `${match.file}:${match.line}`)).toEqual([
      'a.ts:1',
      'a.ts:2',
    ]);
  });

  for (const [label, value] of ABSENT_STRING_ARGUMENTS) {
    it(`treats ${label} path as absent and searches the chat workdir`, async () => {
      const result = await runGrep({ pattern: 'TODO', path: value });

      expect(result.path).toBe(harness.dir);
    });

    it(`treats ${label} glob as absent and scans every file`, async () => {
      const result = await runGrep({ pattern: 'TODO', glob: value, caseInsensitive: true });

      expect(result.matches.some((match) => match.file === join('nested', 'c.txt'))).toBe(true);
    });
  }

  for (const [label, value] of REJECTED_STRING_ARGUMENTS) {
    it(`rejects ${label} path instead of silently searching the chat workdir`, async () => {
      await expect(runGrep({ pattern: 'TODO', path: value })).rejects.toThrow(
        'Field "path" must be a string.'
      );
    });

    it(`rejects ${label} glob instead of silently scanning every file`, async () => {
      await expect(runGrep({ pattern: 'TODO', glob: value })).rejects.toThrow(
        'Field "glob" must be a string.'
      );
    });
  }

  it('applies a string glob filter', async () => {
    const result = await runGrep({ pattern: 'TODO', glob: '*.ts', caseInsensitive: true });

    expect(result.matches.every((match) => match.file.endsWith('.ts'))).toBe(true);
  });

  it('matches case-insensitively when caseInsensitive is true', async () => {
    const result = await runGrep({ pattern: 'todo', caseInsensitive: true });

    expect(result.matches).toHaveLength(3);
  });

  for (const [label, value] of [
    ['the string "true"', 'true'],
    ['a truthy number', 1],
  ] as const) {
    it(`rejects ${label} for caseInsensitive instead of searching case-sensitively`, async () => {
      // Dropping the flag returns a plausible short result set with no signal
      // it was dropped; the model's likely conclusion is that the symbol does
      // not exist. A rejection is something it can correct.
      await expect(runGrep({ pattern: 'todo', caseInsensitive: value })).rejects.toThrow(
        'Field "caseInsensitive" must be a boolean.'
      );
    });
  }

  it('accepts an explicit null for every optional argument at once', async () => {
    const result = await runGrep({
      pattern: 'todo',
      path: null,
      glob: null,
      caseInsensitive: null,
    });

    expect(result.matches).toEqual([
      { file: join('nested', 'c.txt'), line: 1, text: 'todo at nested level' },
    ]);
  });

  it('surfaces an invalid regex as a pattern error, not a raw SyntaxError', async () => {
    const error = await runGrep({ pattern: '(' }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(GrepPatternError);
  });
});
