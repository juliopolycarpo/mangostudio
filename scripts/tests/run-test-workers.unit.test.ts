/**
 * The runner's own decisions: what it exits with, when it splits and when it
 * does not, and what an interrupt does. The workers are named fakes; the lane is
 * a real one, so the file census is the real `apps/api/tests` tree.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { parseJunitXml } from '../lib/junit-report';
import { laneById, workerReportPath, workerTimingsPath } from '../lib/test-lanes';
import {
  describeCaseDifference,
  discoverTestFiles,
  type StartWorker,
  type WorkerPlan,
  WORKERS_ENV,
} from '../lib/test-workers';
import { main, type RunnerDeps, systemDeps } from '../run-test-workers';
import {
  crashingWorker,
  diskWorker,
  type FakeTestFile,
  HangingWorker,
  killedWorker,
  reportOf,
  silentWorker,
  withLeftovers,
  withWorker,
} from './support/test-worker-fakes';

// The lane split across processes, and the one Bun's own workers run.
const LANE_COMMAND = ['bun', 'test', '--timeout', '15000', 'tests/integration'];
const ARGV = ['--lane=api-integration', '--', ...LANE_COMMAND];
const REAL_FILES: FakeTestFile[] = discoverTestFiles(
  join(ROOT_DIR, 'apps', 'api'),
  'tests/integration'
).map((path) => ({ path, cases: ['one', 'two'] }));

const UNIT_COMMAND = ['bun', 'test', '--timeout', '15000', '--isolate=modules', 'tests/unit'];
const UNIT_ARGV = ['--lane=api-unit', '--', ...UNIT_COMMAND];
const UNIT_FILES: FakeTestFile[] = discoverTestFiles(
  join(ROOT_DIR, 'apps', 'api'),
  'tests/unit'
).map((path) => ({ path, cases: ['one'] }));

const scratch: string[] = [];
const RUNTIME_HOME_PROBE = [
  'bun',
  '-e',
  'process.exit(process.env.MANGO_HOME === undefined ? 0 : 27)',
];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Deps whose workers are `start`, with the merged report in a throwaway directory. */
function harness(start: StartWorker, env: RunnerDeps['env'] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mangostudio-runner-'));
  scratch.push(dir);
  const started: number[] = [];
  const serial: (readonly string[])[] = [];
  const lines: string[] = [];
  let interrupt: (signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => void = () => undefined;
  const deps: RunnerDeps = {
    env,
    cpus: 34,
    platform: 'linux',
    mergedPath: join(dir, 'out', 'lane.xml'),
    rootDir: dir,
    start: (plan) => {
      started.push(plan.index);
      return start(plan);
    },
    runSerial: (command) => {
      serial.push(command);
      return Promise.resolve(7);
    },
    onInterrupt: (handler) => {
      interrupt = handler;
    },
    print: (line) => lines.push(line),
  };
  return {
    deps,
    started,
    serial,
    lines,
    mergedPath: deps.mergedPath as string,
    interrupt: (s: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => interrupt(s),
  };
}

describe('run-test-workers', () => {
  it('discards an ambient runtime home on the selected-run fallback', async () => {
    const previous = process.env.MANGO_HOME;
    process.env.MANGO_HOME = '/ambient/runtime-home';
    try {
      expect(await systemDeps().runSerial(RUNTIME_HOME_PROBE)).toBe(0);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'MANGO_HOME');
      else process.env.MANGO_HOME = previous;
    }
  });

  it('has the real lane’s files to census', () => {
    expect(REAL_FILES.length).toBeGreaterThan(100);
  });

  it('exits 0 and writes the merged report when every worker passes', async () => {
    const run = harness(diskWorker(REAL_FILES), { [WORKERS_ENV]: '3' });
    expect(await main(ARGV, run.deps)).toBe(0);
    expect(run.started.sort()).toEqual([1, 2, 3]);
    const merged = parseJunitXml(readFileSync(run.mergedPath, 'utf8'));
    expect(merged.tests, `expected merged cases: ${REAL_FILES.length * 2}`).toBe(
      REAL_FILES.length * 2
    );
    expect(run.lines[0]).toContain(`api-integration: 3 workers, ${REAL_FILES.length} files`);
  });

  it('puts the merged report in the worker directory and leaves the coverage evidence alone', async () => {
    const run = harness(diskWorker(REAL_FILES), { [WORKERS_ENV]: '2' });
    const root = mkdtempSync(join(tmpdir(), 'mangostudio-runner-root-'));
    scratch.push(root);
    const lane = laneById('api-integration');
    const coveragePath = join(root, lane.junitPath);
    mkdirSync(join(coveragePath, '..'), { recursive: true });
    writeFileSync(coveragePath, 'the coverage lane’s own report');
    const deps: RunnerDeps = { ...run.deps, mergedPath: undefined, rootDir: root };

    expect(await main(ARGV, deps)).toBe(0);

    const written = join(root, workerReportPath(lane));
    expect(
      existsSync(written),
      `expected the merged report at ${written} | received: nothing there`
    ).toBe(true);
    expect(
      readFileSync(coveragePath, 'utf8'),
      `expected ${lane.junitPath} untouched by a plain run | received: it was rewritten`
    ).toBe('the coverage lane’s own report');
  });

  it('exits 1 and names the worker when one is killed', async () => {
    const run = harness(withWorker(2, killedWorker('SIGKILL'), diskWorker(REAL_FILES)), {
      [WORKERS_ENV]: '3',
    });
    expect(await main(ARGV, run.deps)).toBe(1);
    expect(run.lines.filter((line) => line.startsWith('FAILED '))[0]).toContain(
      'api-integration worker 2/3 was killed by SIGKILL'
    );
    expect(existsSync(run.mergedPath)).toBe(false);
  });

  it('exits 1 when a worker leaves no report', async () => {
    const run = harness(withWorker(1, silentWorker, diskWorker(REAL_FILES)), {
      [WORKERS_ENV]: '2',
    });
    expect(await main(ARGV, run.deps)).toBe(1);
    expect(run.lines.join('\n')).toContain('api-integration worker 1/2 wrote no report');
  });

  it('exits 1 when a worker exits non-zero', async () => {
    const run = harness(withWorker(2, crashingWorker(3), diskWorker(REAL_FILES)), {
      [WORKERS_ENV]: '2',
    });
    expect(await main(ARGV, run.deps)).toBe(1);
  });

  it('exits 1 when a file is run by no worker', async () => {
    const run = harness(diskWorker(REAL_FILES.slice(1)), { [WORKERS_ENV]: '2' });
    expect(await main(ARGV, run.deps)).toBe(1);
    expect(run.lines.join('\n')).toContain(`no worker reported ${REAL_FILES[0]?.path}`);
  });

  it('exits 130 for a SIGINT that arrives while the workers run, and 143 for SIGTERM', async () => {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      const hanging = [new HangingWorker(), new HangingWorker()];
      const run = harness((plan) => (hanging[plan.index - 1] as HangingWorker).start(plan), {
        [WORKERS_ENV]: '2',
      });
      const running = main(ARGV, run.deps);
      while (run.started.length < 2) await Bun.sleep(5);
      run.interrupt(signal);
      expect(await running, `expected exit code after ${signal}: ${code}`).toBe(code);
      expect(hanging.map((worker) => worker.signals)).toEqual([['SIGTERM'], ['SIGTERM']]);
      expect(run.lines.filter((line) => line.includes('was cancelled'))).toHaveLength(2);
    }
  });

  it('runs a selected command as one process and drops the old merged report', async () => {
    const run = harness(diskWorker(REAL_FILES));
    mkdirSync(join(run.mergedPath, '..'), { recursive: true });
    writeFileSync(run.mergedPath, 'a previous run’s report');

    const code = await main([...ARGV, '--changed=abc123'], run.deps);

    expect(code, 'expected the serial runner’s exit code to be returned').toBe(7);
    expect(run.started, 'expected no worker for a selected run').toEqual([]);
    expect(run.serial).toEqual([[...LANE_COMMAND, '--changed=abc123']]);
    expect(existsSync(run.mergedPath)).toBe(false);
  });

  describe('a lane that Bun’s own workers run', () => {
    /** Runs the unit lane with a worker that passes, and returns the plans it was started with. */
    async function unitPlans(
      env: RunnerDeps['env'],
      deps: Partial<RunnerDeps> = {}
    ): Promise<WorkerPlan[]> {
      const plans: WorkerPlan[] = [];
      const worker = diskWorker(UNIT_FILES);
      const run = harness((plan) => {
        plans.push(plan);
        return worker(plan);
      }, env);
      expect(await main(UNIT_ARGV, { ...run.deps, ...deps })).toBe(0);
      return plans;
    }

    it.each([
      { label: 'six on a wide machine', env: {}, cpus: 34, platform: 'linux' as const, width: 6 },
      { label: 'half the cores', env: {}, cpus: 6, platform: 'linux' as const, width: 3 },
      { label: 'one on Windows', env: {}, cpus: 34, platform: 'win32' as const, width: 1 },
      {
        label: 'the override, on Windows too',
        env: { [WORKERS_ENV]: '3' },
        cpus: 34,
        platform: 'win32' as const,
        width: 3,
      },
    ])('is one process at the lane width: $label', async ({ env, cpus, platform, width }) => {
      const plans = await unitPlans(env, { cpus, platform });

      expect(plans, 'expected one bun test for the whole lane').toHaveLength(1);
      const { argv, files } = plans[0] as WorkerPlan;
      expect(argv).toContain(`--parallel=${width}`);
      expect(argv).toContain('--no-orphans');
      expect(argv.at(-1)).toBe('tests/unit');
      expect(argv.some((arg) => arg.startsWith('--shard'))).toBe(false);
      expect(files).toBeNull();
    });

    it('orders by a timings file of its own, and drops one a killed run cut off', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'mangostudio-runner-timings-'));
      scratch.push(dir);
      const timings = join(dir, workerTimingsPath(laneById('api-unit')));
      mkdirSync(join(timings, '..'), { recursive: true });
      writeFileSync(timings, '{"version":1,"files":{"tests/un');

      const [plan] = await unitPlans({}, { rootDir: dir });

      expect(plan?.argv).toContain(`--timings=${timings}`);
      expect(plan?.argv).toContain('--update-timings');
      expect(existsSync(timings), `expected the cut-off ${timings} removed before the run`).toBe(
        false
      );
    });

    // Bun passes a run whose file registers no test; only the census notices.
    it('fails when a file reports no case, naming the file', async () => {
      const run = harness(diskWorker(UNIT_FILES.slice(1)));

      expect(await main(UNIT_ARGV, run.deps)).toBe(1);
      expect(run.lines.join('\n')).toContain(`no worker reported ${UNIT_FILES[0]?.path}`);
    });

    it('keeps its width on a selected run, with no report and no timings', async () => {
      const run = harness(diskWorker(UNIT_FILES), { [WORKERS_ENV]: '4' });

      expect(await main([...UNIT_ARGV, '--changed=abc123'], run.deps)).toBe(7);
      expect(run.started, 'expected no worker for a selected run').toEqual([]);
      expect(run.serial).toEqual([
        ['bun', 'test', '--parallel=4', ...UNIT_COMMAND.slice(2), '--changed=abc123'],
      ]);
    });
  });

  it('splits the integration lane the same way, and fails it when a worker leaks a process', async () => {
    const run = harness(diskWorker(REAL_FILES), { [WORKERS_ENV]: '4' });
    expect(await main(ARGV, run.deps)).toBe(0);
    expect(run.started.sort()).toEqual([1, 2, 3, 4]);
    expect(run.lines[0]).toContain(`api-integration: 4 workers, ${REAL_FILES.length} files`);

    const leaky = harness(
      withLeftovers(diskWorker(REAL_FILES), [{ pid: 4242, command: 'mangostudio-runtime serve' }]),
      { [WORKERS_ENV]: '2' }
    );
    expect(await main(ARGV, leaky.deps)).toBe(1);
    expect(leaky.lines.filter((line) => line.startsWith('FAILED '))[0]).toContain(
      'api-integration worker 1/2 left processes behind | expected live descendants: 0 | received: 1 (pid 4242: mangostudio-runtime serve)'
    );
  });

  it('defaults the integration lane to four workers and preserves every case and outcome', async () => {
    const files = REAL_FILES.map((file, index) => ({
      ...file,
      outcome: index % 7 === 0 ? ('skip' as const) : ('pass' as const),
    }));
    const run = harness(diskWorker(files));
    expect(await main(ARGV, run.deps)).toBe(0);
    expect(run.started.sort()).toEqual([1, 2, 3, 4]);
    const serial = parseJunitXml(reportOf(files));
    const merged = parseJunitXml(readFileSync(run.mergedPath, 'utf8'));
    expect(describeCaseDifference(serial.cases, merged.cases)).toBeNull();
  });

  it('retains serial Windows integration with Bun orphan cleanup', async () => {
    const plans: WorkerPlan[] = [];
    const worker = diskWorker(REAL_FILES);
    const run = harness((plan) => {
      plans.push(plan);
      return worker(plan);
    });
    expect(await main(ARGV, { ...run.deps, platform: 'win32' })).toBe(0);
    expect(run.started).toEqual([1]);
    expect(plans[0]?.settle).toBe(false);
    expect(plans[0]?.argv).toContain('--no-orphans');
    expect(plans[0]?.argv.some((arg) => arg.startsWith('--shard='))).toBe(false);
  });

  it('refuses arguments that name no lane or no command', async () => {
    const run = harness(diskWorker(REAL_FILES));
    await expect(main(['bun', 'test'], run.deps)).rejects.toThrow(
      'expected --lane=<id> -- <bun test command> | received: "bun test"'
    );
    await expect(main(['--lane=api-unit'], run.deps)).rejects.toThrow('expected --lane=<id>');
  });

  it('refuses a lane that declares no workers', async () => {
    const run = harness(diskWorker(REAL_FILES));
    await expect(
      main(['--lane=shared', '--', 'bun', 'test', 'tests/unit'], run.deps)
    ).rejects.toThrow('expected a lane with workers | received: shared');
  });

  it('refuses a worker count outside 1 to 8 before starting anything', async () => {
    const run = harness(diskWorker(REAL_FILES), { [WORKERS_ENV]: '12' });
    await expect(main(ARGV, run.deps)).rejects.toThrow(
      `expected ${WORKERS_ENV}: an integer from 1 to 8 | received: "12"`
    );
    expect(run.started).toEqual([]);
  });
});
