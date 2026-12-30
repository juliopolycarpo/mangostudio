import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { laneById, TEST_LANES } from '../lib/test-lanes';
import { buildTestSuiteStats, type LaneOutcome, parseJunitXml } from './junit-results';
import type { LaneResult } from './model/lanes';
import { measured, partial, unavailable } from './model/states';

// The fixtures are real reporter output, not hand-written XML — a
// hand-written fixture would quietly agree with the parser.
//   junit-bun.xml    bun test --reporter=junit --reporter-outfile=…
//   junit-bun-unhandled.xml
//                    the same on Bun 1.5.0: one failed test, and one error a
//                    timer of a.test.ts raised while b.test.ts was running
//   junit-vitest.xml captured from the retired Vitest lane's JUnit reporter;
//                    kept because it covers the other JUnit dialect (classname
//                    origins, never-self-closing cases) an external producer
//                    can still emit.
const fixture = (name: string): Promise<string> =>
  Bun.file(join(import.meta.dir, 'testing/fixtures', `${name}.xml`)).text();

const laneOutcome = (
  id: Parameters<typeof laneById>[0],
  overrides: Partial<LaneResult> = {},
  state: 'measured' | 'unavailable' = 'measured'
): LaneOutcome => ({
  lane: laneById(id),
  result:
    state === 'unavailable'
      ? unavailable(`no ${id} results`)
      : measured({
          passed: 0,
          failed: 0,
          skipped: 0,
          todo: 0,
          recovered: 0,
          failedFiles: 0,
          shards: { expected: 1, complete: 1 },
          nonZeroExits: 0,
          timedOut: 0,
          retriedJobs: 0,
          headlines: [],
          recoveredFailures: [],
          ...overrides,
        }),
});

describe('parseJunitXml', () => {
  it('counts a Bun report, which self-closes passing cases', async () => {
    const parsed = parseJunitXml(await fixture('junit-bun'));
    expect(parsed).toMatchObject({ tests: 3, passed: 1, failed: 1, skipped: 1 });
    expect(parsed.failedFiles).toEqual(['fail.test.ts']);
  });

  it('counts a Vitest report, which never self-closes and nests by file', async () => {
    const parsed = parseJunitXml(await fixture('junit-vitest'));
    expect(parsed).toMatchObject({ tests: 3, passed: 1, failed: 1, skipped: 1 });
    expect(parsed.failedFiles).toEqual(['apps/frontend/tests/unit/zz-fixture/sample.test.ts']);
  });

  it('takes the failure message and the owning file into the headline', async () => {
    const parsed = parseJunitXml(await fixture('junit-vitest'));
    expect(parsed.headlines).toEqual([
      {
        message: 'sample group > fails: expected 1 to be 2 // Object.is equality',
        originatedIn: 'apps/frontend/tests/unit/zz-fixture/sample.test.ts',
      },
    ]);
  });

  it('decodes the entities both reporters escape', async () => {
    const parsed = parseJunitXml(await fixture('junit-bun'));
    // Bun escapes the newlines in an assertion message as &#10;.
    expect(parsed.headlines[0]?.message).toContain('Expected: 2');
    expect(parsed.headlines[0]?.message).toContain('\n');
  });

  it('does not end a tag on a > inside an attribute value', () => {
    const xml =
      '<testsuites><testcase name="a > b" file="x.ts"><failure message="broke"/></testcase></testsuites>';
    const parsed = parseJunitXml(xml);
    expect(parsed).toMatchObject({ tests: 1, failed: 1 });
    expect(parsed.headlines[0]?.message).toBe('a > b: broke');
  });

  it('counts nothing for a report with no cases', () => {
    const empty = '<?xml version="1.0"?>\n<testsuites name="bun test" tests="0"></testsuites>';
    expect(parseJunitXml(empty)).toMatchObject({ tests: 0, passed: 0, failed: 0, skipped: 0 });
  });

  it('counts an unhandled error as an error, not as a failed test of the file it landed in', async () => {
    const parsed = parseJunitXml(await fixture('junit-bun-unhandled'));
    expect(parsed).toMatchObject({ tests: 5, passed: 3, failed: 1, errors: 1, truncated: null });
    expect(parsed.failedFiles).toEqual(['tests/b.test.ts']);
    expect(parsed.headlines[0]).toEqual({
      message: '(unhandled error): boom between tests',
      originatedIn: 'tests/b.test.ts',
    });
  });

  it('counts a real test titled "(unhandled error)" as a failed test: it has a line', () => {
    const xml =
      '<testsuites><testcase name="(unhandled error)" file="x.ts" line="3"><failure message="broke"/></testcase></testsuites>';
    expect(parseJunitXml(xml)).toMatchObject({ failed: 1, errors: 0 });
  });

  it('caps headlines rather than carrying every failure into the report', () => {
    const cases = Array.from(
      { length: 12 },
      (_, index) =>
        `<testcase name="t${index}" file="f${index}.ts"><failure message="boom ${index}"/></testcase>`
    ).join('');
    const parsed = parseJunitXml(`<testsuites>${cases}</testsuites>`);
    expect(parsed.failed).toBe(12);
    expect(parsed.headlines).toHaveLength(5);
  });
});

