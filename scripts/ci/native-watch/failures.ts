// What a failed native run broke, read from the receipts its jobs uploaded, as lines for the
// tracking issue. Test names come from the source under test, so they are printed only inside
// code spans, where GitHub renders no mention, link or markup.

import { join } from 'node:path';

import { isJsonRecord } from '../../lib/script-guards';

export interface NativeLaneOutcome {
  readonly id: string;
  readonly ran: boolean;
  /** Whether the lane reported a whole run, so that a test it does not name did not fail. */
  readonly complete: boolean;
  /** `file > suite > test` of every failed case, without repeats. */
  readonly failed: readonly string[];
}

export interface NativeJobOutcome {
  /** The workflow job that produced the receipt, as GitHub names it. */
  readonly job: string;
  readonly status: string;
  readonly startedAt: string;
  /** Null when the run ended before it collected any test evidence. */
  readonly lanes: readonly NativeLaneOutcome[] | null;
}

/** `RUNNER_OS` as the receipt records it, to the matrix label in the job name. */
const RUNNER_LABELS: Readonly<Record<string, string>> = {
  Linux: 'ubuntu-latest',
  macOS: 'macos-latest',
  Windows: 'windows-latest',
};
const NAMES_PER_JOB = 20;
const NAME_LENGTH = 200;
/** Above this the hidden list would near GitHub's comment limit, so it is left out. */
const RECORDED_IDS = 2_000;
const MARKER = /^<!-- native-watch-failures unknown=(\S*) ids=(\S*) -->\r?$/m;

/** Bun's JUnit identity is `file|classname|name|line`; a log case is already `suite > name`. */
function caseTitle(name: string): string {
  const identity = /^[^|]*\.(?:test|spec)\.[cm]?[jt]sx?\|(.*)\|\d*$/s.exec(name)?.[1];
  if (identity === undefined) return name;
  const separator = identity.indexOf('|');
  return [identity.slice(0, separator), identity.slice(separator + 1)].filter(Boolean).join(' > ');
}

function laneOutcome(lane: unknown): NativeLaneOutcome {
  if (
    !isJsonRecord(lane) ||
    typeof lane.id !== 'string' ||
    !/^[a-z-]+$/.test(lane.id) ||
    typeof lane.ran !== 'boolean' ||
    !Array.isArray(lane.cases)
  ) {
    throw new Error(
      `Invalid lane ${JSON.stringify(lane)?.slice(0, 200)}; expected an id, ran and cases`
    );
  }
  const failed = lane.cases.flatMap((testCase: unknown) => {
    if (!isJsonRecord(testCase) || typeof testCase.name !== 'string') return [];
    if (testCase.outcome !== 'failed' && testCase.outcome !== 'errored') return [];
    const file = typeof testCase.file === 'string' ? testCase.file : null;
    return [[file, caseTitle(testCase.name)].filter(Boolean).join(' > ')];
  });
  return {
    id: lane.id,
    ran: lane.ran,
    complete: isJsonRecord(lane.summary),
    failed: [...new Set(failed)],
  };
}

/** Reduce one receipt to what the report prints. // Usage: nativeJobOutcome(await Bun.file(path).json()) */
export function nativeJobOutcome(receipt: unknown): NativeJobOutcome {
  const host = isJsonRecord(receipt) ? receipt.host : undefined;
  const label = isJsonRecord(host) ? RUNNER_LABELS[String(host.runnerOS)] : undefined;
  if (
    !isJsonRecord(receipt) ||
    label === undefined ||
    typeof receipt.status !== 'string' ||
    !/^[a-z-]+$/.test(receipt.status) ||
    typeof receipt.startedAt !== 'string'
  ) {
    throw new Error(
      `Invalid receipt host ${JSON.stringify(host)}; expected a runnerOS, status and startedAt`
    );
  }
  const lanes = isJsonRecord(receipt.tests) ? receipt.tests.lanes : null;
  return {
    job: `Native candidate (${label})`,
    status: receipt.status,
    startedAt: receipt.startedAt,
    lanes: Array.isArray(lanes) ? lanes.map(laneOutcome) : null,
  };
}

/**
 * Read every `receipt.json` under `directory`, keeping the newest attempt of
 * each job. A missing directory or an unreadable receipt leaves that job without results: the
 * report must still go out.
 * @example await readNativeJobOutcomes('/tmp/native-receipts');
 */
