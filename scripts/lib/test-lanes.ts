// The test lanes a coverage run fans out into, and where each one writes its
// structured results. One lane is one `bun test` invocation against one
// workspace.
//
// The JUnit paths here are the same strings the workspace `test:coverage`
// scripts pass to `--reporter-outfile`. `scripts/tests/test-lanes.unit.test.ts`
// reads the manifests and fails if the two ever drift apart, because a lane
// writing somewhere the collector does not read is a silently missing count,
// not an error.

import type { WorkspaceName } from './config';

export type TestLaneId = 'root' | 'api-unit' | 'api-integration' | 'shared' | 'frontend';

/**
 * Total-coverage floors, in percent, enforced by
 * `scripts/qa-gate/enforce-coverage-thresholds.ts` after the lane's run.
 *
 * They live here and not in `bunfig.toml` because Bun's `coverageThreshold`
 * is enforced per *file* (still true on 1.5.0; oven-sh/bun#17028): every file
 * must individually clear the bar, so any workspace with a legitimately
 * uncovered file cannot express a total-coverage gate through it (measured; see
 * docs/reference/testing.md's Frontend section).
 */
interface CoverageThresholds {
  readonly lines: number;
  readonly functions: number;
  readonly statements: number;
  readonly branches: number;
}

export interface TestLane {
  readonly id: TestLaneId;
  /** Workspace the lane's pass counts belong to; root scripts have no workspace. */
  readonly workspace: WorkspaceName | 'root';
  /**
   * Whether CI's shard matrix splits this lane's files with `--shard=i/N`.
   * The frontend opts out: Bun's LCOV is not union-mergeable across shards
   * (per-file `LF`/`FNF` are run-dependent), so its coverage must come from a
   * single invocation — it runs unsharded in its own CI job, parallelised
   * in-process with `--parallel` instead.
   */
  readonly sharded: boolean;
  /** Repo-relative JUnit XML the lane writes. */
  readonly junitPath: string;
  /**
   * Repo-relative `--timings` file. Paths inside the file are relative to the
   * lane's own cwd, so every lane needs a separate one.
   */
  readonly timingsPath?: string;
  /**
   * Repo-relative LCOV slice this lane writes, set only where a workspace owns
   * more than one lane and the slices have to be merged into the single file
   * `SHARDED_LCOV_PATHS` names. A single-lane workspace writes that file
   * directly from its own coverage dir, with nothing to merge.
   */
  readonly lcovPath?: string;
  /**
   * Set on a lane whose plain (non-coverage) run goes wide through
   * `scripts/run-test-workers.ts`. The coverage script of the same lane is not
   * affected: Bun's LCOV is not union-mergeable across processes (see below).
   */
  readonly workers?: {
    /** Workspace-relative directory of the lane's files, the last argument of its test script. */
    readonly testDir: string;
    /**
     * The lane is one `bun test --parallel=<width>` and Bun hands out the files. Only
     * for a lane that gives each file its own modules (`--isolate=modules`): which
     * files share a worker then changes from run to run. A lane without it is
     * split across processes of its own.
     */
    readonly bunWorkers?: boolean;
    /**
     * Each worker must prove it left no process behind: it leads a process group
     * of its own, runs without `--no-orphans` (which would kill the evidence), and
     * the lane fails, naming the process, when one outlives it. For lanes whose
     * tests spawn the runtime, servers and shells.
     */
    readonly settle?: boolean;
    /** The lane's own default width, when it is not the runner's (six). */
    readonly defaultWidth?: number;
    /**
     * The lane's default width on Windows, where the runner's is one (serial).
     * Only a lane whose files start no loopback server may name one: the serial
     * pin exists for `ECONNRESET` under concurrent workers.
     */
    readonly windowsWidth?: number;
    /**
     * Test files outside `testDir` that the lane's command also runs, as the
     * `file` attribute of their JUnit cases spells them. For a lane whose last
     * argument is a path *filter* and not a directory, which `bun test`
     * matches as a substring of every test file's path.
     */
    readonly alsoRuns?: readonly string[];
  };
  /** Repo-relative manifest declaring the lane's coverage script. */
  readonly manifest: string;
  /** Script key inside that manifest. */
  readonly coverageScript: string;
  /** Present only for lanes with a total-coverage gate. */
  readonly coverageThresholds?: CoverageThresholds;
}

export const JUNIT_DIR = '.mango/artifacts/junit';

/**
 * Where the worker runner puts a lane's merged report. Deliberately not
 * `JUNIT_DIR`: a lane's `junitPath` is its coverage run's evidence (the QA gate
 * and the shard merge read it), and a plain run that wrote there could leave a
 * green report behind for a coverage lane that died before writing its own.
 *
 * @example
 * workerReportPath(laneById('api-unit')); // => '.mango/artifacts/test-workers/api-unit.xml'
 */
export const workerReportPath = (lane: Pick<TestLane, 'id'>): string =>
  `.mango/artifacts/test-workers/${lane.id}.xml`;

