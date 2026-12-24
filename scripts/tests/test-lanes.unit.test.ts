import { describe, expect, it } from 'bun:test';
import { dirname, join } from 'node:path';

import { ALL_WORKSPACE_NAMES, ROOT_DIR } from '../lib/config';
import { parseShard, shardedCoverageWorkspaces, testLaneEnv } from '../lib/test';
import {
  JUNIT_DIR,
  laneById,
  SHARDED_LCOV_PATHS,
  TEST_LANES,
  workerReportPath,
} from '../lib/test-lanes';

const readScripts = async (manifest: string): Promise<Record<string, string>> => {
  const json = (await Bun.file(join(ROOT_DIR, manifest)).json()) as {
    scripts?: Record<string, string>;
  };
  return json.scripts ?? {};
};

describe('test lane declarations', () => {
  // The lane table is what the shard collector reads; the manifests are what
  // actually runs. A lane writing its report somewhere the collector does not
  // look is a silently missing count on a green-looking run, so pin the pair.
  it.each([...TEST_LANES])(
    'the $id lane writes JUnit where the lane table says it does',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      const script = scripts[lane.coverageScript];
      expect(script).toBeDefined();
      // Workspace manifests reach the repo root through `../../`; the root one
      // does not.
      const expected =
        lane.manifest === 'package.json' ? lane.junitPath : `../../${lane.junitPath}`;
      expect(script).toContain(`--reporter-outfile=${expected}`);
      expect(script).toContain('--reporter=junit');
    }
  );

  // Same pinning as the JUnit paths above, for a stronger reason: for sharded
  // lanes the timings file decides which files each shard runs, so a lane
  // reading one path while the merge step writes another balances against a
  // file nothing updates — and silently keeps the old split forever.
  it.each(TEST_LANES.filter((lane) => lane.timingsPath))(
    'the $id lane reads timings from where the lane table says it does',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      const script = scripts[lane.coverageScript];
      const expected =
        lane.manifest === 'package.json' ? lane.timingsPath : `../../${lane.timingsPath}`;
      expect(script).toContain(`--timings=${expected}`);
      // Without this the lanes read a timings file and never refresh it.
      expect(script).toContain('--update-timings');
    }
  );

  // Same pinning as the JUnit and timings paths, for the merge step's inputs:
  // `lcovPath` is what run-workspace-coverage.ts merges, `--coverage-dir` is
  // what actually gets written. Drift means merging a slice nothing produced,
  // which reports one lane's coverage as the whole workspace's — on a run
  // where every job still exits 0.
  it.each(TEST_LANES.filter((lane) => lane.lcovPath))(
    'the $id lane writes LCOV where the lane table says it does',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      const dir = dirname(lane.lcovPath as string);
      const expected = lane.manifest === 'package.json' ? dir : `../../${dir}`;
      expect(scripts[lane.coverageScript]).toContain(`--coverage-dir=${expected}`);
    }
  );

  // The inverse direction: a lane that opts out must not carry the flags, or it
  // writes a slice the merge step then treats as authoritative for a lane it is
  // not balancing.
  it.each(TEST_LANES.filter((lane) => !lane.timingsPath))(
    'the $id lane passes no timings flags',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      expect(scripts[lane.coverageScript]).not.toContain('--timings=');
      expect(scripts[lane.coverageScript]).not.toContain('--update-timings');
    }
  );

  // The unisolated API integration files share a module
  // graph and a shard's companions decide what it inherits. A timings-balanced
  // partition rotates every run (the file is refreshed and cached), which
  // turns any leak into an intermittent failure in a file nobody touched.
  // The shards split by the tracked weights, which are committed, so the same
  // commit always splits the same way. Pinned so re-adding timings is a
  // deliberate act: reproducibility is the more expensive thing to lose.
  it('the unisolated api-integration lane opts out of timings', () => {
    const lane = laneById('api-integration');
    expect(lane.sharded).toBe(true);
    expect(lane.timingsPath).toBeUndefined();
  });

  it('every sharded lane takes the shard argument', async () => {
    for (const lane of TEST_LANES.filter((candidate) => candidate.sharded)) {
      const scripts = await readScripts(lane.manifest);
      expect(scripts[lane.coverageScript]).toContain('$MANGOSTUDIO_BUN_TEST_ARGS');
    }
  });

  // An unsharded lane must not even reference the shard variable: its LCOV is
  // whole-run coverage, and a `--shard` leaking in would make the merge treat a
  // fraction of the suite as the whole lane — every job still exiting 0.
  it.each(TEST_LANES.filter((lane) => !lane.sharded))(
    'the unsharded $id lane cannot receive a shard argument',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      expect(scripts[lane.coverageScript]).not.toContain('$MANGOSTUDIO_BUN_TEST_ARGS');
      expect(scripts[lane.coverageScript]).not.toContain('--shard');
    }
  );

  // Keyed by workspace, not lane: the api workspace is two lanes whose LCOV
  // slices its own `test:coverage` script merges into the one staged file.
  it('covers every workspace in the staged-LCOV table', () => {
    const workspaces = new Set(
      TEST_LANES.filter((lane) => lane.workspace !== 'root').map((lane) => lane.workspace)
    );
    expect(new Set(Object.keys(SHARDED_LCOV_PATHS))).toEqual(workspaces);
  });

  // Every workspace has at least one lane (api has two), and no two lanes
  // share a JUnit path — the second half is what stops one lane from
  // overwriting another's report and halving the reported test count.
  it('covers every workspace plus root, with unique JUnit paths', () => {
    const covered = new Set(TEST_LANES.map((lane) => lane.workspace));
    expect(covered).toEqual(new Set(['root', ...ALL_WORKSPACE_NAMES]));
    expect(new Set(TEST_LANES.map((lane) => lane.junitPath)).size).toBe(TEST_LANES.length);
  });

  // `coverageThresholds` reads as per-lane infrastructure, but nothing in the
  // registry enforces it — the gate is a `&&` appended to one workspace's
  // coverage script. Declaring floors on a second lane without chaining the
  // enforcer there would be a gate that never runs, and every gate stays green
  // while it does not run. Iterated over the registry rather than pinned to
  // `frontend` so the declaration and the wiring cannot drift apart.
  //
  // Sharded lanes cannot be wired this way at all: each shard's LCOV is
  // partial, so a per-package chain would fail every run. Their floors belong
  // in the merge job, so a declaration here is asserted to be an error.
  it.each(TEST_LANES.filter((lane) => lane.coverageThresholds))(
    'the $id lane chains enforcement of the floors it declares',
    async (lane) => {
      expect(lane.sharded).toBe(false);
      const scripts = await readScripts(lane.manifest);
      expect(scripts[lane.coverageScript]).toContain(
        `bun ../../scripts/qa-gate/enforce-coverage-thresholds.ts ${lane.id}`
      );
    }
  );
});

