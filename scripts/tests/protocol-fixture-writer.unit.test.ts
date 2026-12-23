import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeOrCheckFixture } from '../protocol/fixtures/write-or-check';
import { useScratchDirs } from './support/scratch-dirs';

const makeDir = useScratchDirs();
const errorSpy = spyOn(console, 'error');
const logSpy = spyOn(console, 'log');
afterEach(() => {
  errorSpy.mockClear();
  logSpy.mockClear();
});

describe('writeOrCheckFixture', () => {
  test('writes the document, and accepts it afterwards', async () => {
    const rootDir = makeDir('mango-protocol-fixture-');
    const path = join(rootDir, 'spec/fixtures/1/sample.json');

    expect(await writeOrCheckFixture('sample', { a: 1 }, '1 case', { rootDir, check: false })).toBe(
      0
    );
    expect(readFileSync(path, 'utf8')).toBe('{\n  "a": 1\n}\n');
    expect(await writeOrCheckFixture('sample', { a: 1 }, '1 case', { rootDir, check: true })).toBe(
      0
    );
  });

  test('--check refuses a stale or missing file and leaves it alone', async () => {
    const rootDir = makeDir('mango-protocol-fixture-');
    const path = join(rootDir, 'spec/fixtures/1/sample.json');
    const check = () => writeOrCheckFixture('sample', { a: 2 }, '1 case', { rootDir, check: true });

    expect(await check()).toBe(1);
    expect(existsSync(path)).toBe(false);

    await writeOrCheckFixture('sample', { a: 1 }, '1 case', { rootDir, check: false });
    writeFileSync(path, readFileSync(path, 'utf8'));
    expect(await check()).toBe(1);
    expect(readFileSync(path, 'utf8')).toContain('"a": 1');
    expect(errorSpy).toHaveBeenLastCalledWith(
      'spec/fixtures/1/sample.json is stale; run bun ./scripts/protocol/fixtures/generate-sample.ts'
    );
  });
});
