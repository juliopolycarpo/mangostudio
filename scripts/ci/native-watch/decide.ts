// Decisions for the scheduled runs that keep a tracking issue: what to do with
// the issue once the run has a verdict and, for the native platform run, whether
// `main` moved since the last green one. Network access goes through `NativeWatchApi`.

import type { NativeWatchApi, TrackingIssue, WorkflowJobResult } from './api';
import { describeNativeFailures, type NativeJobOutcome } from './failures';

const NATIVE_WORKFLOW_FILE = 'native-bun-qualification.yml';
const BOT_LOGIN = 'github-actions[bot]';
const ISSUE_LABELS = ['type: ci', 'status: needs triage'] as const;

/** One issue per watch. `marker` finds it again, so changing one orphans an open issue. */
export const WATCHES = {
  native: {
    marker: 'native-platform-watch',
    title: 'native platform tests',
    subject: 'native Bun qualification',
  },
  distribution: {
    marker: 'distribution-health-watch',
    title: 'published distribution checks',
    subject: 'nightly distribution health check',
  },
  'randomized-order': {
    marker: 'randomized-order-watch',
    title: 'randomized-order tests',
    subject: 'nightly randomized-order run',
  },
  'protocol-fuzz': {
    marker: 'protocol-fuzz-watch',
    title: 'protocol fuzzing',
    subject: 'nightly protocol fuzz run',
  },
} as const;

export type WatchName = keyof typeof WATCHES;

/** Whether `value` names a watch. // Usage: isWatchName('distribution') */
export function isWatchName(value: string): value is WatchName {
  return Object.hasOwn(WATCHES, value);
}

/**
 * Every result but these two is a failure, printed as GitHub wrote it: it has
 * returned `abandoned`, which its documentation does not list. A job that
 * reaches its job-level timeout is reported as cancelled, so a hang is a
 * failure here. A run cancelled by a person never reaches the report: the
 * workflow skips that step under cancelled().
 */
function isFailing(result: string): boolean {
  return result !== 'success' && result !== 'skipped';
}

/** The run's result from its jobs' results: a failure wins, and a skipped job means no full pass. */
function overallResult(results: readonly string[]): string {
  return results.find(isFailing) ?? (results.includes('skipped') ? 'skipped' : 'success');
}

/**
 * A scheduled run is redundant when the last successful scheduled run already
 * qualified this exact commit. Manual dispatches and pull requests always run.
 * @example await shouldSkipScheduledRun({ api, event: 'schedule', sha });
 */
export async function shouldSkipScheduledRun(options: {
  api: NativeWatchApi;
  event: string;
  sha: string;
  branch?: string;
}): Promise<{ skip: boolean; reason: string }> {
  if (options.event !== 'schedule') {
    return { skip: false, reason: `${options.event} runs are never skipped` };
  }
  const last = await options.api.lastSuccessfulScheduledSha(
    NATIVE_WORKFLOW_FILE,
    options.branch ?? 'main'
  );
  if (last === options.sha) {
    return {
      skip: true,
      reason: `main is still at ${options.sha}, last qualified by a scheduled run`,
    };
  }
  return {
    skip: false,
    reason:
      last === null
        ? 'no successful scheduled run yet'
        : `main moved from ${last} to ${options.sha}`,
  };
}

/** Hidden marker that ties an issue to one watch and ref, so a branch dispatch never touches main's issue. */
export function trackingMarker(watch: WatchName, ref: string): string {
  return `<!-- ${WATCHES[watch].marker} ref=${ref} -->`;
}