/**
 * Where the plain run of a `bunWorkers` lane keeps its `--timings`. Apart from
 * `TIMINGS_DIR`: those snapshots decide CI's shard partition and are an input of a
 * cached task, and a plain run must change neither.
 *
 * @example
 * workerTimingsPath(laneById('root')); // => '.mango/artifacts/test-workers/root-timings.json'
 */
export const workerTimingsPath = (lane: Pick<TestLane, 'id'>): string =>
  `.mango/artifacts/test-workers/${lane.id}-timings.json`;

/**
 * Where each lane's `--timings` file lives.
 *
 * For a sharded lane, a timing snapshot is part of the partition. Without
 * it, `--shard=i/N` is a round-robin over the alphabetical file list, so
 * all N shards derive the same partition
 * independently and cannot disagree. With them the partition is a function of
 * a *shared file*, and N shards that read different bytes will not cover the
 * file set between them — some files run twice, others not at all, and every
 * shard still exits 0. The duplicate-claim check in `mergeLaneSlices`
 * (`scripts/ci/merge-timings-shards.ts`) is what turns that into a failure.
 *
 * The unisolated `api-integration` lane has none: its test files share process
 * state, so its shards split by the tracked weights in `test-lane-weights.ts`,
 * which are committed.
 *
 * The unsharded frontend lane keeps one too: `--timings` also balances
 * `--parallel` workers by measured wall time instead of file order.
 */
export const TIMINGS_DIR = '.mango/artifacts/timings';

