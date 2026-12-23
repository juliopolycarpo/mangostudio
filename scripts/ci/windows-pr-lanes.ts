#!/usr/bin/env bun
// The two test lanes of the Windows pull-request job, run at the same time.
//
//   bun ./scripts/ci/windows-pr-lanes.ts
//
// One after the other they took 411 to 576 s on the four-core runner; together 292 to 412 s,
// with no failed case in six jobs of either mode (docs/reference/ci.md has the measurement).
// `bun run test` already runs these lanes side by side on every platform, so they share no state.
//
// Both lanes always finish, so one push shows both failures. The API lane's lines
// start with `@mangostudio/api test:unit:` and the root lane's have no prefix, which keeps the
// shared log readable. Exits 1 when either lane fails.

import { runCommand, runParallel, type RunResult } from '../lib/exec';
import { exitWithResults } from '../lib/summary';

export interface TestLane {
  /** Names the lane in the summary. */
  readonly label: string;
  readonly command: readonly string[];
}

export const WINDOWS_PR_LANES: readonly TestLane[] = [
  { label: 'api-unit', command: ['bun', 'run', '--filter', '@mangostudio/api', 'test:unit'] },
  { label: 'root-scripts', command: ['bun', 'run', 'test:scripts:workers'] },
];

export type RunLane = (label: string, command: string[]) => Promise<RunResult>;

/**
 * Starts every lane at once and resolves when all have ended, results in lane order. A lane
 * that fails does not stop the others.
 * // Usage: exitWithResults(await runLanesTogether(WINDOWS_PR_LANES));
 */
export function runLanesTogether(
  lanes: readonly TestLane[],
  runLane: RunLane = (label, command) => runCommand(label, command)
): Promise<RunResult[]> {
  return runParallel(lanes.map((lane) => () => runLane(lane.label, [...lane.command])));
}

if (import.meta.main) exitWithResults(await runLanesTogether(WINDOWS_PR_LANES));
