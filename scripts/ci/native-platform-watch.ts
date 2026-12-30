#!/usr/bin/env bun
// Tracking issues for scheduled workflows: native-bun-qualification.yml,
// nightly-distribution-health.yml, randomized-order-nightly.yml and protocol-fuzz.yml.
//
//   bun ./scripts/ci/native-platform-watch.ts gate
//     Native run only. Writes `skip=true|false` to GITHUB_OUTPUT: a scheduled run is skipped
//     when main still sits at the commit the last successful scheduled run qualified.
//   bun ./scripts/ci/native-platform-watch.ts report --watch <name> --results "<result> ..." [--dry-run] [--rehearse failure|success]
//       [--receipts <directory>]
//     Opens, comments on or closes that watch's issue for the run's job results,
//     which are `needs.*.result` joined by spaces. With --receipts (the native run) the report
//     also names the failing tests, the lanes that did not run and which failures are new.
//
// Reads GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_EVENT_NAME, GITHUB_SHA,
// GITHUB_REF, GITHUB_RUN_ID and GITHUB_SERVER_URL from the Actions environment.

import { appendFileSync } from 'node:fs';

import { GithubNativeWatchApi } from './native-watch/api';
import {
  isWatchName,
  reportScheduledResult,
  shouldSkipScheduledRun,
  WATCHES,
  type WatchName,
} from './native-watch/decide';
import { readNativeJobOutcomes } from './native-watch/failures';

export type WatchCommand =
  | { readonly kind: 'gate' }
  | {
      readonly kind: 'report';
      readonly watch: WatchName;
      readonly results: readonly string[];
      readonly dryRun: boolean;
      readonly rehearsal?: 'failure' | 'success';
      /** Directory holding the native jobs' receipts, to name what broke. */
      readonly receipts?: string;
    };

const USAGE = `gate | report --watch ${Object.keys(WATCHES).join('|')} --results "<result> ..." [--dry-run] [--rehearse failure|success] [--receipts <directory>]`;

/**
 * Parse the command line; any other shape is refused before network access.
 * @example parseWatchArguments(['report', '--watch', 'native', '--results', 'success failure']);
 */
export function parseWatchArguments(args: readonly string[]): WatchCommand {
  const [command, ...rest] = args;
  if (command === 'gate' && rest.length === 0) return { kind: 'gate' };
  if (command === 'report') {
    let watch: string | undefined;
    let results: string[] = [];
    let dryRun = false;
    let rehearsal: 'failure' | 'success' | undefined;
    let receipts: string | undefined;
    for (let index = 0; index < rest.length; index++) {
      const flag = rest[index];
      if (flag === '--dry-run') dryRun = true;
      else if (flag === '--watch' && rest[index + 1] !== undefined) watch = rest[++index];
      else if (flag === '--receipts' && rest[index + 1] !== undefined) receipts = rest[++index];
      else if (flag === '--results' && rest[index + 1] !== undefined) {
        results = rest[++index].split(/\s+/).filter(Boolean);
      } else if (flag === '--rehearse' && rest[index + 1] !== undefined) {
        const value = rest[++index];
        if (value !== 'failure' && value !== 'success') {
          throw new Error(
            `Invalid rehearsal ${JSON.stringify(value)}; expected failure or success`
          );
        }
        rehearsal = value;
      } else throw new Error(`Invalid arguments ${JSON.stringify(args)}; expected ${USAGE}`);
    }
    if (watch === undefined || !isWatchName(watch) || results.length === 0) {
      throw new Error(`Invalid arguments ${JSON.stringify(args)}; expected ${USAGE}`);
    }
    return { kind: 'report', watch, results, dryRun, rehearsal, receipts };
  }
  throw new Error(`Invalid arguments ${JSON.stringify(args)}; expected ${USAGE}`);
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value)
    throw new Error(`Invalid ${name} ${JSON.stringify(value)}; expected a nonempty value`);
  return value;
}

async function main(): Promise<void> {
  const command = parseWatchArguments(Bun.argv.slice(2));
  const repository = requiredEnvironment('GITHUB_REPOSITORY');
  const api = new GithubNativeWatchApi(repository, requiredEnvironment('GITHUB_TOKEN'));
  const sha = requiredEnvironment('GITHUB_SHA');
  if (command.kind === 'gate') {
    const decision = await shouldSkipScheduledRun({
      api,
      event: requiredEnvironment('GITHUB_EVENT_NAME'),
      sha,
    });
    console.log(decision.reason);
    appendFileSync(requiredEnvironment('GITHUB_OUTPUT'), `skip=${decision.skip}\n`);
    return;
  }
  const runId = Number(requiredEnvironment('GITHUB_RUN_ID'));
  await reportScheduledResult({
    api,
    watch: command.watch,
    ref: requiredEnvironment('GITHUB_REF'),
    sha,
    runId,
    runUrl: `${requiredEnvironment('GITHUB_SERVER_URL')}/${repository}/actions/runs/${runId}`,
    event: requiredEnvironment('GITHUB_EVENT_NAME'),
    results: command.results,
    dryRun: command.dryRun,
    rehearsal: command.rehearsal,
    outcomes:
      command.receipts === undefined ? undefined : await readNativeJobOutcomes(command.receipts),
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
