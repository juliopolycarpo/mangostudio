// Canary's proof that a SHA a lane skipped is still covered by an earlier (or
// later) main commit that ran it. One decision procedure serves the CodeQL Rust
// legs, Cargo Shim and Protocol CI; they differ in who nominates candidates and
// in the relevance predicate (CoverageRule). Canary recomputes the rule from
// GitHub's own records instead of trusting the run that skipped the lane.
import {
  type CandidateEvidence,
  CODEQL_RUST_RULE,
  type CoverageRule,
  type PathsBetween,
  readRustAnalyzedCommits,
  resolveRustCoverage,
  type RustCoverage,
} from './codeql-rust-coverage';
import { isCommitSha } from './script-guards';

/** Read boundary shared with qualifyCanarySource; throws on a failed request. */
export interface CanaryCoverageApi {
  get(path: string): unknown;
}

// GitHub's compare endpoint stops listing files at 300.
const COMPARE_FILE_LIMIT = 300;
/** How often a range is halved before it counts as unproven; bounds the requests per candidate. */
const COMPARE_MAX_SPLITS = 5;
/** Successful runs read per lane; resolveRustCoverage tries only the newest few distinct commits. */
const NOMINATION_PAGE_SIZE = 20;
/** Events whose main runs run the whole lane, each listed on its own; the evidence lanes name the same two. */
const NOMINATING_EVENTS = ['push', 'workflow_dispatch'];

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Paths changed from `ancestor` to `descendant`, or undefined unless the
 * comparison is a complete, linear ancestor-to-descendant range.
 *
 * A range with more files than GitHub lists is read in two halves. Together they
 * name every path of the whole range, and also one that changed and changed
 * back, so a split can only make a lane look more relevant, never less.
 */
function pathsAlongHistory(
  api: CanaryCoverageApi,
  repository: string,
  ancestor: string,
  descendant: string,
  splitsLeft = COMPARE_MAX_SPLITS
): readonly string[] | undefined {
  const comparison = record(api.get(`repos/${repository}/compare/${ancestor}...${descendant}`));
  if (!comparison) return undefined;
  // compare lists changes from the merge base, so only a merge base equal to
  // the ancestor makes the file list the exact ancestor-to-descendant diff.
  if (
    !['ahead', 'identical'].includes(String(comparison.status)) ||
    record(comparison.base_commit)?.sha !== ancestor ||
    record(comparison.merge_base_commit)?.sha !== ancestor ||
    (comparison.truncated !== undefined && comparison.truncated !== false) ||
    !Array.isArray(comparison.files)
  )
    return undefined;
  if (comparison.files.length >= COMPARE_FILE_LIMIT) {
    const middle = splitsLeft > 0 ? middleCommit(comparison.commits, descendant) : undefined;
    if (!middle) return undefined;
    const older = pathsAlongHistory(api, repository, ancestor, middle, splitsLeft - 1);
    const newer = older && pathsAlongHistory(api, repository, middle, descendant, splitsLeft - 1);
    return newer && [...new Set([...older, ...newer])];
  }
  const paths: string[] = [];
  for (const entry of comparison.files) {
    const file = record(entry);
    if (
      !file ||
      typeof file.filename !== 'string' ||
      (file.status === 'renamed' && typeof file.previous_filename !== 'string')
    )
      return undefined;
    paths.push(file.filename);
    if (typeof file.previous_filename === 'string') paths.push(file.previous_filename);
  }
  return paths;
}

/** The commit halfway along a comparison, or undefined when there is none before `descendant`. */
function middleCommit(commits: unknown, descendant: string): string | undefined {
  if (!Array.isArray(commits) || commits.length < 2) return undefined;
  const sha = record(commits[Math.floor((commits.length - 1) / 2)])?.sha;
  return isCommitSha(sha) && sha !== descendant ? sha : undefined;
}

/**
 * Path-difference provider over the compare API. The covering commit may sit
 * before or after the source; the relevance of a change does not depend on the
 * direction, so both linear orders are tried.
 * @example
 * resolveRustCoverage(sha, commits, comparePathsBetween(api, 'owner/repo'));
 */