function branchName(ref: string): string {
  return ref.replace(/^refs\/heads\//, '');
}

function ownedIssues(
  issues: readonly TrackingIssue[],
  { watch, ref }: ReportOptions
): TrackingIssue[] {
  const marker = trackingMarker(watch, ref);
  return issues
    .filter((issue) => issue.author === BOT_LOGIN && issue.body.includes(marker))
    .sort((left, right) => left.number - right.number);
}

export interface ReportOptions {
  api: NativeWatchApi;
  watch: WatchName;
  ref: string;
  sha: string;
  runId: number;
  runUrl: string;
  /** The job results as GitHub reports them; `cancelled` means a job timed out, see isFailing. */
  results: readonly string[];
  /** The triggering event: only a schedule (or a rehearsal) writes the tracking issue. */
  event: string;
  /** Log every mutation instead of performing it. */
  dryRun: boolean;
  /** What the native jobs' receipts hold; undefined for a watch that has no receipts. */
  outcomes?: readonly NativeJobOutcome[];
  /** Pretend the run failed or passed without native jobs, to exercise the issue paths. */
  rehearsal?: 'failure' | 'success';
  log?: (line: string) => void;
}

/** Whether a report body has a `Run: <url>` line for exactly this run; `/runs/7` must not match `/runs/70`. */
function namesRun(text: string, runUrl: string): boolean {
  return text.split(/\r?\n/).some((line) => line.trim() === `Run: ${runUrl}`);
}

async function failingJobs(options: ReportOptions): Promise<WorkflowJobResult[]> {
  const jobs = await options.api.listJobs(options.runId);
  return jobs.filter((job) => job.conclusion !== null && isFailing(job.conclusion));
}

function failingJobLines(options: ReportOptions, failed: readonly WorkflowJobResult[]): string[] {
  if (options.rehearsal === 'failure') return ['- rehearsal: no native job ran'];
  return failed.map(
    ({ name, conclusion, unassigned }) =>
      `- ${name}: ${conclusion}${unassigned ? ', GitHub assigned no runner' : ''}`
  );
}

/** The failing tests of each failing job; `previousReport` is what new failures are told from. */
function brokenTestLines(
  options: ReportOptions,
  failed: readonly WorkflowJobResult[],
  previousReport?: string
): string[] {
  const { outcomes } = options;
  if (outcomes === undefined) return [];
  // The sources and report jobs have no receipt to look for.
  const native = failed.map((job) => job.name).filter((name) => name.startsWith('Native '));
  return native.length ? describeNativeFailures(native, outcomes, previousReport) : [];
}

function issueBody(
  options: ReportOptions,
  failing: readonly string[],
  broken: readonly string[]
): string {
  return [
    trackingMarker(options.watch, options.ref),
    `The scheduled ${WATCHES[options.watch].subject} failed on \`${branchName(options.ref)}\` at \`${options.sha}\`.`,
    '',
    'Failing jobs:',
    ...(failing.length > 0 ? failing : ['- none reported; read the run for the failing step']),
    ...broken,
    '',
    `Run: ${options.runUrl}`,
    '',
    'The workflow comments here on each later failing run and closes this issue on the next green one.',
  ].join('\n');
}

/**
 * Apply a run's verdict to the tracking issue: open it (or comment on the open
 * one) after a failure or a timed-out job, comment and close it after a pass,
 * leave it alone when the run was skipped or its only failing jobs never got a
 * runner, which says nothing about the code. A manual dispatch reports nothing
 * (its branch and its issue would outlive each other), and a rehearsal on main
 * must be a dry run so it cannot touch the real issue.
 * @example await reportScheduledResult({ api, watch: 'native', ref: 'refs/heads/main', sha, runId, runUrl, results: ['failure'], event: 'schedule', dryRun: false });
 */
export async function reportScheduledResult(options: ReportOptions): Promise<void> {
  const log = options.log ?? console.log;
  const act = async (description: string, mutate: () => Promise<unknown>): Promise<void> => {
    if (options.dryRun) log(`dry run: would ${description}`);
    else {
      await mutate();
      log(description);
    }
  };
  if (options.rehearsal !== undefined && options.ref === 'refs/heads/main' && !options.dryRun) {
    throw new Error(
      `Invalid rehearsal ${options.rehearsal} on refs/heads/main without a dry run; expected a branch ref or dry_run`
    );
  }
  if (options.event !== 'schedule' && options.rehearsal === undefined) {
    log(`${options.event} run; only scheduled runs and rehearsals report`);
    return;
  }
  const verdict = options.rehearsal ?? overallResult(options.results);
  if (verdict === 'skipped') {
    log('run skipped; the tracking issue is left as it is');
    return;
  }
  const open = ownedIssues(await options.api.listOpenIssues(ISSUE_LABELS[0]), options);

  if (verdict === 'success') {
    if (open.length === 0) return log('run passed and no tracking issue is open');
    for (const issue of open) {
      await act(`comment on and close issue #${issue.number}`, async () => {
        await options.api.commentOnIssue(
          issue.number,
          `The ${WATCHES[options.watch].subject} passed at \`${options.sha}\`: ${options.runUrl}\n\nClosing.`
        );
        await options.api.closeIssue(issue.number);
      });
    }
    return;
  }

  const failed = options.rehearsal === undefined ? await failingJobs(options) : [];
  if (failed.length > 0 && failed.every((job) => job.unassigned)) {
    const names = failed.map((job) => job.name).join(', ');
    log(
      `::warning::no job failed, but GitHub assigned no runner to: ${names}. The tracking issue is left as it is`
    );
    return;
  }
  const failing = failingJobLines(options, failed);
  const [existing] = open;
  if (existing === undefined) {
    const title = `ci: ${WATCHES[options.watch].title} failing on ${branchName(options.ref)}`;
    await act(`open an issue "${title}" for ${failing.join(' ') || 'an unnamed failure'}`, () =>
      options.api.createIssue({
        title,
        body: issueBody(options, failing, brokenTestLines(options, failed)),
        labels: ISSUE_LABELS,
      })
    );
    return;
  }
  // A re-run of the same workflow run must not repeat its own report. The run
  // that opened the issue names its URL in the issue body, not in a comment.
  const comments = await options.api.listIssueComments(existing.number);
  const bodies = comments.map((comment) => comment.body);
  if ([existing.body, ...bodies].some((text) => namesRun(text, options.runUrl))) {
    return log(`issue #${existing.number} already names ${options.runUrl}`);
  }
  // Only the workflow's own reports are compared against: anyone can write a comment.
  const previousReport = [
    existing.body,
    ...comments.filter((comment) => comment.author === BOT_LOGIN).map((comment) => comment.body),
  ].findLast((text) => /^Run: /m.test(text));
  await act(`comment on open issue #${existing.number}`, () =>
    options.api.commentOnIssue(
      existing.number,
      [
        `Still failing at \`${options.sha}\`.`,
        '',
        'Failing jobs:',
        ...(failing.length > 0 ? failing : ['- none reported; read the run for the failing step']),
        ...brokenTestLines(options, failed, previousReport),
        '',
        `Run: ${options.runUrl}`,
      ].join('\n')
    )
  );
}
