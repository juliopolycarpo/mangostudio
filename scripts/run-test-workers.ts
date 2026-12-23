#!/usr/bin/env bun
// Runs a test lane wide and reports it as one lane. The API workspace's
// `test:unit` and `test:integration` scripts and the root `test:scripts:workers`
// script are the callers:
//
//   bun ../../scripts/run-test-workers.ts --lane=api-unit -- bun test --timeout 15000 --isolate=modules tests/unit
//   bun ../../scripts/run-test-workers.ts --lane=api-integration -- bun test --timeout 15000 tests/integration
//
// The lane (scripts/lib/test-lanes.ts) says which directory it owns and how it
// goes wide. A `bunWorkers` lane (api-unit, root) is one `bun test --parallel=N`.
// The integration lane is N processes, each a `bun test` over the explicit files
// `partitionByWeight` gives it, because its files share a module graph.
// `MANGO_TEST_WORKERS` sets the width (see resolveWorkerCount).
//
// A command with anything after the lane's directory (`bun run test --changed`
// appends `--changed=<sha>`) selects files, so it is not the whole lane: it runs
// as one process, with no census and no report. A `bunWorkers` lane keeps its
// width there too.
//
// The merged JUnit goes to `workerReportPath(lane)`, never to the lane's
// `junitPath`, which is its coverage run's evidence.
//
// Exit code: 0 when every worker passed and left a whole report, 128 plus the
// signal when interrupted, else 1.

import { rmSync } from 'node:fs';
import { availableParallelism, constants } from 'node:os';
import { join } from 'node:path';

import { ROOT_DIR } from './lib/config';
import { error, info, log } from './lib/log';
import { GuardianLink, launchGuardian } from './lib/runner-guardian';
import { runWithTestHome } from './lib/test-home';
import { laneById, type TestLaneId, workerReportPath, workerTimingsPath } from './lib/test-lanes';
import {
  guardWorkerSpawn,
  type SpawnWorker,
  spawnWorkerChild,
  startWorkerProcess,
  WORKER_GUARDIAN_GRACE_MS,
  workerEnvironment,
} from './lib/test-worker-process';
import {
  discardUnreadableTimings,
  formatLaneSummary,
  laneSpec,
  resolveWorkerCount,
  runWorkerLane,
  splitLaneCommand,
  type StartWorker,
  withBunWorkers,
  WORKERS_ENV,
} from './lib/test-workers';

const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
type Interrupt = (typeof INTERRUPTS)[number];

/** Everything `main` takes from the machine, so a test can hand it fakes. */
export interface RunnerDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cpus: number;
  readonly platform: NodeJS.Platform;
  /** Starts one worker; the real one prefixes its output with the worker's name. */
  readonly start: StartWorker;
  /** Runs the lane command as one process, as before the runner existed. */
  readonly runSerial: (command: readonly string[]) => Promise<number>;
  /** Registers the handler for SIGINT, SIGTERM and SIGHUP. */
  readonly onInterrupt: (handler: (signal: Interrupt) => void) => void;
  readonly print: (line: string, isFailure: boolean) => void;
  /** Where the merged JUnit goes; `workerReportPath(lane)` under `rootDir` by default. */
  readonly mergedPath?: string;
  /** The repository root the default merged path is under. */
  readonly rootDir?: string;
  /** What starts each worker's `bun test`; the temporary-HOME launcher by default. */
  readonly launcher?: readonly string[];
}

/**
 * Starts a worker the lane's guardian will stop if this script is SIGKILLed.
 * Built on first use: the guardian is a process, and only a lane that splits
 * needs one. Windows has no guardian; `--no-orphans` covers its workers.
 *
 * @example
 * startWorkerProcess(plan, prefix, undefined, undefined, undefined, workerSpawn());
 */