export async function readNativeJobOutcomes(
  directory: string,
  log: (line: string) => void = console.log
): Promise<NativeJobOutcome[]> {
  const jobs = new Map<string, NativeJobOutcome>();
  let paths: string[] = [];
  try {
    paths = await Array.fromAsync(new Bun.Glob('**/receipt.json').scan({ cwd: directory }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const path of paths.sort()) {
    try {
      const outcome = nativeJobOutcome(await Bun.file(join(directory, path)).json());
      if (outcome.startedAt >= (jobs.get(outcome.job)?.startedAt ?? ''))
        jobs.set(outcome.job, outcome);
    } catch (error) {
      log(`::warning::unreadable native receipt ${path}: ${String(error).slice(0, 300)}`);
    }
  }
  return [...jobs.values()];
}

/** A test name as a code span that nothing in the name can close. */
function codeSpan(name: string): string {
  const plain = [...name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replaceAll('`', "'")];
  const cut = plain.length > NAME_LENGTH ? '…' : '';
  return `\`${plain.slice(0, NAME_LENGTH).join('')}${cut}\``;
}

function failureId(job: string, name: string): string {
  return new Bun.CryptoHasher('sha256').update(`${job}\0${name}`).digest('hex').slice(0, 12);
}

/** `Native candidate (macos-latest)` to `macos-latest`, which holds no space. */
function jobKey(job: string): string {
  return /\(([^\s()]+)\)$/.exec(job)?.[1] ?? job.replace(/\s+/g, '-');
}

interface Recorded {
  readonly ids: ReadonlySet<string>;
  /** Jobs and `job/lane`s the report had no whole result for. */
  readonly unknown: ReadonlySet<string>;
}

function recordedFailures(report: string | undefined): Recorded | null {
  const match = MARKER.exec(report ?? '');
  if (!match || match[2] === 'truncated') return null;
  return {
    unknown: new Set(match[1].split(',').filter(Boolean)),
    ids: new Set(match[2].split(',').filter(Boolean)),
  };
}

/**
 * Lines naming what each failing job broke, ending in a hidden record of those failures that the
 * next report compares against. A failure is called new only when `previousReport` had a whole
 * result for its lane and did not list it.
 * @example describeNativeFailures(['Native candidate (macos-latest)'], outcomes, lastComment);
 */
export function describeNativeFailures(
  failingJobs: readonly string[],
  outcomes: readonly NativeJobOutcome[],
  previousReport?: string
): string[] {
  const previous = recordedFailures(previousReport);
  const ids: string[] = [];
  const unknown: string[] = [];
  const sections: string[] = [];
  let total = 0;
  let fresh = 0;
  let uncompared = 0;
  for (const job of failingJobs) {
    const outcome = outcomes.find((candidate) => candidate.job === job);
    const key = jobKey(job);
    const lanes = outcome?.lanes;
    if (!lanes) {
      unknown.push(key);
      sections.push(
        '',
        `${job}:`,
        outcome
          ? `- no test results in the receipt (status \`${outcome.status}\`)`
          : '- no receipt from this job'
      );
      continue;
    }
    const failures = lanes.flatMap((lane) => {
      const comparable =
        previous !== null &&
        !previous.unknown.has(key) &&
        !previous.unknown.has(`${key}/${lane.id}`);
      return lane.failed.map((name) => {
        const id = failureId(job, name);
        ids.push(id);
        if (previous !== null && !comparable) uncompared++;
        return { name, isNew: comparable && !previous.ids.has(id) };
      });
    });
    // New ones first, so the cap cuts the ones already reported.
    failures.sort((left, right) => Number(right.isNew) - Number(left.isNew));
    const newCount = failures.filter((failure) => failure.isNew).length;
    total += failures.length;
    fresh += newCount;
    const shown = failures.slice(0, NAMES_PER_JOB);
    const lines = shown.map(({ name, isNew }) => `- ${isNew ? 'New: ' : ''}${codeSpan(name)}`);
    if (failures.length > shown.length) {
      const hiddenNew = newCount - shown.filter((failure) => failure.isNew).length;
      lines.push(
        `- and ${failures.length - shown.length} more${hiddenNew ? `, ${hiddenNew} of them new` : ''}`
      );
    }
    const notRun = lanes.filter((lane) => !lane.ran).map((lane) => lane.id);
    const partial = lanes.filter((lane) => lane.ran && !lane.complete).map((lane) => lane.id);
    unknown.push(...[...notRun, ...partial].map((lane) => `${key}/${lane}`));
    if (notRun.length) lines.push(`- Lanes that did not run: ${notRun.join(', ')}`);
    if (partial.length) lines.push(`- Lanes without a complete result: ${partial.join(', ')}`);
    if (!lines.length)
      lines.push(
        `- no failing test recorded (status \`${outcome.status}\`); read the job's receipt`
      );
    sections.push('', `${job}, ${failures.length} failing:`, ...lines);
  }
  const summary =
    previous === null || total === 0
      ? []
      : [
          '',
          `${fresh} of ${total} failing tests are new since the previous report.${
            uncompared
              ? ` ${uncompared} could not be compared: it had no result for their lane.`
              : ''
          }`,
        ];
  return [
    ...summary,
    ...sections,
    '',
    `<!-- native-watch-failures unknown=${unknown.join(',')} ids=${ids.length > RECORDED_IDS ? 'truncated' : ids.join(',')} -->`,
  ];
}
