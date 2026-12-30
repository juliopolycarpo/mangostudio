// The QA gate takes unhandled errors from JUnit alone. Bun wrote none of them there
// before 1.5.0, so this runs the installed Bun in the ways the lanes run it and
// compares the report with the error count Bun prints. If a later Bun stops
// reporting them, this fails instead of the gate reading zero errors.

import { describe, expect, it } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseJunitXml } from '../lib/junit-report';
import { unhandledErrorCount } from '../lib/log-lines';
import { useScratchDirs } from './support/scratch-dirs';

const makeScratchDir = useScratchDirs();

const FILES = {
  'after-last-test.test.ts': `
    import { afterAll, test } from 'bun:test';
    test('passes', () => {});
    afterAll(() => queueMicrotask(() => { throw new Error('boom after the last test'); }));`,
  'load.test.ts': `throw new Error('boom while loading');`,
  'passes.test.ts': `
    import { test } from 'bun:test';
    test('passes', () => {});`,
  'rejection.test.ts': `
    import { afterAll, test } from 'bun:test';
    test('passes', () => {});
    afterAll(() => queueMicrotask(() => { void Promise.reject(new Error('boom rejected')); }));`,
};

describe('unhandled errors in the JUnit report of the installed Bun', () => {
  it.each([
    ['plain', []],
    ['one isolated worker', ['--isolate=modules']],
    ['parallel isolated workers', ['--parallel=2', '--isolate=modules']],
    ['coverage', ['--parallel=2', '--isolate=modules', '--coverage']],
  ])('has one errored case per error: %s', (_mode, flags) => {
    const dir = makeScratchDir('mango-junit-unhandled-');
    mkdirSync(join(dir, 'tests'));
    for (const [name, source] of Object.entries(FILES)) {
      writeFileSync(join(dir, 'tests', name), source);
    }
    const report = join(dir, 'report.xml');

    const run = Bun.spawnSync({
      cmd: [
        process.execPath,
        'test',
        ...flags,
        '--reporter=junit',
        `--reporter-outfile=${report}`,
        'tests',
      ],
      cwd: dir,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const log = run.stderr.toString();
    const printed = log.split('\n').flatMap((line) => unhandledErrorCount(line.trim()) ?? []);
    expect(printed, `expected one error summary line | received log: ${log}`).toEqual([3]);
    const parsed = parseJunitXml(readFileSync(report, 'utf8'));
    expect(parsed).toMatchObject({ passed: 3, failed: 0, errors: 3, truncated: null });
    expect(parsed.headlines.map((headline) => headline.message).sort()).toEqual([
      '(unhandled error): boom after the last test',
      '(unhandled error): boom rejected',
      '(unhandled error): boom while loading',
    ]);
    expect(run.exitCode).toBe(1);
  });
});
