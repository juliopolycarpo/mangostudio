// Tracked weights for the api-integration lane, which splits by them across its
// worker processes (`laneSpec` in ./test-workers.ts reads `LANE_WEIGHTS`) and
// across CI's shards (./weighted-shard.ts). A weight is a file's measured wall
// time in seconds, rounded to whole seconds below 10 s and to multiples of 5
// from 10 s up, so a re-measure that finds a file 10% slower leaves its line
// alone. Only files of 3 s and more
// are listed; every other file weighs 1 (`DEFAULT_FILE_WEIGHT` in
// ./test-workers.ts).
//
// These are source and not a timings file: the partition is a function of the
// commit, the same on every machine and every run, which is what lets a
// cross-file leak be reproduced from a SHA. A stale weight costs balance and
// nothing else, so nothing has to keep them fresh. To refresh one, read the
// `time` of each file's `<testsuite>` in a lane's merged report
// (`.mango/artifacts/test-workers/<lane>.xml`), average a few runs, round as
// above, and keep the keys in path order. `scripts/tests/test-lane-weights.unit.test.ts`
// checks that every key is a file its lane owns.
//
// The figures come from the per-file times of the lane's own runner, at four
// workers.

import type { TestLaneId } from './test-lanes';

/** Whole seconds a lane's test file is worth to the split, by the path the lane's census spells it. */
export type FileWeights = Readonly<Record<string, number>>;

/**
 * Api integration lane (`tests/integration`, run from `apps/api`): paths are workspace-relative.
 * From the JUnit `time` of each file in the two CI shards of four main runs
 * (2026-11-27, 168 files, 236 s), where the lane runs as one process per shard.
 */
const API_INTEGRATION_LANE_WEIGHTS: FileWeights = {
  'tests/integration/cli/runtime-binary-probe.integration.test.ts': 5,
  'tests/integration/cli/ssh-client-probe.integration.test.ts': 5,
  'tests/integration/modules/environments/wsl-runtime-scripts.integration.test.ts': 9,
  'tests/integration/modules/file-checkpoints/large-file-checkpoints.integration.test.ts': 10,
  'tests/integration/routes/environment-entities.integration.test.ts': 4,
  'tests/integration/routes/git-worktrees.integration.test.ts': 3,
  'tests/integration/routes/git-write.integration.test.ts': 5,
  'tests/integration/routes/realtime-routes.integration.test.ts': 4,
  'tests/integration/routes/terminal-socket.integration.test.ts': 25,
  'tests/integration/server/slow-route-idle-timeout.integration.test.ts': 25,
  'tests/integration/server/sse-stream-idle-timeout.integration.test.ts': 15,
  'tests/integration/server/start-server.integration.test.ts': 15,
  'tests/integration/services/machine-onboarding.integration.test.ts': 10,
  'tests/integration/services/rust-command-compat.integration.test.ts': 5,
  'tests/integration/services/rust-runtime-library-propagation.integration.test.ts': 5,
  'tests/integration/services/rust-runtime-library-removal.integration.test.ts': 4,
  'tests/integration/services/rust-runtime-qualification.integration.test.ts': 20,
  'tests/integration/services/rust-snapshot-compat.integration.test.ts': 5,
  'tests/integration/services/spawn-runtime-child.integration.test.ts': 15,
};

/**
 * The weights of each lane that splits by them, on every platform. The root and api
 * unit lanes have none: one `bun test --parallel=N` hands out their files as its
 * workers come free, so there is no split to balance.
 */
export const LANE_WEIGHTS: Readonly<Partial<Record<TestLaneId, FileWeights>>> = {
  'api-integration': API_INTEGRATION_LANE_WEIGHTS,
};
