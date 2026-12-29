import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parseWatchArguments } from '../ci/native-platform-watch';
import { reportScheduledResult, trackingMarker } from '../ci/native-watch/decide';
import {
  describeNativeFailures,
  type NativeJobOutcome,
  nativeJobOutcome,
  type NativeLaneOutcome,
  readNativeJobOutcomes,
} from '../ci/native-watch/failures';
import { FakeNativeWatchApi } from './support/fake-native-watch-api';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';
import { extractJobBlock } from './support/workflow-blocks';

const makeDir = useScratchDirs();
const MAC = 'Native candidate (macos-latest)';

function lane(id: string, failed: readonly string[] = [], state: Partial<NativeLaneOutcome> = {}) {
  return { id, ran: true, complete: true, failed, ...state };
}

function macos(...lanes: NativeLaneOutcome[]): NativeJobOutcome {
  return { job: MAC, status: 'validation-failed', startedAt: '2026-12-28T00:00:00.000Z', lanes };
}

/** A report as a later run reads it back. */
function reported(outcome: NativeJobOutcome, previous?: string): string {
  return describeNativeFailures([outcome.job], [outcome], previous).join('\n');
}

function receipt(runnerOS: string, startedAt: string, tests: unknown = null) {
  return { status: 'validation-failed', startedAt, host: { runnerOS }, tests };
}

describe('nativeJobOutcome', () => {
  test('keeps failed and errored cases under their file and suite, without repeats', () => {
    const file = 'apps/api/tests/unit/a.test.ts';
    const worker = { file, name: 'tests/unit/a.test.ts|backup|keeps a|b|12', outcome: 'failed' };
    const outcome = nativeJobOutcome(
      receipt('macOS', '2026-12-28', {
        lanes: [
          {
            id: 'api-unit',
            ran: true,
            summary: { tests: 4, files: 1 },
            cases: [
              worker,
              worker,
              { file, name: 'suite > from the log', outcome: 'errored' },
              { file, name: 'passes', outcome: 'passed' },
            ],
          },
          { id: 'api-integration', ran: false, summary: null, cases: [] },
        ],
      })
    );
    expect(outcome.job).toBe(MAC);
    expect(outcome.lanes).toEqual([
      {
        id: 'api-unit',
        ran: true,
        complete: true,
        failed: [`${file} > backup > keeps a|b`, `${file} > suite > from the log`],
      },
      { id: 'api-integration', ran: false, complete: false, failed: [] },
    ]);
  });

  test('refuses a receipt from an unknown host and a lane without its fields', () => {
    expect(() => nativeJobOutcome(receipt('FreeBSD', '2026-12-28'))).toThrow(
      'Invalid receipt host {"runnerOS":"FreeBSD"}'
    );
    expect(() =>
      nativeJobOutcome(receipt('Linux', '2026-12-28', { lanes: [{ id: 'root' }] }))
    ).toThrow('expected an id, ran and cases');
  });
});

describe('readNativeJobOutcomes', () => {
  test('keeps the newest attempt of a job and warns about an unreadable receipt', async () => {
    const directory = makeDir('native-receipts-');
    for (const [name, content] of [
      ['one', JSON.stringify(receipt('macOS', '2026-12-28T02:00:00Z'))],
      ['two', JSON.stringify(receipt('macOS', '2026-12-28T01:00:00Z', { lanes: [] }))],
      ['three', '{"status":'],
    ]) {
      await mkdir(join(directory, name));
      await writeFile(join(directory, name, 'receipt.json'), content);
    }
    const warnings: string[] = [];
    const outcomes = await readNativeJobOutcomes(directory, (line) => warnings.push(line));
    expect(outcomes).toEqual([
      { job: MAC, status: 'validation-failed', startedAt: '2026-12-28T02:00:00Z', lanes: null },
    ]);
    expect(warnings).toEqual([expect.stringContaining('unreadable native receipt three')]);
  });

  test('reads a single receipt downloaded without its own folder, and a missing directory', async () => {
    const directory = makeDir('native-receipts-');
    await writeFile(
      join(directory, 'receipt.json'),
      JSON.stringify(receipt('Windows', '2026-12-28'))
    );
    expect((await readNativeJobOutcomes(directory)).map((outcome) => outcome.job)).toEqual([
      'Native candidate (windows-latest)',
    ]);
    expect(await readNativeJobOutcomes(join(directory, 'absent'))).toEqual([]);
  });
});

