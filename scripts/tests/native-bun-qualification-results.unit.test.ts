import { describe, expect, test } from 'bun:test';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { parseJunitXml } from '../lib/junit-report';
import {
  collectNativeTestEvidence,
  isLaneErrorLine,
  nativeTestInventory,
  type NativeTestLane,
  parseNativeTestLog,
} from '../lib/native-bun-qualification-results';
import { useScratchDirs } from './support/scratch-dirs';

const inventory: NativeTestLane[] = [
  {
    id: 'root',
    task: '//#test:scripts:workers',
    cwd: '',
    manifest: 'package.json',
    script: 'bun ./scripts/run-test-workers.ts --lane=root -- bun test scripts',
    files: ['scripts/root.test.ts'],
    report: '.mango/artifacts/test-workers/root.xml',
  },
  {
    id: 'shared-unit',
    task: '@mangostudio/shared:test:unit',
    cwd: 'apps/shared',
    manifest: 'apps/shared/package.json',
    script: 'bun test tests/unit',
    files: ['apps/shared/tests/unit/real.test.ts'],
  },
  {
    id: 'protocol',
    task: '',
    cwd: '',
    manifest: 'package.json',
    script: 'bun test packages/protocol',
    files: ['packages/protocol/real.test.ts'],
  },
];
const root = parseJunitXml(
  '<testsuites tests="1"><testcase name="real root test" file="scripts/root.test.ts" /></testsuites>'
);

function completeLog(): string {
  return [
    '//:test:scripts:workers: scripts/root.test.ts:',
    '//:test:scripts:workers: (fail) some suite > quoted by a fixture [1.00ms]',
    '//:test:scripts:workers: @mangostudio/shared:test:unit: (fail) nested quoted fixture',
    '//:test:scripts:workers: 1 error',
    '//:test:scripts:workers: 1 pass',
    '//:test:scripts:workers: 0 fail',
    '//:test:scripts:workers: Ran 1 test across 1 file.',
    '@mangostudio/shared:test:unit: tests/unit/real.test.ts:',
    '@mangostudio/shared:test:unit: (pass) real shared case [1.00ms]',
    '@mangostudio/shared:test:unit: 1 pass',
    '@mangostudio/shared:test:unit: 0 fail',
    '@mangostudio/shared:test:unit: Ran 1 test across 1 file. [1.00ms]',
    'packages/protocol/real.test.ts:',
    '(skip) optional protocol interop',
    'Ran 1 test across 1 file. [1.00ms]',
  ].join('\n');
}