describe('buildTestSuiteStats', () => {
  const green: readonly LaneOutcome[] = [
    laneOutcome('api-unit', { passed: 10 }),
    laneOutcome('root', { passed: 4 }),
    laneOutcome('frontend', { passed: 8 }),
  ];

  it('sums a green run per workspace and omits every failure field', () => {
    const stats = buildTestSuiteStats(green, 0, 91);
    expect(stats).toEqual({
      exitCode: 0,
      durationSeconds: 91,
      passed: 22,
      root: 4,
      api: 10,
      shared: 0,
      frontend: 8,
    });
  });

  it('folds both api lanes into the api counter while each lane keeps its own result', () => {
    const stats = buildTestSuiteStats(
      [laneOutcome('api-unit', { passed: 10 }), laneOutcome('api-integration', { passed: 5 })],
      0,
      1
    );
    expect(stats.api).toBe(15);
  });

  it('reports failures and their files', () => {
    const stats = buildTestSuiteStats(
      [
        laneOutcome('api-unit', {
          passed: 8,
          failed: 2,
          failedFiles: 2,
          headlines: [{ message: 'a: boom', originatedIn: 'a.test.ts' }],
        }),
      ],
      1,
      91
    );
    expect(stats).toMatchObject({ failed: 2, failedFiles: 2, errors: 0 });
    expect(stats.headlines).toHaveLength(1);
  });

  // Every test passed and the run still failed: the errors explain it, so this is
  // not a parseMiss, and the headline that names the leak survives.
  it('treats unhandled errors as a failure signal on green counts', () => {
    const leaked = laneOutcome('shared', {
      errors: 2,
      headlines: [
        {
          message: '(unhandled error): window is not defined',
          originatedIn: 'tests/unit/features/library/backup-list.test.tsx',
        },
      ],
    });
    const stats = buildTestSuiteStats([...green, leaked], 1, 91);
    expect(stats).toMatchObject({ failed: 0, failedFiles: 0, errors: 2, passed: 22 });
    expect(stats.parseMiss).toBeUndefined();
    expect(stats.headlines?.[0]?.originatedIn).toBe(
      'tests/unit/features/library/backup-list.test.tsx'
    );
  });

  it('sets parseMiss when the run failed and nothing structured explains it', () => {
    const stats = buildTestSuiteStats(green, 1, 91);
    expect(stats.parseMiss).toBe(true);
    expect(stats.failed).toBeUndefined();
  });

  it('reports zero passed for a run with no lanes at all', () => {
    const stats = buildTestSuiteStats([], 0, 0);
    expect(stats.passed).toBe(0);
    for (const lane of TEST_LANES) expect(stats[lane.workspace]).toBe(0);
  });

  it('sets parseMiss when a configured lane delivered nothing on a green exit', () => {
    const stats = buildTestSuiteStats(
      [laneOutcome('api-unit', {}, 'unavailable'), laneOutcome('root', { passed: 4 })],
      0,
      91
    );
    expect(stats.parseMiss).toBe(true);
    expect(stats.passed).toBe(4);
    expect(stats.failed).toBeUndefined();
  });

  it('counts a partial lane as its lower bound and does not set parseMiss for it', () => {
    const stats = buildTestSuiteStats(
      [
        {
          lane: laneById('shared'),
          result: partial(
            {
              passed: 30,
              failed: 0,
              skipped: 0,
              todo: 0,
              recovered: 0,
              failedFiles: 0,
              shards: { expected: 8, complete: 7 },
              nonZeroExits: 0,
              timedOut: 0,
              retriedJobs: 0,
              headlines: [],
              recoveredFailures: [],
            },
            'shard 3 lost'
          ),
        },
      ],
      0,
      91
    );
    expect(stats.shared).toBe(30);
    expect(stats.parseMiss).toBeUndefined();
  });

  it('counts the same relative path as two failed files when two lanes own it', () => {
    const stats = buildTestSuiteStats(
      [
        laneOutcome('shared', { failed: 1, failedFiles: 1 }),
        laneOutcome('frontend', { failed: 1, failedFiles: 1 }),
      ],
      1,
      91
    );
    expect(stats).toMatchObject({ failed: 2, failedFiles: 2 });
  });
});
