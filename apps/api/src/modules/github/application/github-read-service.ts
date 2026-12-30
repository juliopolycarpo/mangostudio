/**
 * The six GitHub reads the rail panel makes, behind one cache.
 *
 * Five of them are repository-scoped and share the whole preamble: the
 * availability ladder, the repository they answer about, the cache entry, and
 * the `cachedAt` stamp the panel renders staleness from. `readRepoScoped` is
 * that preamble, so each endpoint below is only the part that differs — which
 * `gh` command, and how its output becomes the contract's shape.
 *
 * The inbox is the exception and is written out separately, because it is not
 * about a repository at all: `gh search prs --review-requested=@me` spans every
 * repository the account can see. It needs no workdir and no remote, only a
 * machine to run on and a directory that exists there.
 */

import type {
  GithubInboxResponse,
  GithubIssueFilter,
  GithubIssuesResponse,
  GithubPrChecksResponse,
  GithubPrDetailResponse,
  GithubPrFilter,
  GithubPrsResponse,
  GithubPrThreadsResponse,
  GithubRepo,
  GithubUnavailableState,
} from '@mangostudio/shared/github';

import { createDiagnosticLogger } from '../../../lib/logger';
import { summarizeCheckBuckets } from '../domain/check-rollup';
import {
  GhCheckRunListSchema,
  GhIssueListSchema,
  GhPrDetailOutputSchema,
  GhPrSummaryListSchema,
  GhReviewThreadsOutputSchema,
  GhSearchPrListSchema,
  GithubOutputError,
  readGhOutput,
} from '../domain/gh-output';
import {
  toCheckRuns,
  toInboxItems,
  toIssueSummaries,
  toPrDetail,
  toPrSummaries,
  toReviewThreads,
} from '../domain/github-normalizers';
import {
  ghCli,
  type GhRuntimeSelection,
  type GithubCli,
  resolveGhHomeCwd,
} from '../infrastructure/gh-cli';
import { type GithubCache, githubCache } from './github-cache';
import { createGithubRepoResolver, splitNameWithOwner } from './github-repo-resolver';
import { type ReadPullRequestHead, readPullRequestHead } from './pull-request-head';

const logger = createDiagnosticLogger('github-read');

/** The entry every repository-scoped read of one checkout shares. */
const REPO_VARIANT = 'repo';

/** The subject a cross-repo answer is filed under, where a workdir would go. */
const INBOX_SUBJECT = 'inbox';

const EMPTY_CHECK_SUMMARY = { passed: 0, failed: 0, pending: 0, total: 0 } as const;

/**
 * Everything a repository-scoped read needs to reach the right machine.
 *
 * No abort signal, here or on the inbox request: the cache hands one in-flight
 * load to every concurrent reader, so a load tied to the first client's request
 * would fail for all of them when that client disconnects. An abandoned load
 * runs to completion under the runtime's own timeout and fills the cache.
 */
export interface GithubRepoRequest {
  readonly workdir: string;
  readonly selection: GhRuntimeSelection;
  /** Bypasses the read-through cache for this call; see `GithubCacheReadOptions`. */
  readonly refresh?: boolean;
}

export interface GithubPrsRequest extends GithubRepoRequest {
  readonly filter: GithubPrFilter;
  readonly limit: number;
}

export interface GithubIssuesRequest extends GithubRepoRequest {
  readonly filter: GithubIssueFilter;
  readonly limit: number;
}

export interface GithubPrRefRequest extends GithubRepoRequest {
  readonly number: number;
}

export interface GithubInboxRequest {
  readonly selection: GhRuntimeSelection;
  readonly limit: number;
  /** Bypasses the read-through cache for this call; see `GithubCacheReadOptions`. */
  readonly refresh?: boolean;
}

export interface GithubReadService {
  readonly listPullRequests: (request: GithubPrsRequest) => Promise<GithubPrsResponse>;
  readonly listIssues: (request: GithubIssuesRequest) => Promise<GithubIssuesResponse>;
  readonly getPullRequest: (request: GithubPrRefRequest) => Promise<GithubPrDetailResponse>;
  readonly getPullRequestChecks: (request: GithubPrRefRequest) => Promise<GithubPrChecksResponse>;
  readonly getReviewThreads: (request: GithubPrRefRequest) => Promise<GithubPrThreadsResponse>;
  readonly getInbox: (request: GithubInboxRequest) => Promise<GithubInboxResponse>;
}