describe('default suite raw evidence', () => {
  test('counts skipped cases once when Bun repeats them in its final recap', () => {
    const recapped = completeLog().replace(
      '(skip) optional protocol interop\nRan',
      '(skip) optional protocol interop\n1 test skipped:\n(skip) optional protocol interop\nRan'
    );
    const lanes = parseNativeTestLog(recapped, inventory, { root });
    expect(lanes[2].cases).toHaveLength(1);
    expect(lanes[2].recaps).toHaveLength(1);
    expect(lanes[2].errors).toEqual([]);
  });
  test('uses root XML and exact outer prefixes instead of counting falsified fixtures', () => {
    const lanes = parseNativeTestLog(completeLog(), inventory, { root });
    expect(lanes.map((lane) => lane.errors)).toEqual([[], [], []]);
    expect(lanes[0].cases).toEqual([
      {
        line: 0,
        file: 'scripts/root.test.ts',
        name: 'scripts/root.test.ts||real root test|',
        outcome: 'passed',
      },
    ]);
    expect(lanes[1].cases).toHaveLength(1);
    expect(lanes[1].cases[0].name).toBe('real shared case');
    expect(lanes[2].cases[0].outcome).toBe('skipped');
  });

  test('rejects filtered cases even when every required file has a reporter header', () => {
    const filtered = completeLog().replace(
      '@mangostudio/shared:test:unit: 0 fail',
      '@mangostudio/shared:test:unit: 9 filtered out\n@mangostudio/shared:test:unit: 0 fail'
    );
    const lanes = parseNativeTestLog(filtered, inventory, { root });
    expect(lanes[1].errors.join('\n')).toContain('9 filtered testcases');
  });

  test('requires every root file to have an authoritative JUnit testcase', () => {
    const required = [
      { ...inventory[0], files: [...inventory[0].files, 'scripts/filtered.test.ts'] },
    ];
    const headers = `${completeLog()}\n//:test:scripts:workers: scripts/filtered.test.ts:`;
    const lanes = parseNativeTestLog(headers, required, { root });
    expect(lanes[0].errors.join('\n')).toContain(
      'Missing 1 required JUnit files: scripts/filtered.test.ts'
    );
  });

  test('rejects the real root filtered footer while ignoring quoted fixture footers', () => {
    const fixture = completeLog().replace(
      '//:test:scripts:workers: 1 error',
      '//:test:scripts:workers: 1 pass\n//:test:scripts:workers: 9 filtered out\n//:test:scripts:workers: Ran 1 test across 1 file.'
    );
    const footer = [
      '//:test:scripts:workers: 1 pass',
      '//:test:scripts:workers: 0 fail',
      '//:test:scripts:workers: Ran 1 test across 1 file.',
    ].join('\n');
    expect(parseNativeTestLog(`${fixture}\n${footer}`, inventory, { root })[0].errors).toEqual([]);
    const filtered = footer.replace(
      '//:test:scripts:workers: 0 fail',
      '//:test:scripts:workers: 9 filtered out\n//:test:scripts:workers: 0 fail'
    );
    expect(
      parseNativeTestLog(`${fixture}\n${filtered}`, inventory, { root })[0].errors.join('\n')
    ).toContain('9 filtered testcases');
  });

  test('refuses a zero-exit shape with missing lanes or no case records', () => {
    const absent = parseNativeTestLog('//:test:scripts:workers: scripts/root.test.ts:', inventory, {
      root,
    });
    expect(absent[1].errors.join('\n')).toContain('Missing 1 required files');
    expect(absent[1].errors.join('\n')).toContain('No testcase outcomes');
    const empty = parseNativeTestLog(
      completeLog().replace('@mangostudio/shared:test:unit: (pass) real shared case [1.00ms]', ''),
      inventory,
      { root }
    );
    expect(empty[1].errors.join('\n')).toContain('differs from 0 cases');
  });

  test('preserves failures, unhandled errors, and truncated summaries', () => {
    const failed = parseNativeTestLog(
      completeLog()
        .replace('(pass) real shared case', '(fail) real shared case')
        .replace(
          '@mangostudio/shared:test:unit: 0 fail',
          '@mangostudio/shared:test:unit: # Unhandled error between tests'
        ),
      inventory,
      { root }
    );
    expect(failed[1].cases[0].outcome).toBe('failed');
    expect(failed[1].errors.join('\n')).toContain('Unhandled error between tests');
    expect(failed[1].errors.join('\n')).toContain('Failing testcase');
    const truncated = parseNativeTestLog(
      completeLog().replace('Ran 1 test across 1 file. [1.00ms]', ''),
      inventory,
      { root }
    );
    expect(truncated[1].errors.join('\n')).toContain('Expected one complete Bun summary');
    const missingXml = parseNativeTestLog(completeLog(), inventory, {});
    expect(missingXml[0].errors).toContain('Missing, empty, or truncated root worker JUnit');
  });

  test('isLaneErrorLine accepts the exact unhandled-error heading and a positive error count', () => {
    for (const body of [
      '# Unhandled error between tests',
      '1 error',
      '2 errors',
      'oh no: Bun has crashed',
      'panic(main thread): index out of bounds',
    ]) {
      expect(`${body} → ${isLaneErrorLine(body)}`).toBe(`${body} → true`);
    }
  });

  test('isLaneErrorLine rejects near-miss headings and non-summary error lines', () => {
    for (const body of [
      // Heading shape is exact: a suffix or a missing `#` is not Bun's heading.
      '# Unhandled error between tests (2)',
      'Unhandled error between tests',
      // Zero errors is a clean run; a line that merely starts with a count is a log line.
      '0 errors',
      '1 error: Cannot find module',
    ]) {
      expect(`${body} → ${isLaneErrorLine(body)}`).toBe(`${body} → false`);
    }
  });

  test('a heading with trailing text on a lane line is not recorded as an unhandled error', () => {
    const near = completeLog().replace(
      '@mangostudio/shared:test:unit: 0 fail',
      '@mangostudio/shared:test:unit: # Unhandled error between tests (2)\n@mangostudio/shared:test:unit: 0 fail'
    );
    expect(parseNativeTestLog(near, inventory, { root })[1].errors).toEqual([]);
  });

  test('normalizes ANSI and Windows relative file paths without losing outcome identity', () => {
    const ansiEscape = String.fromCharCode(27);
    const log = completeLog().replace(
      'tests/unit/real.test.ts:',
      `${ansiEscape}[32mtests\\unit\\real.test.ts:${ansiEscape}[0m\r`
    );
    const lanes = parseNativeTestLog(log, inventory, { root });
    expect(lanes[1].files).toEqual(['apps/shared/tests/unit/real.test.ts']);
    expect(lanes[1].errors).toEqual([]);
  });

  test('retains required file ownership inside GitHub Actions reporter groups', () => {
    const grouped = completeLog().replace(
      /((?:^|\n)(?:[^\n]+: )?)([^\n]+\.(?:test|spec)\.[cm]?[jt]sx?:)/g,
      '$1::group::$2'
    );
    const lanes = parseNativeTestLog(grouped, inventory, { root });
    expect(lanes.map((lane) => lane.errors)).toEqual([[], [], []]);
    expect(lanes[1].cases[0].file).toBe('apps/shared/tests/unit/real.test.ts');
    expect(lanes[2].cases[0].file).toBe('packages/protocol/real.test.ts');
  });
});