let spawnGuardedWorker: SpawnWorker | undefined;
export function workerSpawn(): SpawnWorker {
  spawnGuardedWorker ??=
    process.platform === 'win32'
      ? spawnWorkerChild
      : guardWorkerSpawn(new GuardianLink(() => launchGuardian(WORKER_GUARDIAN_GRACE_MS), error));
  return spawnGuardedWorker;
}

export const systemDeps = (): RunnerDeps => ({
  env: process.env,
  cpus: availableParallelism(),
  platform: process.platform,
  start: (plan) =>
    startWorkerProcess(
      plan,
      plan.count > 1 ? `[${plan.laneId} ${plan.index}/${plan.count}] ` : '',
      undefined,
      undefined,
      undefined,
      workerSpawn()
    ),
  runSerial: (command) => runWithTestHome(command, workerEnvironment(process.env, { env: {} })),
  onInterrupt: (handler) => {
    for (const name of INTERRUPTS) process.on(name, () => handler(name));
  },
  print: (line, isFailure) => (isFailure ? error(line) : log(line)),
});

function parseArguments(argv: readonly string[]): { laneId: string; command: string[] } {
  const separator = argv.indexOf('--');
  const options = separator === -1 ? argv : argv.slice(0, separator);
  const laneId = options.find((arg) => arg.startsWith('--lane='))?.slice('--lane='.length);
  if (!laneId || separator === -1) {
    throw new Error(
      `run-test-workers: expected --lane=<id> -- <bun test command> | received: ${JSON.stringify(argv.join(' '))}`
    );
  }
  return { laneId, command: argv.slice(separator + 1) };
}

/**
 * Runs the lane named in `argv` and returns the exit code.
 *
 * @example
 * const code = await main(['--lane=api-unit', '--', 'bun', 'test', '--isolate=modules', 'tests/unit']);
 */
export async function main(
  argv: readonly string[],
  deps: RunnerDeps = systemDeps()
): Promise<number> {
  const { laneId, command } = parseArguments(argv);
  const lane = laneById(laneId as TestLaneId);
  const plain = laneSpec(lane, command, deps.launcher, deps.platform);
  const rootDir = deps.rootDir ?? ROOT_DIR;
  const mergedPath = deps.mergedPath ?? join(rootDir, workerReportPath(lane));
  const width = resolveWorkerCount(
    deps.env,
    deps.cpus,
    deps.platform,
    lane.workers?.defaultWidth,
    lane.workers?.windowsWidth
  );
  const bunWorkers = lane.workers?.bunWorkers ?? false;

  const { extra } = splitLaneCommand(command, plain.testDir);
  if (extra.length > 0) {
    // Not the whole lane, so no merged report: and none left over from another run.
    rmSync(mergedPath, { force: true });
    info(`${laneId}: ${extra.join(' ')} selects files, so this run has no census and no report`);
    return deps.runSerial(bunWorkers ? withBunWorkers(command, width) : command);
  }

  const timingsPath = join(rootDir, workerTimingsPath(lane));
  if (bunWorkers) discardUnreadableTimings(timingsPath);
  const spec = bunWorkers
    ? { ...plain, command: withBunWorkers(command, width, timingsPath) }
    : plain;
  const cancellation = new AbortController();
  const interrupt: { by: Interrupt | null } = { by: null };
  deps.onInterrupt((signal) => {
    interrupt.by ??= signal;
    cancellation.abort();
  });

  info(`${laneId}: ${width} worker${width === 1 ? '' : 's'} (${WORKERS_ENV} overrides)`);
  const { verdict, wallMs } = await runWorkerLane({
    spec,
    count: bunWorkers ? 1 : width,
    mergedPath,
    signal: cancellation.signal,
    start: deps.start,
  });

  for (const line of formatLaneSummary(laneId, verdict, wallMs)) {
    deps.print(line, line.startsWith('FAILED '));
  }
  if (interrupt.by) return 128 + (constants.signals[interrupt.by] ?? 0);
  return verdict.failures.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (caught) {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exit(1);
  }
}