describe('api lanes', () => {
  // The two api suites need opposite isolation settings, which is why the
  // workspace is two lanes at all. Unit without isolation is 172 failures
  // (measured on 1.4.0; 351 on the current tree on 1.4.2); integration inside
  // Bun's isolate machinery is the intermittent runner hang (oven-sh/bun#39709)
  // that burned CI's timeout-minutes. Pin both directions so neither flag
  // drifts onto the other lane. The unit coverage run is four in-process
  // workers (`--parallel=N` implies `--isolate`), which Bun 1.4.3 made safe:
  // see "Known upstream blocker on the unit lane" in docs/reference/testing.md.
  it('keeps the unit lane isolated and never --no-isolate', async () => {
    const scripts = await readScripts(laneById('api-unit').manifest);
    const script = scripts[laneById('api-unit').coverageScript];
    expect(script).toContain('--parallel=4');
    // `--parallel` alone implies a global per file, which costs almost twice the CPU.
    expect(script).toContain('--isolate=modules');
    expect(scripts['test:unit']).toContain('--isolate=modules');
    expect(script).not.toContain('--no-isolate');
    expect(script).toContain('tests/unit');
    expect(script).not.toContain('tests/integration');
  });

  // The runner adds `--parallel` to the command after `--` and the lane table says
  // which directory it owns, so the two have to agree: a runner told `tests/unit`
  // over a command that runs `tests/integration` would count the wrong suite.
  it('runs the plain unit script through the worker runner over the lane directory', async () => {
    const lane = laneById('api-unit');
    const scripts = await readScripts(lane.manifest);
    const script = scripts['test:unit'] ?? '';
    expect(lane.workers).toEqual({ testDir: 'tests/unit', bunWorkers: true });
    expect(script).toContain(`run-test-workers.ts --lane=${lane.id} -- bun test`);
    expect(script).not.toContain('--parallel');
    expect(script.endsWith(` ${lane.workers?.testDir}`)).toBe(true);
    expect(script).not.toContain('--shard');
  });

  // A lane's `junitPath` is its coverage run's evidence: the QA gate and the
  // shard merge read it. The worker runner's merged report from a plain run must
  // never land there, or a green report outlives a coverage lane that died
  // before writing its own.
  it.each(TEST_LANES.filter((lane) => lane.workers))(
    'writes the $id worker report away from every lane’s coverage evidence',
    (lane) => {
      const path = workerReportPath(lane);
      expect(
        TEST_LANES.map((candidate) => candidate.junitPath),
        `expected the worker report ${path} to be no lane's junitPath`
      ).not.toContain(path);
      expect(
        path.startsWith(`${JUNIT_DIR}/`),
        `expected the worker report outside ${JUNIT_DIR}/ | received: ${path}`
      ).toBe(false);
    }
  );

  // The coverage script of the same lane is one `bun test` invocation:
  // partitioned LCOV failed strict comparison twice (3,501 extra zero-hit line
  // keys), so the worker-process fan-out stays out of the lane that produces
  // it. Bun's own `--parallel` workers are a different thing: one invocation
  // writes one LCOV, so there is nothing to union.
  it.each(TEST_LANES.filter((lane) => lane.workers))(
    'keeps the $id coverage script a single bun test invocation',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      expect(scripts[lane.coverageScript]).not.toContain('run-test-workers');
      expect(scripts[lane.coverageScript]).toContain('bun test');
      // The api-unit lane isolates its files; the root lane never did.
      if (lane.id === 'api-unit') expect(scripts[lane.coverageScript]).toContain('--parallel=4');
    }
  );

  // Bun hands files to whichever worker is free, so a lane may use its workers only
  // when no file can see another's modules.
  it.each(TEST_LANES.filter((lane) => lane.workers))(
    'lets Bun’s workers run $id only if its script isolates modules',
    async (lane) => {
      const scripts = await readScripts(lane.manifest);
      const script = Object.values(scripts).find((candidate) =>
        candidate.includes(`run-test-workers.ts --lane=${lane.id} `)
      );
      expect(script?.includes('--isolate=modules')).toBe(lane.workers?.bunWorkers ?? false);
    }
  );

  // The serial Windows pin exists for loopback `ECONNRESET` under concurrent workers, seen
  // in api-unit. Only the root lane is lifted, to two, to fit the native 900 s deadline.
  it('lifts the Windows serial default for the root lane only', () => {
    const widths = TEST_LANES.filter((lane) => lane.workers?.windowsWidth !== undefined).map(
      (lane) => `${lane.id}=${lane.workers?.windowsWidth}`
    );
    expect(widths, 'expected lanes with a windowsWidth: root=2').toEqual(['root=2']);
  });

  // The integration lane's plain script takes the same runner, with the same
  // agreement between table and script, and keeps the flags that keep it out of
  // Bun's isolate machinery (the runner adds `--shard`, never `--isolate`).
  it('runs the plain integration script through the worker runner, unisolated, and settling', async () => {
    const lane = laneById('api-integration');
    const scripts = await readScripts(lane.manifest);
    const script = scripts['test:integration'] ?? '';
    expect(lane.workers).toEqual({ testDir: 'tests/integration', defaultWidth: 4, settle: true });
    expect(script).toContain(`run-test-workers.ts --lane=${lane.id} -- bun test`);
    expect(script.endsWith(` ${lane.workers?.testDir}`)).toBe(true);
    expect(script).not.toContain('--parallel');
    expect(script).not.toContain('--isolate');
    expect(script).not.toContain('--shard');
  });

  it('settles the integration lane and not the unit lane', () => {
    expect(laneById('api-integration').workers?.settle).toBe(true);
    // `--no-orphans` kills the evidence the settlement check looks for, so the
    // unit lane (which runs with it) must not claim to settle.
    expect(laneById('api-unit').workers?.settle).toBeUndefined();
  });

  it('keeps the integration lane out of isolate mode', async () => {
    const scripts = await readScripts(laneById('api-integration').manifest);
    const script = scripts[laneById('api-integration').coverageScript];
    expect(script).not.toContain('--parallel');
    expect(script).not.toContain('--isolate');
    expect(script).toContain('tests/integration');
    expect(script).not.toContain('tests/unit');
  });

  // `test:coverage` delegates to the orchestrator rather than chaining the two
  // lanes and the merge with `&&`. A chain lets one failing unit test skip the
  // integration lane *and* the merge, so a red shard uploads no integration
  // JUnit and no api LCOV at all — and when the failure is shared across the
  // shards, the merge job dies on a missing input instead of reporting the
  // test failures. Pinned as an absence of `&&` because that is the shape the
  // next person reaching for a second lane would copy.
  it('runs both lanes through the coverage orchestrator, not an && chain', async () => {
    const scripts = await readScripts('apps/api/package.json');
    const script = scripts['test:coverage'];
    expect(script).toContain('run-workspace-coverage.ts');
    expect(script).toContain('--workspace=api');
    expect(script).not.toContain('&&');
  });

  // Two lanes sharing a coverage directory would have the second overwrite the
  // first, and a slice pointed at the staged file would make the merge read its
  // own output as an input. The lane-table-to-manifest pin is in the registry
  // suite above; this pins the pair is distinct in the first place.
  it('gives each lane its own LCOV slice, separate from the staged file', () => {
    const slices = TEST_LANES.filter((lane) => lane.workspace === 'api').map(
      (lane) => lane.lcovPath
    );
    expect(slices).toHaveLength(2);
    expect(new Set(slices).size).toBe(2);
    expect(slices).not.toContain(SHARDED_LCOV_PATHS.api);
  });
});