const makeScratchDir = useScratchDirs();

const overlap = 'apps/api/tests/unit/modules/environments/runtime-slot-scripts.test.ts';
const integrationOverlap =
  'apps/api/tests/integration/modules/environments/wsl-runtime-scripts.integration.test.ts';
const workerInventory: NativeTestLane[] = [
  {
    ...inventory[0],
    files: ['scripts/root.test.ts', overlap],
  },
  {
    id: 'api-unit',
    task: '@mangostudio/api:test:unit',
    cwd: 'apps/api',
    manifest: 'apps/api/package.json',
    script: 'bun ../../scripts/run-test-workers.ts --lane=api-unit -- bun test tests/unit',
    files: [overlap],
    report: '.mango/artifacts/test-workers/api-unit.xml',
  },
  inventory[2],
];
const workerRootXml = `<testsuites tests="3"><testcase file="scripts/root.test.ts" name="root pass" /><testcase file="scripts/root.test.ts" name="root todo"><skipped message="TODO" /></testcase><testcase file="${overlap}" name="shared skip"><skipped /></testcase></testsuites>`;
const workerApiXml =
  '<testsuites tests="1"><testcase file="tests/unit/modules/environments/runtime-slot-scripts.test.ts" name="shared skip"><skipped /></testcase></testsuites>';

function workerLog(): string {
  return [
    '//:test:scripts:workers: [root 1/2] (fail) quoted fixture',
    '//:test:scripts:workers: [root 1/2] 1 pass',
    '//:test:scripts:workers: [root 1/2] 9 filtered out',
    '//:test:scripts:workers: [root 1/2] Ran 1 test across 1 file.',
    '//:test:scripts:workers: [root 1/2] 1 pass',
    '//:test:scripts:workers: [root 1/2] 0 fail',
    '//:test:scripts:workers: [root 1/2] Ran 2 tests across 1 file.',
    '//:test:scripts:workers: [root 2/2] 0 pass',
    '//:test:scripts:workers: [root 2/2] 1 skip',
    '//:test:scripts:workers: [root 2/2] Ran 1 test across 1 file.',
    '@mangostudio/api:test:unit: [api-unit 1/1] 0 pass',
    '@mangostudio/api:test:unit: [api-unit 1/1] 1 skip',
    '@mangostudio/api:test:unit: [api-unit 1/1] Ran 1 test across 1 file.',
    'packages/protocol/real.test.ts:',
    '(skip) optional protocol interop',
    'Ran 1 test across 1 file.',
  ].join('\n');
}

function workerReports() {
  return { root: parseJunitXml(workerRootXml), 'api-unit': parseJunitXml(workerApiXml) };
}

