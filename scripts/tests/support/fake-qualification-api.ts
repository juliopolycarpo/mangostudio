import { readFileSync } from 'node:fs';

import type { CanaryValidationApi, CanaryValidationSource } from '../../lib/canary-validation';
import { ALL_BINARY_TARGETS } from '../../lib/release-targets';
import { runtimeBuildJobName } from '../../lib/runtime-base-reuse';

/** The frozen CI run that {@link FakeQualificationApi} serves. */
export const qualifiedSource: CanaryValidationSource = {
  repository: 'owner/repo',
  runId: 100,
  runAttempt: 2,
  sourceSha: 'a'.repeat(40),
  pushBeforeSha: 'b'.repeat(40),
};
export const ciNames = [
  'CI Gate',
  'Distribution / Build immutable distribution',
  ...['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'windows-x64', 'windows-arm64'].map(
    (platform) => `Smoke — Binary / Binary ${platform}`
  ),
  'Smoke — Container / Container transport',
];
/** The runtime build job of every release platform, named as the Actions API names it. */
const runtimeNames = ALL_BINARY_TARGETS.map((target) => runtimeBuildJobName(target.arch));
/** Every job of the source run the qualification reads. */
export const runNames = [...ciNames, ...runtimeNames];

/** Workflow ID and the jobs that prove a lane ran, for candidate commits other than the qualifiedSource. */
const evidenceLanes = {
  'cargo-shim.yml': { id: 43, jobs: ['Cargo Shim Gate'] },
  // A green Protocol Gate alone can mean the compiled matrix was skipped for a prose-only push.
  'protocol-ci.yml': {
    id: 44,
    jobs: ['Protocol Gate', 'TypeScript', 'cargo-deny', 'Schema equality and round trip'],
  },
  'codeql.yml': { id: 45, jobs: ['Analyze (rust)', 'Analyze (rust, windows)'] },
} as const;
/** A commit before the source whose Cargo Shim and Protocol CI runs on main were green. */
export const earlierGreen = 'e'.repeat(40);

export function workflowRun(
  id: number,
  workflow: string,
  workflowId: number,
  overrides: Record<string, unknown> = {}
) {
  return {
    id,
    workflow_id: workflowId,
    path: `.github/workflows/${workflow}`,
    repository: { full_name: qualifiedSource.repository },
    head_repository: { full_name: qualifiedSource.repository },
    head_sha: qualifiedSource.sourceSha,
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
    run_number: 20,
    ...overrides,
  };
}
export function successfulJobs(runId: number, names: readonly string[]) {
  return names.map((name, index) => ({
    id: runId * 100 + index,
    run_id: runId,
    name,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-11-28T09:00:00Z',
    completed_at: '2026-11-28T09:10:00Z',
    // What a runtime job always has; the reuse rule reads its step conclusions.
    steps: [{ name: 'Build runtime', number: 1, status: 'completed', conclusion: 'success' }],
  }));
}