describe('frontend lane', () => {
  const frontend = laneById('frontend');

  // Files share module state without isolation (1.4.2 leaked `mock.module` too, 1.5.0
  // does not), so the flag is load-bearing, and `--no-isolate` would quietly
  // re-share the module graph even under `--parallel`.
  it('isolates modules per file, never --no-isolate', async () => {
    const scripts = await readScripts(frontend.manifest);
    for (const key of ['test', 'test:unit', 'test:integration', 'test:coverage']) {
      expect(scripts[key]).not.toContain('--no-isolate');
    }
    // `--parallel` alone implies a global per file, which costs a third more CPU.
    for (const key of ['test:unit', 'test:integration', 'test:coverage']) {
      expect(scripts[key]).toContain('--isolate=modules');
    }
    expect(scripts['test:coverage']).toContain('--parallel=4');
  });

  // Resolver-level aliases (motion/react, the auth-client stub) live in
  // tsconfig.test.json and only reach `bun test` through this flag —
  // `bunfig.toml`'s `[test] tsconfig` key is accepted and silently ignored, so
  // without the flag the suite runs green against the real modules.
  it('every bun test script carries the tsconfig override', async () => {
    const scripts = await readScripts(frontend.manifest);
    for (const key of ['test:unit', 'test:integration', 'test:coverage']) {
      expect(scripts[key]).toContain('--tsconfig-override=./tsconfig.test.json');
    }
  });

  // The floors were measured on the full suite (82.35 / 77.53 / 82.39 / 54.45
  // on 2026-08-21) and set ~1pt under; their *presence* is what this pins —
  // the frontend went gateless between the istanbul thresholds' deletion and
  // this lane, and nothing else fails when someone deletes the numbers.
  // The wiring is pinned for every lane that declares floors, in the registry
  // suite above; this pins that the frontend is one of them.
  it('declares total-coverage floors', () => {
    const thresholds = frontend.coverageThresholds;
    expect(thresholds).toBeDefined();
    for (const metric of ['lines', 'functions', 'statements', 'branches'] as const) {
      expect(thresholds?.[metric]).toBeGreaterThan(0);
      expect(thresholds?.[metric]).toBeLessThan(100);
    }
  });

  // Bun's own `coverageThreshold` is enforced per *file* (still on 1.5.0) — any workspace
  // with a legitimately uncovered file fails every positive value — and a miss
  // prints nothing. Pinned as absent so re-adding it is a deliberate act, not a
  // copy-paste from Bun's docs.
  it('keeps the per-file bunfig threshold out of the config', async () => {
    const bunfig = await Bun.file(join(ROOT_DIR, 'apps/frontend/bunfig.toml')).text();
    // The comment in the file may (and does) explain the trap by name; only an
    // uncommented assignment re-arms it.
    expect(bunfig).not.toMatch(/^\s*coverageThreshold/m);
    // The gate reads the LCOV back, so the reporter must keep writing it.
    expect(bunfig).toContain('"lcov"');
  });

  // The Vitest lane is retired; a script that resurrects the runner would run
  // zero files (or the whole suite twice) without any other gate noticing.
  it('has no script that invokes vitest', async () => {
    const scripts = await readScripts(frontend.manifest);
    for (const [key, script] of Object.entries(scripts)) {
      expect(script, key).not.toContain('vitest');
    }
  });
});