function comparePathsBetween(api: CanaryCoverageApi, repository: string): PathsBetween {
  return (base, head) =>
    pathsAlongHistory(api, repository, base, head) ??
    pathsAlongHistory(api, repository, head, base);
}

/**
 * Whether main's Rust analyses cover `sourceSha`. Code scanning rows only
 * nominate candidates: uploaders choose a row's ref, commit and category, so
 * each candidate must also pass `evidence`, the Actions job proof.
 * @example
 * const coverage = rustCoverageFromGitHub(api, 'owner/repo', sourceSha, evidence);
 */
export function rustCoverageFromGitHub(
  api: CanaryCoverageApi,
  repository: string,
  sourceSha: string,
  evidence: CandidateEvidence
): RustCoverage {
  const candidates = readRustAnalyzedCommits(repository, (path) => api.get(path));
  return resolveRustCoverage(
    sourceSha,
    candidates,
    comparePathsBetween(api, repository),
    evidence,
    CODEQL_RUST_RULE
  );
}

/**
 * Commits whose push or manual-dispatch run of a workflow on main the listings
 * report as successful, newest run first. The listings only nominate: a row says
 * nothing about the run's jobs or workflow bytes, so every candidate still needs
 * the Actions evidence. Each event gets its own bounded page, because one
 * `branch=main` page without an event filter also holds pull request runs from a
 * fork's `main` branch, and enough of them would push the real runs off the page.
 * A failed or malformed read of either page throws.
 * @example
 * successfulMainCommits(api, 'owner/repo', 43); // ['<newest sha>', '<older sha>']
 */
function successfulMainCommits(
  api: CanaryCoverageApi,
  repository: string,
  workflowId: number
): string[] {
  const nominated: { sha: string; number: number }[] = [];
  for (const event of NOMINATING_EVENTS) {
    const path = `repos/${repository}/actions/workflows/${workflowId}/runs?branch=main&event=${event}&status=success&per_page=${NOMINATION_PAGE_SIZE}`;
    const body = api.get(path);
    const rows = record(body)?.workflow_runs;
    if (!Array.isArray(rows)) {
      throw new Error(
        `${path}: expected a workflow_runs array; received ${JSON.stringify(body)?.slice(0, 200)}`
      );
    }
    for (const entry of rows) {
      const row = record(entry);
      if (!row) continue;
      // A row that is malformed or not a successful main run of the requested
      // event is dropped: dropping only removes a nomination, so it never widens
      // coverage.
      if (
        row.event !== event ||
        row.head_branch !== 'main' ||
        row.conclusion !== 'success' ||
        !isCommitSha(row.head_sha) ||
        !Number.isSafeInteger(row.run_number)
      )
        continue;
      nominated.push({ sha: row.head_sha, number: row.run_number as number });
    }
  }
  nominated.sort((left, right) => right.number - left.number);
  return [...new Set(nominated.map(({ sha }) => sha))];
}

/**
 * Whether a skipped path-filtered workflow is still covered for `sourceSha`:
 * some commit with a successful main push run of it, and the Actions `evidence`
 * for that commit, differs from the source in no path `rule.relevant` matches.
 * Used when the source has no run of its own because the push filter skipped it.
 * @example
 * const coverage = workflowCoverageFromGitHub(api, { repository, sourceSha, workflowId, rule, evidence });
 */
export function workflowCoverageFromGitHub(
  api: CanaryCoverageApi,
  input: {
    readonly repository: string;
    readonly sourceSha: string;
    readonly workflowId: number;
    readonly rule: CoverageRule;
    readonly evidence: CandidateEvidence;
  }
): RustCoverage {
  const candidates = successfulMainCommits(api, input.repository, input.workflowId);
  return resolveRustCoverage(
    input.sourceSha,
    candidates,
    comparePathsBetween(api, input.repository),
    input.evidence,
    input.rule
  );
}