export const TEST_LANES: readonly TestLane[] = [
  {
    id: 'root',
    workspace: 'root',
    sharded: true,
    junitPath: `${JUNIT_DIR}/root.xml`,
    // Turbo hashes this input explicitly and restores the updated slice with
    // the JUnit report. A hit must describe the same partition as a fresh run.
    timingsPath: `${TIMINGS_DIR}/root.json`,
    // The plain run (`test:scripts:workers`, the unit phase of `bun run test`)
    // uses Bun's own workers; `test:scripts` stays one process because it is the
    // coverage phase's and CI's, and writes `junitPath`.
    //
    // `scripts` is a substring filter, not a directory: `bun test scripts` also
    // runs the two api files below, whose names end in `-scripts`. They are in
    // both lanes today and stay in both, so the lanes run the same tests;
    // `root-lane-workers.unit.test.ts` fails when this list and the filter's
    // matches disagree.
    //
    // `windowsWidth`: the Windows runner is serial by default and this lane then took 560 to
    // 660 s of the native qualification's 900 s `bun run test` deadline (the 907 s worst of
    // 115 passing runs). Two workers halve the critical path; the loopback `ECONNRESET` that
    // keeps the other lanes serial was measured in the api-unit lane only.
    workers: {
      testDir: 'scripts',
      bunWorkers: true,
      windowsWidth: 2,
      alsoRuns: [
        'apps/api/tests/integration/modules/environments/wsl-runtime-scripts.integration.test.ts',
        'apps/api/tests/unit/modules/environments/runtime-slot-scripts.test.ts',
      ],
    },
    manifest: 'package.json',
    coverageScript: 'test:scripts',
  },
  // The api workspace is two lanes, not one, because its two suites need
  // opposite isolation settings. Unit stays isolated (`--isolate=modules`: a
  // module graph per file, one global per worker): dropping isolation there
  // costs 172 failures (measured; see docs/reference/testing.md). Both its runs go
  // wide with Bun's own workers, which 1.4.3 made safe (oven-sh/bun#44581):
  // `test:unit` at the runner's width (`workers` below), `test:coverage:unit` at
  // `--parallel=4`. The coverage run stays one invocation because a union of
  // per-process LCOV carried 3,501 extra zero-hit line keys on two strict
  // comparisons and nobody has explained why; one invocation writes a single LCOV. Integration runs with no
  // `--parallel` at all — it passes without isolation by design, and Bun's
  // isolate machinery is what intermittently wedges the whole invocation in CI
  // (oven-sh/bun#39709 — the runner never exits, or `spawnSync` stalls inside
  // isolate workers), so the spawn-heavy integration files stay out of it while
  // that issue is open; the unit lane's worker width does not change that. Each
  // lane writes its own LCOV slice, and the api `test:coverage`
  // script delegates to scripts/ci/run-workspace-coverage.ts, which runs both
  // lanes whatever the earlier one did and merges the slices into the single
  // `coverage/api/lcov.info` the coverage readers expect. That is one more merge hop than the other
  // workspaces take, and merge-lcov-shards.ts is not strictly associative —
  // its "shape" record is whichever input covered the most lines, so a
  // pre-merged pair can win a shape a flat merge would have given to a
  // per-shard record. The drift is the same kind and order the sharded merge
  // already documents (lines flat, functions approximate), not a new class of
  // error.
  {
    id: 'api-unit',
    workspace: 'api',
    sharded: true,
    junitPath: `${JUNIT_DIR}/api-unit.xml`,
    timingsPath: `${TIMINGS_DIR}/api-unit.json`,
    lcovPath: '.mango/artifacts/coverage/api-unit/lcov.info',
    workers: { testDir: 'tests/unit', bunWorkers: true },
    manifest: 'apps/api/package.json',
    coverageScript: 'test:coverage:unit',
  },
  {
    id: 'api-integration',
    workspace: 'api',
    sharded: true,
    junitPath: `${JUNIT_DIR}/api-integration.xml`,
    // These files share an unisolated module graph, so the other files in a
    // shard decide what each one inherits: the in-memory database,
    // `mock.module` registrations, the
    // memoized `getAuth()`. A timings-balanced partition is a function of a
    // file that is refreshed every run and cached across runs, so it rotates:
    // a file's companions change from run to run and a leak surfaces as an
    // intermittent failure in a file nobody touched. So the split must be a
    // function of the commit, and no timings snapshot goes into it.
    //
    // The CI shards split by the tracked weights in `test-lane-weights.ts`
    // (`partitionByWeight`, through scripts/run-weighted-shard.ts), which is
    // committed data like the file list: the same commit gives the same files in
    // the same shard, and a retried shard gets its first attempt's partition. Bun's
    // round-robin `--shard=i/N` was the split before, chosen for the same
    // reason. It cost balance: on the 168 files of this lane the per-file JUnit
    // times of four main CI runs (236 s in all) put 65 s and 171 s on the two
    // round-robin shards, and 118 s and 118 s on the two weighted ones. Those are
    // sums of measured file times, not a measured weighted run;
    // `weighted-shard.unit.test.ts` pins that no shard count from 2 to 8 ends up
    // more than 5% above the mean.
    //
    // Note what this does *not* buy: the partition is stable for a given file
    // set and weight table, not across them. Adding a file or changing a weight
    // moves files between shards. Detection of the leak class itself is the
    // randomized-order nightly's job
    // (`.github/workflows/randomized-order-nightly.yml`).
    //
    // The plain `test:integration` run is the one place the lane goes wider: as
    // several processes, each an unisolated `bun test` over the explicit files
    // `partitionByWeight` gives it, in path order. A worker of width N has the
    // companions of CI shard i/N (`MANGO_TEST_WORKERS=2` reproduces a two-shard
    // CI split). `settle` makes each worker prove it left no
    // process behind (these tests spawn the runtime, servers and shells).
    // `test:coverage:integration` stays one process per shard, for the reason
    // the api-unit entry gives.
    lcovPath: '.mango/artifacts/coverage/api-integration/lcov.info',
    workers: { testDir: 'tests/integration', defaultWidth: 4, settle: true },
    manifest: 'apps/api/package.json',
    coverageScript: 'test:coverage:integration',
  },
  {
    id: 'shared',
    workspace: 'shared',
    sharded: true,
    junitPath: `${JUNIT_DIR}/shared.xml`,
    timingsPath: `${TIMINGS_DIR}/shared.json`,
    manifest: 'apps/shared/package.json',
    coverageScript: 'test:coverage',
  },
  {
    id: 'frontend',
    workspace: 'frontend',
    sharded: false,
    junitPath: `${JUNIT_DIR}/frontend.xml`,
    timingsPath: `${TIMINGS_DIR}/frontend.json`,
    manifest: 'apps/frontend/package.json',
    coverageScript: 'test:coverage',
    // Measured 2026-08-22 on the full 168-file suite: 81.78 / 77.33 / 81.92 /
    // 54.27 (Bun's own instrumentation — not comparable to the retired
    // istanbul figures 76.1 / 68.08 / 72.84 / 78.78). The floors are unchanged
    // from the 2026-08-21 measurement of 82.35 / 77.53 / 82.39 / 54.45, which
    // set them ~1pt below it for run-to-run LCOV jitter; dropping
    // `src/lib/utils.ts` and `src/utils/model-utils.ts` from
    // `coveragePathIgnorePatterns` and covering `build.ts` moved the reported
    // figures down within that headroom rather than through it. A miss fails
    // the lane's own CI job — see enforce-coverage-thresholds.ts.
    coverageThresholds: { lines: 81, functions: 76, statements: 81, branches: 53 },
  },
];

/**
 * Workspaces whose LCOV the merge job stages back into the checkout from the
 * per-job artifacts, keyed by workspace. The sharded lanes need the real
 * merge in `merge-lcov-shards.ts`; the frontend contributes exactly one file
 * from its own job, for which the merge degenerates to a copy. The api entry
 * is one path even though the workspace is two lanes: its `test:coverage`
 * script merges the per-lane slices into this file before the shard uploads.
 */
export const SHARDED_LCOV_PATHS: Readonly<Record<string, string>> = {
  api: '.mango/artifacts/coverage/api/lcov.info',
  shared: '.mango/artifacts/coverage/shared/lcov.info',
  frontend: '.mango/artifacts/coverage/frontend/lcov.info',
};

export const laneById = (id: TestLaneId): TestLane => {
  const lane = TEST_LANES.find((candidate) => candidate.id === id);
  if (!lane) throw new Error(`Unknown test lane: ${id}`);
  return lane;
};