describe('parseShard', () => {
  it('accepts a valid index/count pair', () => {
    expect(parseShard('--shard=3/8')).toEqual({ index: 3, count: 8 });
    expect(parseShard('--shard=1/1')).toEqual({ index: 1, count: 1 });
  });

  // Each of these would otherwise run a fraction of the files and exit 0.
  it.each([
    ['--shard=0/4', 'index'],
    ['--shard=5/4', 'index'],
    ['--shard=1/0', 'count'],
    ['--shard=2', 'index/count'],
    ['--shard=a/b', 'index/count'],
    ['--shard=1/2/3', 'index/count'],
    ['--shard=', 'index/count'],
  ])('rejects %s', (arg) => {
    expect(() => parseShard(arg)).toThrow();
  });
});

describe('testLaneEnv', () => {
  it('passes no shard flag when unsharded', () => {
    expect(testLaneEnv(null)).toEqual({ MANGOSTUDIO_BUN_TEST_ARGS: '' });
  });

  it('passes the shard flag to the sharded lanes', () => {
    expect(testLaneEnv({ index: 3, count: 8 })).toEqual({
      MANGOSTUDIO_BUN_TEST_ARGS: '--shard=3/8',
    });
  });
});

describe('shardedCoverageWorkspaces', () => {
  // The frontend must never enter a sharded coverage fan-out: its LCOV cannot
  // be reassembled from slices, so a shard flag reaching it silently turns a
  // fraction of the suite into "the" frontend coverage.
  it('excludes the unsharded frontend and keeps every sharded workspace', () => {
    expect(shardedCoverageWorkspaces().sort()).toEqual(['api', 'shared']);
  });
});