export interface GithubReadServiceOptions {
  readonly client?: GithubCli;
  readonly cache?: GithubCache;
  readonly now?: () => number;
  /** Where an environment-wide `gh` call runs; the inbox has no repository. */
  readonly homeCwd?: (selection: GhRuntimeSelection) => Promise<string>;
  /** Injected so a test can name the checked-out branch without a checkout. */
  readonly readHead?: ReadPullRequestHead;
}

/** An `ok` response gains `canMutate`; every unavailable state passes through unchanged. */
type WithMutateFlag<R> = R extends { state: 'ok' } ? R & { canMutate: boolean } : R;

/**
 * Builds the six reads over one gh facade and one cache.
 *
 * @example
 * const reads = createGithubReadService({ client: fakeCli });
 * await reads.listPullRequests({ workdir, selection, filter: 'open', limit: 20 });
 */
export function createGithubReadService(options: GithubReadServiceOptions = {}): GithubReadService {
  const client = options.client ?? ghCli;
  const cache = options.cache ?? githubCache;
  const now = options.now ?? Date.now;
  const homeCwd = options.homeCwd ?? resolveGhHomeCwd;
  const readHead = options.readHead ?? readPullRequestHead;

  /**
   * Ladder, cache and `cachedAt` for every repository-scoped read, so each one
   * below only says which command it runs. The repository has its own entry,
   * so a second kind of read on the same checkout does not spawn `gh repo view`
   * again; a refresh bypasses it along with the read itself.
   */
  function readRepoScoped<T extends object>(
    request: GithubRepoRequest,
    variant: string,
    load: (repo: GithubRepo) => Promise<T>
  ): Promise<GithubUnavailableState | ({ state: 'ok'; cachedAt: number; repo: GithubRepo } & T)> {
    const scope = { ...request.selection, subject: request.workdir };
    const resolveRepo = createGithubRepoResolver(client, (loadRepo) =>
      cache.read(scope, REPO_VARIANT, loadRepo, { bypass: request.refresh })
    );
    return cache.read(
      scope,
      variant,
      async () => {
        const resolution = await resolveRepo(request.workdir, request.selection);
        if (resolution.state !== 'ok') return resolution;
        const payload = await load(resolution.repo);
        return { state: 'ok' as const, cachedAt: now(), repo: resolution.repo, ...payload };
      },
      { bypass: request.refresh }
    );
  }

  /**
   * Adds `canMutate` to an `ok` response, read from the machine's current
   * consent on every call rather than stored in the cached payload — consent
   * can change inside the cache window, and this answer costs a manifest lookup.
   * Builds a new object: the cached one is shared between requests.
   */
  async function withMutateFlag<R extends { state: string }>(
    request: GithubRepoRequest,
    response: R
  ): Promise<WithMutateFlag<R>> {
    // The casts are the conditional type's price: `R` is a union of the four
    // unavailable states and one `ok` member, and TypeScript cannot narrow a
    // distributive conditional from a runtime `state` check.
    if (response.state !== 'ok') return response as WithMutateFlag<R>;
    return {
      ...response,
      canMutate: await client.canMutate(request.selection),
    } as WithMutateFlag<R>;
  }

  /**
   * The checked-out branch when no pull request can be opened from it. Not cached: a branch
   * switch must not wait out the cache. A failed read leaves the list as it is, because the
   * write service asks again before it pushes.
   */
  async function readCheckedOutBaseBranch(
    { workdir, selection }: GithubRepoRequest,
    repo: GithubRepo
  ): Promise<string | undefined> {
    try {
      const head = await readHead({ workdir, selection });
      return head?.baseConflict(repo) === 'head-is-base' ? head.branch : undefined;
    } catch (error) {
      logger.warn('pull_request_head_unreadable', {
        environmentId: selection.environmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  const target = (request: GithubRepoRequest) => ({
    cwd: request.workdir,
    selection: request.selection,
  });

  /**
   * The one read that is not about a repository.
   *
   * `gh search prs` and `gh auth status` both work outside a git repository, so
   * this needs no workdir and no remote — only a directory that exists on the
   * target machine, which is why the runtime's own home directory is the cwd.
   * The two remote-shaped states in the response union are simply never emitted
   * here; the union stays uniform so the panel keeps one empty-state renderer.
   */
  function readInbox(request: GithubInboxRequest): Promise<GithubInboxResponse> {
    const scope = { ...request.selection, subject: INBOX_SUBJECT };
    return cache.read(
      scope,
      `inbox:${request.limit}`,
      async () => {
        if (!(await client.isAvailable(request.selection))) return { state: 'gh-not-installed' };
        if (!(await client.isAuthenticated(request.selection)))
          return { state: 'not-authenticated' };

        const result = await client.run(
          'search.prs',
          { limit: request.limit },
          {
            cwd: await homeCwd(request.selection),
            selection: request.selection,
          }
        );
        return {
          state: 'ok' as const,
          cachedAt: now(),
          items: readGhOutput('search.prs', result.stdout, GhSearchPrListSchema, toInboxItems),
        };
      },
      { bypass: request.refresh }
    );
  }

  return {
    listPullRequests: async (request) => {
      const listed = await withMutateFlag(
        request,
        await readRepoScoped(request, `prs:${request.filter}:${request.limit}`, async () => {
          const result = await client.run(
            'pr.list',
            { filter: request.filter, limit: request.limit },
            target(request)
          );
          return {
            prs: readGhOutput('pr.list', result.stdout, GhPrSummaryListSchema, toPrSummaries),
          };
        })
      );
      if (listed.state !== 'ok') return listed;
      const checkedOutBaseBranch = await readCheckedOutBaseBranch(request, listed.repo);
      return checkedOutBaseBranch ? { ...listed, checkedOutBaseBranch } : listed;
    },

    listIssues: (request) =>
      readRepoScoped(request, `issues:${request.filter}:${request.limit}`, async () => {
        const result = await client.run(
          'issue.list',
          { filter: request.filter, limit: request.limit },
          target(request)
        );
        return {
          issues: readGhOutput('issue.list', result.stdout, GhIssueListSchema, toIssueSummaries),
        };
      }),

    getPullRequest: async (request) =>
      await withMutateFlag(
        request,
        await readRepoScoped(request, `pr:${request.number}`, async () => {
          const result = await client.run('pr.view', { number: request.number }, target(request));
          return {
            pr: readGhOutput('pr.view', result.stdout, GhPrDetailOutputSchema, toPrDetail),
          };
        })
      ),

    getPullRequestChecks: (request) =>
      readRepoScoped(request, `checks:${request.number}`, async () => {
        const result = await client.run('pr.checks', { number: request.number }, target(request));
        // `gh pr checks` exits 1 with an empty stdout for more than one reason —
        // a pull request with no checks at all, one that does not exist, and an
        // ordinary API failure (rate limit, auth, network) all land here the
        // same way, per `gh help exit-codes`: exit 1 means "failed for any
        // reason", not specifically "no checks". Blank stdout alone cannot tell
        // them apart, so this matches gh's own no-checks message on stderr
        // (confirmed against gh 2.98.0) rather than defaulting an unrecognised
        // failure to "no checks" — a rate-limited read should surface as a
        // failure, not report an empty, all-green panel.
        if (result.stdout.trim().length === 0) {
          if (isNoChecksReported(result.stderr)) {
            return { summary: { ...EMPTY_CHECK_SUMMARY }, checks: [] };
          }
          throw new GithubOutputError('pr.checks');
        }
        const checks = readGhOutput('pr.checks', result.stdout, GhCheckRunListSchema, toCheckRuns);
        return { summary: summarizeCheckBuckets(checks), checks };
      }),

    getReviewThreads: (request) =>
      readRepoScoped(request, `threads:${request.number}`, async (repo) => {
        const { owner, name } = splitNameWithOwner(repo.nameWithOwner);
        const result = await client.run(
          'pr.review-threads',
          { owner, name, number: request.number },
          target(request)
        );
        return readGhOutput(
          'pr.review-threads',
          result.stdout,
          GhReviewThreadsOutputSchema,
          toReviewThreads
        );
      }),

    getInbox: readInbox,
  };
}

/**
 * Whether gh's own stderr is the exact sentence it prints for a pull request
 * that genuinely has zero check runs.
 *
 * An allowlist rather than a blocklist on purpose: matching only the message
 * nobody-resolves-this-PR-number case (as this used to) leaves every other
 * blank-stdout exit-1 failure — rate limit, expired auth, a network blip —
 * silently reported as "no checks" instead of surfacing as an error. Failing
 * *closed* on an unrecognised message is the safer direction here, since the
 * cost of a wrongly-reported failure is a retry, while the cost of a wrongly
 * "clean" panel is a merge nobody double-checked.
 */
function isNoChecksReported(stderr: string): boolean {
  return /no checks reported on the/i.test(stderr);
}

/** The process-wide read service the routes use; tests inject their own. */
export const githubReadService = createGithubReadService();