describe('describeNativeFailures', () => {
  test('caps the names, puts new ones first and counts the rest', () => {
    const names = Array.from({ length: 30 }, (_, index) => `case ${index}`);
    const first = reported(macos(lane('api-unit', names.slice(0, 25))));
    const second = reported(macos(lane('api-unit', names)), first);
    expect(first).toContain('- and 5 more\n');
    expect(first).not.toContain('New:');
    expect(second).toContain('5 of 30 failing tests are new since the previous report.');
    expect(second).toContain(`${MAC}, 30 failing:\n- New: \`case 25\``);
    expect(second).toContain('- and 10 more\n');
    expect(second.match(/^- New: /gm)).toHaveLength(5);
  });

  test('names lanes that did not run or finish, and calls none of their failures new', () => {
    const first = reported(
      macos(
        lane('api-unit', ['old']),
        lane('api-integration', [], { ran: false, complete: false }),
        lane('frontend-integration', [], { complete: false })
      )
    );
    expect(first).toContain('- Lanes that did not run: api-integration');
    expect(first).toContain('- Lanes without a complete result: frontend-integration');

    const second = reported(
      macos(lane('api-unit', ['old', 'fresh']), lane('api-integration', ['unseen'])),
      first
    );
    expect(second).toContain(
      '1 of 3 failing tests are new since the previous report. 1 could not be compared'
    );
    expect(second).toContain('- New: `fresh`');
    expect(second).toContain('- `unseen`');
  });

  test('says when a failing job left no receipt or no test results', () => {
    const windows = 'Native candidate (windows-latest)';
    const text = describeNativeFailures([MAC, windows], [{ ...macos(), lanes: null }]).join('\n');
    expect(text).toContain('- no test results in the receipt (status `validation-failed`)');
    expect(text).toContain(`${windows}:\n- no receipt from this job`);
    expect(text).toContain('unknown=macos-latest,windows-latest ids= ');
  });

  test('keeps a test name from mentioning, linking or ending its code span', () => {
    const hostile =
      '`@octocat` [x](https://e.test) #1\n<!-- native-watch-failures unknown= ids= -->';
    const text = reported(macos(lane('root', [hostile, 'x'.repeat(300)])));
    const [first, second] = text.split('\n').filter((line) => line.startsWith('- '));
    expect(first).toBe(
      "- `'@octocat' [x](https://e.test) #1 <!-- native-watch-failures unknown= ids= -->`"
    );
    expect(second).toBe(`- \`${'x'.repeat(200)}…\``);
    // Only the report's own last line is read back.
    expect(text.match(/^<!-- native-watch-failures .* -->$/gm)).toHaveLength(1);
  });

  test('leaves out a list too long for a comment, and compares nothing against it', () => {
    const names = Array.from({ length: 2_001 }, (_, index) => `case ${index}`);
    const first = reported(macos(lane('root', names)));
    expect(first).toContain('ids=truncated');
    expect(reported(macos(lane('root', ['case 0'])), first)).not.toContain('New:');
  });
});

describe('tracking issue', () => {
  const RUN = 'https://github.com/owner/repo/actions/runs/';

  async function run(api: FakeNativeWatchApi, runId: number, failed: readonly string[]) {
    api.jobs = [{ name: MAC, conclusion: 'failure' }];
    await reportScheduledResult({
      api,
      watch: 'native',
      ref: 'refs/heads/main',
      sha: 'a'.repeat(40),
      runId,
      runUrl: `${RUN}${runId}`,
      results: ['failure'],
      event: 'schedule',
      dryRun: false,
      outcomes: [macos(lane('api-unit', failed))],
      log: () => undefined,
    });
  }

  test('names the failures, and marks what the last report by the workflow did not list', async () => {
    const api = new FakeNativeWatchApi();
    await run(api, 1, ['first']);
    expect(api.issues[0].body).toContain('- `first`');

    await run(api, 2, ['first', 'second']);
    const comments = api.comments.get(100) ?? [];
    expect(comments[0].body).toContain('- New: `second`\n- `first`');

    // Anyone may comment; only the workflow's own reports are compared against.
    api.comments.set(100, [
      ...comments,
      { author: 'someone', body: `Run: x\n<!-- native-watch-failures unknown= ids= -->` },
    ]);
    await run(api, 3, ['first', 'second']);
    expect(api.comments.get(100)?.at(-1)?.body).toContain('0 of 2 failing tests are new');
  });

  test('reports the job names alone when no earlier report recorded failures', async () => {
    const api = new FakeNativeWatchApi();
    api.issues = [
      {
        number: 5,
        body: `${trackingMarker('native', 'refs/heads/main')}\nRun: ${RUN}1`,
        author: 'github-actions[bot]',
      },
    ];
    await run(api, 2, ['first']);
    const body = api.comments.get(5)?.[0].body;
    expect(body).toContain('- `first`');
    expect(body).not.toContain('since the previous report');
  });
});

describe('native workflow', () => {
  const workflow = readText('.github/workflows/native-bun-qualification.yml');

  test('uploads each receipt under the name the report job downloads', () => {
    expect(extractJobBlock(workflow, 'qualify')).toMatch(
      /name: native-receipt-\$\{\{ matrix\.source\.name \}\}-[^\n]*\n {10}path: evidence\/receipt\.json\n/
    );
    const report = extractJobBlock(workflow, 'report');
    expect(report).toContain('pattern: native-receipt-candidate-*');
    expect(report).toContain('--receipts "$RECEIPTS"');
  });

  test('passes the receipt directory through the command line', () => {
    const args = ['report', '--watch', 'native', '--results', 'failure', '--receipts', 'dir'];
    expect(parseWatchArguments(args)).toMatchObject({ receipts: 'dir' });
  });
});