async function fixtureFile(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function producerFixture(): Promise<{ root: string; files: string[] }> {
  const root = makeScratchDir('native-worker-producer-');
  const manifests = [
    'package.json',
    'apps/api/package.json',
    'apps/shared/package.json',
    'apps/frontend/package.json',
  ];
  // The manifests and the protocol suite task are the repository's own, so a changed command or
  // argv there fails this file.
  for (const path of [
    ...manifests,
    'scripts/test.ts',
    'scripts/lib/config.ts',
    'scripts/protocol/tasks.ts',
  ]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await cp(join(ROOT_DIR, path), join(root, path));
  }
  const files = [
    'scripts/root.test.ts',
    'packages/protocol/real.test.ts',
    overlap,
    integrationOverlap,
    'apps/shared/tests/unit/shared.test.ts',
    'apps/frontend/tests/unit/frontend.test.ts',
    'apps/frontend/tests/integration/frontend.test.ts',
  ];
  const producer =
    "const unit = !hasExplicitLaneSelection || runUnitLane; const integration = !hasExplicitLaneSelection || runIntegrationLane; workspaceLaneTasks('test:unit'); workspaceLaneTasks('test:integration');\n" +
    "const PROTOCOL_TEST_COMMAND = ['bun', './scripts/protocol/test.ts', '--ts-only'];\n" +
    "runCommand('root:test:protocol', PROTOCOL_TEST_COMMAND, { cwd: ROOT_DIR });\n";
  await fixtureFile(
    root,
    'scripts/test.ts',
    `${producer}\ncreateRootScriptsCommand(phase, rootScriptsBase); rootScriptsTask('unit');\n`
  );
  await fixtureFile(
    root,
    'scripts/lib/test.ts',
    "const task = phase === 'unit' ? '//#test:scripts:workers' : '//#test:scripts';\n"
  );
  await fixtureFile(
    root,
    'scripts/lib/test-lanes.ts',
    `export const lanes = [{ id: 'root', workers: { alsoRuns: ['${integrationOverlap}', '${overlap}'] } }];\n`
  );
  return { root, files };
}

describe('accepted native producers', () => {
  test('gives the root and API lanes their worker reports with both file claims intact', async () => {
    const source = await producerFixture();
    const lanes = await nativeTestInventory(source.root, source.files);
    expect(lanes).toHaveLength(7);
    expect(lanes[0].task).toBe('//#test:scripts:workers');
    expect(lanes[0].files).toContain(overlap);
    expect(lanes[0].files).toContain(integrationOverlap);
    expect(lanes.find((lane) => lane.id === 'api-unit')?.files).toContain(overlap);
    expect(lanes.find((lane) => lane.id === 'api-integration')?.files).toContain(
      integrationOverlap
    );
    expect(lanes.filter((lane) => lane.report).map((lane) => lane.report)).toEqual([
      '.mango/artifacts/test-workers/root.xml',
      '.mango/artifacts/test-workers/api-unit.xml',
      '.mango/artifacts/test-workers/api-integration.xml',
    ]);
  });

  test('refuses a source without the root worker script and names it', async () => {
    const source = await producerFixture();
    const manifest = await Bun.file(join(source.root, 'package.json')).json();
    delete manifest.scripts['test:scripts:workers'];
    await fixtureFile(source.root, 'package.json', JSON.stringify(manifest));
    await expect(nativeTestInventory(source.root, source.files)).rejects.toThrow(
      'Missing package.json script "test:scripts:workers"; expected a source whose root and API lanes run through scripts/run-test-workers.ts'
    );
  });

  test('refuses an API lane that starts bun test without the worker runner', async () => {
    const source = await producerFixture();
    const path = join(source.root, 'apps/api/package.json');
    const current = await readFile(path, 'utf8');
    for (const [key, script] of [
      [
        'test:unit',
        'MANGOSTUDIO_DIAGNOSTIC_LOGS=0 bun ../../scripts/with-test-home.ts bun test --timeout 15000 --parallel=1 tests/unit',
      ],
      [
        'test:integration',
        'MANGOSTUDIO_DIAGNOSTIC_LOGS=0 bun ../../scripts/with-test-home.ts bun test --timeout 15000 tests/integration',
      ],
    ]) {
      const api = JSON.parse(current);
      api.scripts[key] = script;
      await fixtureFile(source.root, 'apps/api/package.json', JSON.stringify(api));
      await expect(nativeTestInventory(source.root, source.files)).rejects.toThrow(
        `Invalid apps/api/package.json ${key}: ${JSON.stringify(script)}; expected accepted worker producer`
      );
    }
  });

  // The fixtures above reduce `scripts/test.ts` to the lines the inventory reads. This case reads
  // the real one, so a producer or protocol launcher the inventory no longer recognises fails here
  // rather than on the next qualification run.
  test('accepts the default producer of this repository, protocol launcher included', async () => {
    const listed = Bun.spawnSync(['git', 'ls-files'], {
      cwd: ROOT_DIR,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(listed.exitCode, `git ls-files stderr: ${listed.stderr.toString()}`).toBe(0);

    const lanes = await nativeTestInventory(
      ROOT_DIR,
      listed.stdout.toString().split('\n').filter(Boolean)
    );

    expect(lanes.find((lane) => lane.id === 'protocol')?.script).toBe(
      'bun test --timeout 15000 packages/protocol'
    );
  });

  test('rejects directory sub-suites, changed flags, retry flags, and coverage substitutions', async () => {
    const source = await producerFixture();
    const api = await Bun.file(join(source.root, 'apps/api/package.json')).json();
    const original = api.scripts['test:unit'];
    for (const script of [
      original.replace('tests/unit', 'tests/unit/subset'),
      `${original} --changed=main`,
      `${original} --retry=2`,
      `${original} --coverage`,
    ]) {
      api.scripts['test:unit'] = script;
      await fixtureFile(source.root, 'apps/api/package.json', JSON.stringify(api));
      await expect(nativeTestInventory(source.root, source.files)).rejects.toThrow(
        /expected (?:an unfiltered single-attempt suite|accepted worker producer)/
      );
    }
  });

  test('refuses a worker helper or alsoRuns inventory that has drifted', async () => {
    const source = await producerFixture();
    await fixtureFile(
      source.root,
      'scripts/lib/test-lanes.ts',
      "const lanes = [{ id: 'root', alsoRuns: [] }];\n"
    );
    await expect(nativeTestInventory(source.root, source.files)).rejects.toThrow(
      'Unknown worker root inventory'
    );
    await fixtureFile(source.root, 'scripts/lib/test.ts', "const task = '//#test:scripts';\n");
    await expect(nativeTestInventory(source.root, source.files)).rejects.toThrow(
      'Unknown default test producer'
    );
  });
});

describe('authoritative worker evidence', () => {
  test('keeps pass/skip/todo outcomes and overlapping cases in each lane', () => {
    const lanes = parseNativeTestLog(workerLog(), workerInventory, workerReports());
    expect(lanes.map((lane) => lane.errors)).toEqual([[], [], []]);
    expect(lanes[0].cases.map((item) => item.outcome)).toEqual(['passed', 'todo', 'skipped']);
    expect(lanes[1].cases[0].file).toBe(overlap);
    expect(lanes[0].cases[2].file).toBe(overlap);
    expect(lanes[0].summary?.tests).toBe(3);
    expect(lanes[1].summary?.tests).toBe(1);
    // Windows emits no worker prefix for its single worker.
    const single = [
      ...workerLog()
        .split('\n')
        .filter((line) => !line.startsWith('//:test:scripts:workers:')),
      '//:test:scripts:workers: 1 pass',
      '//:test:scripts:workers: 0 fail',
      '//:test:scripts:workers: Ran 3 tests across 2 files.',
    ].join('\n');
    expect(parseNativeTestLog(single, workerInventory, workerReports())[0].errors).toEqual([]);
  });

  test('rejects missing, truncated, failed, fileless, unexpected, and undercounted reports', () => {
    for (const xml of [
      '<testsuites tests="3">',
      workerRootXml.replace(
        'name="root pass" />',
        'name="root pass"><failure message="failed" /></testcase>'
      ),
      workerRootXml.replace('file="scripts/root.test.ts"', ''),
      workerRootXml.replaceAll('scripts/root.test.ts', 'scripts/unexpected.test.ts'),
      workerRootXml
        .replace('tests="3"', 'tests="2"')
        .replace('<testcase file="scripts/root.test.ts" name="root pass" />', ''),
    ]) {
      const reports = { ...workerReports(), root: parseJunitXml(xml) };
      expect(
        parseNativeTestLog(workerLog(), workerInventory, reports)[0].errors.length
      ).toBeGreaterThan(0);
    }
    expect(parseNativeTestLog(workerLog(), workerInventory, {})[0].errors).toContain(
      'Missing, empty, or truncated root worker JUnit'
    );
    expect(parseNativeTestLog('', workerInventory, workerReports())[0].errors).toContain(
      'Missing complete worker Bun summaries'
    );
  });

  // The root lane ignores error lines in its log, because its tests print fixtures.
  test('rejects an unhandled error the report of the root lane carries', () => {
    const xml = workerRootXml
      .replace('tests="3"', 'tests="4"')
      .replace(
        '</testsuites>',
        '<testcase file="scripts/root.test.ts" name="(unhandled error)"><failure message="boom" /></testcase></testsuites>'
      );
    const reports = { ...workerReports(), root: parseJunitXml(xml) };

    expect(parseNativeTestLog(workerLog(), workerInventory, reports)[0].errors).toContain(
      '1 unhandled root errors'
    );
  });

  test('rejects each worker actual filtered footer while ignoring quoted fixture footers', () => {
    const filtered = workerLog().replace('[root 2/2] 1 skip', '[root 2/2] 9 filtered out');
    expect(
      parseNativeTestLog(filtered, workerInventory, workerReports())[0].errors.join('\n')
    ).toContain('9 filtered testcases');
  });

  test('keeps the logged failures of a worker lane that wrote no report', () => {
    const log = [
      '//:test:scripts:workers: (fail) quoted fixture',
      '@mangostudio/api:test:unit: ::group::tests\\unit\\modules\\environments\\runtime-slot-scripts.test.ts:',
      '@mangostudio/api:test:unit: (pass) slots > resolves [1.00ms]',
      '@mangostudio/api:test:unit: (fail) slots > reports a busy index [1.00ms]',
    ].join('\n');
    const [rootLane, api, protocol] = parseNativeTestLog(log, workerInventory, {});
    expect(api.cases).toEqual([
      {
        line: 4,
        file: overlap,
        name: 'slots > reports a busy index',
        outcome: 'failed',
      },
    ]);
    expect(rootLane.cases).toEqual([]);
    expect([rootLane.ran, api.ran, protocol.ran]).toEqual([true, true, false]);
  });

  test('retains merged worker XML and raw output separately from coverage', async () => {
    const source = await producerFixture();
    const out = join(source.root, 'receipts');
    await fixtureFile(
      source.root,
      '.mango/artifacts/junit/root.xml',
      '<testsuites tests="1"><testcase file="scripts/coverage-only.test.ts" name="coverage" /></testsuites>'
    );
    await fixtureFile(source.root, '.mango/artifacts/test-workers/root.xml', workerRootXml);
    await fixtureFile(source.root, '.mango/artifacts/test-workers/api-unit.xml', workerApiXml);
    await fixtureFile(
      source.root,
      '.mango/artifacts/test-workers/worker-1-of-2.xml',
      'temporary report'
    );
    await fixtureFile(source.root, '.turbo/turbo-test-workers.log', 'raw worker output');
    await fixtureFile(out, 'logs/test-unit.log', workerLog());
    const evidence = await collectNativeTestEvidence(source.root, out, workerInventory);
    expect(evidence.complete).toBe(true);
    expect(evidence.lanes[0].files).not.toContain('scripts/coverage-only.test.ts');
    expect(await readFile(join(out, 'test-workers/root.xml'), 'utf8')).toBe(workerRootXml);
    expect((await readdir(join(out, 'test-workers'))).sort()).toEqual(['api-unit.xml', 'root.xml']);
    expect(await readFile(join(out, 'workspace-output/root/turbo-test-workers.log'), 'utf8')).toBe(
      'raw worker output'
    );
    await rm(join(source.root, '.mango/artifacts/test-workers/root.xml'));
    expect((await collectNativeTestEvidence(source.root, out, workerInventory)).complete).toBe(
      false
    );
  });
});