/** GitHub's answers for one source that qualifies: every workflow ran and succeeded on its SHA. */
export class FakeQualificationApi implements CanaryValidationApi {
  readonly requests: string[] = [];
  readonly values = new Map<string, unknown>();
  constructor() {
    this.values.set('actions/workflows/ci.yml', { id: 42 });
    this.values.set(`git/commits/${qualifiedSource.sourceSha}`, {
      sha: qualifiedSource.sourceSha,
      tree: { sha: 'c'.repeat(40) },
    });
    this.values.set(`git/commits/${qualifiedSource.pushBeforeSha}`, {
      sha: qualifiedSource.pushBeforeSha,
      tree: { sha: 'd'.repeat(40) },
    });
    this.values.set('actions/runs/100/attempts/2', workflowRun(100, 'ci.yml', 42));
    this.values.set('actions/runs/100/jobs?filter=all&per_page=30', successfulJobs(100, runNames));
    // No runtime reused a base: the source run holds no reuse record.
    this.values.set('actions/runs/100/artifacts?per_page=100', []);
    this.values.set(`compare/${'b'.repeat(40)}...${qualifiedSource.sourceSha}`, {
      status: 'ahead',
      base_commit: { sha: 'b'.repeat(40) },
      merge_base_commit: { sha: 'b'.repeat(40) },
      files: [{ filename: 'README.md', status: 'modified' }],
    });
    for (const path of [
      'scripts/lib/rust-lanes.ts',
      'scripts/lib/protocol.ts',
      ...[
        'ci.yml',
        'distribution-build.yml',
        'runtime-build.yml',
        'smoke-binary.yml',
        'smoke-container.yml',
        'cargo-shim.yml',
        'protocol-ci.yml',
        'codeql.yml',
      ].map((name) => `.github/workflows/${name}`),
    ]) {
      this.values.set(`contents/${path}?ref=${qualifiedSource.sourceSha}`, {
        encoding: 'base64',
        content: readFileSync(path).toString('base64'),
      });
    }
    for (const [workflow, id, names] of [
      ['cargo-shim.yml', 43, ['Cargo Shim Gate']],
      // A push that ran the compiled matrix: Gate plus the matrix-free jobs.
      ['protocol-ci.yml', 44, evidenceLanes['protocol-ci.yml'].jobs],
      [
        'codeql.yml',
        45,
        ['Analyze (javascript-typescript)', 'Analyze (rust)', 'Analyze (rust, windows)'],
      ],
    ] as const) {
      this.values.set(`actions/workflows/${workflow}`, { id });
      this.values.set(
        `actions/workflows/${id}/runs?branch=main&event=push&head_sha=${qualifiedSource.sourceSha}&per_page=100`,
        [workflowRun(id, workflow, id)]
      );
      this.values.set(`actions/runs/${id}/jobs?filter=all&per_page=30`, successfulJobs(id, names));
    }
  }
  readonly failures = new Map<string, string>();
  get(path: string): unknown {
    this.requests.push(path);
    const key = path.replace('repos/owner/repo/', '');
    const failure = this.failures.get(key);
    if (failure) throw new Error(failure);
    if (!this.values.has(key)) throw new Error(`Unexpected GitHub API request: ${path}`);
    return this.values.get(key);
  }
  /** The CodeQL run succeeded with the Rust legs skipped by the relevance rule. */
  skipRustLegs() {
    // The runner keeps the unexpanded matrix expression as the name of a job skipped by `if`.
    const unexpanded = `Analyze (${'$'}{{ matrix.label }})`;
    const skipped = [unexpanded, unexpanded].map((name, index) => ({
      id: 4590 + index,
      run_id: 45,
      name,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'skipped',
    }));
    this.values.set('actions/runs/45/jobs?filter=all&per_page=30', [
      ...successfulJobs(45, ['Analyze (javascript-typescript)']),
      ...skipped,
    ]);
  }
  /** Main's recorded analyses: one entry per category for each listed commit. */
  recordRustAnalyses(entries: readonly { commit: string; categories?: readonly string[] }[]) {
    this.values.set(
      'code-scanning/analyses?ref=refs/heads/main&tool_name=CodeQL&per_page=100&page=1',
      entries.flatMap(
        ({ commit, categories = ['/language:rust', '/language:rust/windows'] }, index) =>
          categories.map((category) => ({
            ref: 'refs/heads/main',
            commit_sha: commit,
            analysis_key: '.github/workflows/codeql.yml:analyze-rust',
            category,
            error: '',
            created_at: new Date(Date.UTC(2026, 10, 27, 12 - index)).toISOString(),
            tool: { name: 'CodeQL' },
          }))
      )
    );
  }
  /**
   * The Actions side of a candidate: the codeql.yml run for `commit` with its Rust jobs and
   * the pinned workflow bytes. Defaults describe a green push run on main.
   */
  recordCandidateRun(
    commit: string,
    options: {
      branch?: string;
      event?: string;
      rustConclusion?: string;
      windowsConclusion?: string;
      workflowBytes?: string;
    } = {}
  ) {
    this.recordWorkflowRun('codeql.yml', commit, {
      ...options,
      conclusions: [options.rustConclusion, options.windowsConclusion],
    });
  }
  /**
   * Actions evidence for `commit` in any lane workflow: its run listing keyed by head SHA, the
   * jobs of that run and the workflow bytes at the commit. Defaults describe a green push run on
   * main with every evidence job successful; `conclusions` overrides jobs by position.
   */
  recordWorkflowRun(
    workflow: keyof typeof evidenceLanes,
    commit: string,
    options: {
      branch?: string;
      event?: string;
      workflowBytes?: string;
      conclusions?: readonly (string | undefined)[];
    } = {}
  ) {
    const { id, jobs: names } = evidenceLanes[workflow];
    // The workflow ID is part of the run ID so one commit can carry runs in several lanes.
    const runId = 7000 + (id - 45) * 1000 + parseInt(commit.slice(0, 2), 16);
    this.values.set(`contents/.github/workflows/${workflow}?ref=${commit}`, {
      encoding: 'base64',
      content: Buffer.from(
        options.workflowBytes ?? readFileSync(`.github/workflows/${workflow}`, 'utf8')
      ).toString('base64'),
    });
    this.values.set(`actions/workflows/${id}/runs?branch=main&head_sha=${commit}&per_page=100`, [
      workflowRun(runId, workflow, id, {
        head_sha: commit,
        head_branch: options.branch ?? 'main',
        event: options.event ?? 'push',
      }),
    ]);
    this.values.set(
      `actions/runs/${runId}/jobs?filter=all&per_page=30`,
      successfulJobs(runId, names).map((job, index) => ({
        ...job,
        conclusion: options.conclusions?.[index] ?? 'success',
      }))
    );
  }
  /**
   * The newest-first runs the lane workflow lists for main, one bounded page per event (`push`
   * unless a row says `workflow_dispatch`). Both pages always exist, as the real API answers an
   * empty page. Rows only nominate: `conclusion` is what the row claims, and `runNumber`
   * defaults to a descending sequence from 500.
   */
  recordLaneNominations(
    workflow: keyof typeof evidenceLanes,
    rows: readonly {
      commit: string;
      conclusion?: string;
      event?: 'push' | 'workflow_dispatch';
      runNumber?: number;
    }[]
  ) {
    const { id } = evidenceLanes[workflow];
    for (const event of ['push', 'workflow_dispatch'] as const) {
      const page = rows.filter((row) => (row.event ?? 'push') === event);
      this.values.set(
        `actions/workflows/${id}/runs?branch=main&event=${event}&status=success&per_page=20`,
        {
          total_count: page.length,
          workflow_runs: page.map((row, index) =>
            workflowRun(9000 + index, workflow, id, {
              event,
              head_sha: row.commit,
              conclusion: row.conclusion ?? 'success',
              run_number: row.runNumber ?? 500 - index,
            })
          ),
        }
      );
    }
  }
  /**
   * A full push page of green runs older than anything else listed, on commits no test covers.
   * The page is as full as the API's per_page, so a lister that read only it would see no
   * covering run if the real one sat in another event's page.
   */
  recordFullPushPageOfOlderRuns(workflow: keyof typeof evidenceLanes, coveringRun: string) {
    const unrelated = Array.from({ length: 20 }, (_, index) => ({
      commit: (index + 10).toString(16).padStart(2, '0').repeat(20),
      runNumber: 100 - index,
    }));
    this.recordLaneNominations(workflow, [
      ...unrelated,
      { commit: coveringRun, event: 'workflow_dispatch', runNumber: 600 },
    ]);
  }
  /**
   * Both lanes covered by a green push run on `commit`, with a docs-only range to the qualifiedSource.
   * This is what a path-filtered skip needs from main's history.
   */
  coverLanesFrom(commit: string) {
    for (const workflow of ['cargo-shim.yml', 'protocol-ci.yml'] as const) {
      this.recordLaneNominations(workflow, [{ commit }]);
      this.recordWorkflowRun(workflow, commit);
    }
    this.recordRange(commit, qualifiedSource.sourceSha, ['docs/guide.md']);
  }
  /** `ancestor...descendant` as a clean, linear range changing `files`. */
  recordRange(ancestor: string, descendant: string, files: readonly string[]) {
    this.values.set(`compare/${ancestor}...${descendant}`, {
      status: files.length === 0 ? 'identical' : 'ahead',
      base_commit: { sha: ancestor },
      merge_base_commit: { sha: ancestor },
      files: files.map((filename) => ({ filename, status: 'modified' })),
    });
  }
  list(path: string, _key: string): readonly unknown[] {
    const value = this.get(path);
    if (!Array.isArray(value)) throw new Error(`Expected fake paginated array: ${path}`);
    return value;
  }
  updateRun(id: number, patch: Record<string, unknown>) {
    const key =
      id === 100
        ? 'actions/runs/100/attempts/2'
        : `actions/workflows/${id}/runs?branch=main&event=push&head_sha=${qualifiedSource.sourceSha}&per_page=100`;
    const previous = this.values.get(key);
    if (Array.isArray(previous)) this.values.set(key, [{ ...previous[0], ...patch }]);
    else this.values.set(key, { ...(previous as object), ...patch });
  }
  absent(id: number) {
    this.values.set(
      `actions/workflows/${id}/runs?branch=main&event=push&head_sha=${qualifiedSource.sourceSha}&per_page=100`,
      []
    );
  }
}
