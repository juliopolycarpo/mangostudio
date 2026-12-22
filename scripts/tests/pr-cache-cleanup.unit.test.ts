import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ActionsCacheEntry } from '../ci/actions-api/client';
import { parsePullRequestCacheArguments } from '../ci/pr-cache-cleanup';
import {
  cleanupPullRequestCaches,
  formatPullRequestCacheReport,
  sweepClosedPullRequestCaches,
} from '../ci/pr-cache/cleanup';
import { GithubPullRequestCacheApi, type PullRequestCacheApi } from '../ci/pr-cache/github';
import {
  parsePullRequestNumber,
  pullRequestMergeRef,
  pullRequestNumberOfRef,
  pullRequestNumbers,
  type PullRequestState,
  selectClosedPullRequestCaches,
  selectPullRequestCaches,
} from '../ci/pr-cache/selection';
import {
  GitHubRetry,
  IncompleteListing,
  STANDARD_RETRY_POLICY,
  UnstableListing,
} from '../lib/github-retry';
import { readText } from './support/read-text';
import { RecordedRetryEnvironment, ScriptedGitHubHttp } from './support/scripted-github-http';
import {
  extractJobBlock,
  extractJobBlocks,
  extractStepBlock,
  extractStepBlocks,
  runScriptLines,
} from './support/workflow-blocks';

const REPOSITORY = 'owner/repo';
const WORKFLOW = '.github/workflows/pr-cache-cleanup.yml';
// Split so this file's own text cannot satisfy the interpolation scan below.
const EXPRESSION_OPEN = '$' + '{{';

function cache(id: number, ref: string, size = 1000): ActionsCacheEntry {
  return {
    id,
    key: `Linux-X64-turbo-pr-7-test-${id}`,
    ref,
    version: 'v',
    created_at: '2026-11-01T00:00:00Z',
    size_in_bytes: size,
  };
}

const MIXED_LISTING = [
  cache(1, 'refs/pull/7/merge', 100),
  cache(2, 'refs/pull/7/merge', 200),
  cache(3, 'refs/pull/70/merge', 300),
  cache(4, 'refs/pull/7/head', 400),
  cache(5, 'refs/heads/main', 500),
  cache(6, 'refs/pull/7/merge/extra', 600),
  cache(7, 'refs/pull/8/merge', 700),
  cache(8, 'refs/pull/9/merge', 800),
];

class FakePullRequestCacheApi implements PullRequestCacheApi {
  entries: ActionsCacheEntry[] = [...MIXED_LISTING];
  states = new Map<number, PullRequestState>([[7, 'closed']]);
  // Repository-wide listings that fail as unstable before one succeeds.
  unstableListings = 0;
  // Failures thrown by the next repository-wide listings, in order, before `unstableListings` applies.
  queuedListingFailures: Error[] = [];
  allListings = 0;
  deletedIds: number[] = [];
  goneIds = new Set<number>();
  failDeleteOf: number | undefined;
  // A listing that ignores the `ref` filter: selection must still be exact.
  ignoreRefFilter = false;
  refsListed: string[] = [];

  listCachesOnRef(ref: string): Promise<ActionsCacheEntry[]> {
    this.refsListed.push(ref);
    return Promise.resolve(
      this.ignoreRefFilter ? this.entries : this.entries.filter((entry) => entry.ref === ref)
    );
  }

  listAllCaches(): Promise<ActionsCacheEntry[]> {
    this.allListings++;
    const queued = this.queuedListingFailures.shift();
    if (queued) return Promise.reject(queued);
    if (this.allListings <= this.unstableListings)
      return Promise.reject(new UnstableListing('Changing actions_caches total 8 -> 9'));
    return Promise.resolve(this.entries);
  }

  pullRequestState(pullRequest: number): Promise<PullRequestState | undefined> {
    return Promise.resolve(this.states.get(pullRequest));
  }

  deleteCache(id: number): Promise<boolean> {
    if (id === this.failDeleteOf) return Promise.reject(new Error('DELETE returned 403'));
    if (this.goneIds.has(id)) return Promise.resolve(false);
    this.deletedIds.push(id);
    return Promise.resolve(true);
  }
}

describe('pull request number', () => {
  test('accepts a positive decimal integer', () => {
    expect(parsePullRequestNumber('1')).toBe(1);
    expect(parsePullRequestNumber('2222')).toBe(2222);
  });

  test.each([
    '',
    '0',
    '-1',
    '+5',
    '01',
    '1.5',
    '1e3',
    '12abc',
    ' 7',
    '7 ',
    '5/../x',
    '99999999999999999999',
  ])('refuses %j and names it with the expected shape', (value) => {
    expect(() => parsePullRequestNumber(value)).toThrow(
      `Invalid pull request number ${JSON.stringify(value)}; expected a positive integer`
    );
  });

  test('builds only the merge ref of a valid number', () => {
    expect(pullRequestMergeRef(7)).toBe('refs/pull/7/merge');
    expect(() => pullRequestMergeRef(0)).toThrow('expected a positive integer');
    expect(() => pullRequestMergeRef(1.5)).toThrow('expected a positive integer');
  });

  test('reads a number back only from an exact merge ref', () => {
    expect(pullRequestNumberOfRef('refs/pull/7/merge')).toBe(7);
    for (const ref of [
      'refs/pull/7/head',
      'refs/pull/07/merge',
      'refs/pull/7/merge/x',
      'xrefs/pull/7/merge',
      'refs/heads/main',
    ]) {
      expect(pullRequestNumberOfRef(ref), ref).toBeUndefined();
    }
  });
});

describe('selection', () => {
  test('selects the exact merge ref of one pull request and nothing else', () => {
    const ids = selectPullRequestCaches(MIXED_LISTING, 7).map((entry) => entry.id);
    expect(ids, `expected IDs saved on refs/pull/7/merge | received: [${ids}]`).toEqual([1, 2]);
  });

  test('lists the distinct merge-ref pull requests in ascending order', () => {
    expect(pullRequestNumbers(MIXED_LISTING)).toEqual([7, 8, 9, 70]);
  });

  test('selects only the merge refs of closed pull requests', () => {
    const states = new Map<number, PullRequestState>([
      [7, 'closed'],
      [8, 'open'],
      [70, 'closed'],
    ]);
    const ids = selectClosedPullRequestCaches(MIXED_LISTING, states).map((entry) => entry.id);
    // 8 is open, 9 has no known state, refs/pull/7/head and main are not merge refs.
    expect(ids).toEqual([1, 2, 3]);
  });
});

describe('single pull request cleanup', () => {
  test('deletes the pull request merge-ref caches and reports bytes', async () => {
    const api = new FakePullRequestCacheApi();
    const result = await cleanupPullRequestCaches(api, 7, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(api.refsListed).toEqual(['refs/pull/7/merge']);
    expect(api.deletedIds).toEqual([1, 2]);
    expect(result.deletedIds).toEqual([1, 2]);
    expect(formatPullRequestCacheReport(result)).toContain('Deleted: 2 caches, 300 bytes');
  });

  test('never touches another ref even when the listing ignores the ref filter', async () => {
    const api = new FakePullRequestCacheApi();
    api.ignoreRefFilter = true;
    await cleanupPullRequestCaches(api, 7, { apply: true, retry: instantRetry().retry });
    expect(api.deletedIds).toEqual([1, 2]);
  });

  test('deletes nothing in a dry run and still reports the plan', async () => {
    const api = new FakePullRequestCacheApi();
    const result = await cleanupPullRequestCaches(api, 7, {
      apply: false,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([]);
    expect(result.planned.map((entry) => entry.id)).toEqual([1, 2]);
    const report = formatPullRequestCacheReport(result);
    expect(report).toContain('dry run, nothing deleted');
    expect(report).toContain('Planned: 2 caches, 300 bytes across 1 pull requests');
    expect(report).not.toContain('Deleted:');
  });

  test('treats an already deleted cache as gone and continues', async () => {
    const api = new FakePullRequestCacheApi();
    api.goneIds.add(1);
    const result = await cleanupPullRequestCaches(api, 7, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(result.alreadyGoneIds).toEqual([1]);
    expect(result.deletedIds).toEqual([2]);
    expect(formatPullRequestCacheReport(result)).toContain('Deleted: 1 caches, 200 bytes');
  });

  test('stops on a delete failure other than 404', async () => {
    const api = new FakePullRequestCacheApi();
    api.failDeleteOf = 1;
    await expect(
      cleanupPullRequestCaches(api, 7, { apply: true, retry: instantRetry().retry })
    ).rejects.toThrow('403');
    expect(api.deletedIds).toEqual([]);
  });

  test('names the progress when a sweep fails midway, so a re-run can continue', async () => {
    const api = new FakePullRequestCacheApi();
    api.states = new Map<number, PullRequestState>([
      [7, 'closed'],
      [70, 'closed'],
    ]);
    api.failDeleteOf = 3;
    await expect(
      sweepClosedPullRequestCaches(api, { apply: true, retry: instantRetry().retry })
    ).rejects.toThrow(
      'DELETE returned 403; deleted 2 of 3 caches (300 bytes) before stopping, re-run to continue'
    );
    expect(api.deletedIds).toEqual([1, 2]);
  });

  test('refuses an invalid number before listing anything', async () => {
    const api = new FakePullRequestCacheApi();
    await expect(
      cleanupPullRequestCaches(api, -2, { apply: true, retry: instantRetry().retry })
    ).rejects.toThrow('Invalid pull request number "-2"; expected a positive integer');
    expect(api.refsListed).toEqual([]);
  });

  test('plans nothing for a pull request without caches', async () => {
    const api = new FakePullRequestCacheApi();
    const result = await cleanupPullRequestCaches(api, 12345, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(result.planned).toEqual([]);
    expect(api.deletedIds).toEqual([]);
  });
});

describe('reopened or unknown pull request', () => {
  test('keeps the caches of a pull request that is open again', async () => {
    const api = new FakePullRequestCacheApi();
    api.states.set(7, 'open');
    const result = await cleanupPullRequestCaches(api, 7, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([]);
    expect(api.refsListed).toEqual([]);
    expect(result.skipped).toEqual({ open: [7], unknown: [] });
  });

  test('keeps the caches of a number GitHub does not know', async () => {
    const api = new FakePullRequestCacheApi();
    const result = await cleanupPullRequestCaches(api, 70, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([]);
    expect(result.skipped).toEqual({ open: [], unknown: [70] });
  });
});

describe('closed pull request sweep', () => {
  function sweepApi(): FakePullRequestCacheApi {
    const api = new FakePullRequestCacheApi();
    api.states = new Map<number, PullRequestState>([
      [7, 'closed'],
      [8, 'open'],
      [70, 'closed'],
    ]);
    return api;
  }

  test('deletes closed pull requests only and leaves open, unknown and non-merge refs', async () => {
    const api = sweepApi();
    const result = await sweepClosedPullRequestCaches(api, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([1, 2, 3]);
    expect(result.skipped).toEqual({ open: [8], unknown: [9] });
    expect(formatPullRequestCacheReport(result)).toContain(
      'Left alone: 1 open pull requests, 1 with an unknown state'
    );
  });

  test('reads the repository listing again when it moved between pages', async () => {
    const api = sweepApi();
    api.unstableListings = 2;
    const { retry, environment } = instantRetry();
    await sweepClosedPullRequestCaches(api, { apply: true, retry });
    expect(api.allListings).toBe(3);
    expect(environment.waits).toEqual([5_000, 10_000]);
    expect(api.deletedIds).toEqual([1, 2, 3]);
  });

  test('gives up after three unstable listings and deletes nothing', async () => {
    const api = sweepApi();
    api.unstableListings = 3;
    await expect(
      sweepClosedPullRequestCaches(api, { apply: true, retry: instantRetry().retry })
    ).rejects.toThrow('Changing actions_caches total 8 -> 9');
    expect(api.allListings).toBe(3);
    expect(api.deletedIds).toEqual([]);
  });

  test('incomplete and unstable listings share one three-pass budget instead of nesting into six', async () => {
    const api = sweepApi();
    api.queuedListingFailures = [
      new IncompleteListing('Incomplete actions_caches listing 4/7; expected every entry'),
      new UnstableListing('Changing actions_caches total 8 -> 9'),
      new IncompleteListing('Incomplete actions_caches listing 0/1; expected every entry'),
      new UnstableListing('Changing actions_caches total 9 -> 10'),
    ];
    await expect(
      sweepClosedPullRequestCaches(api, { apply: true, retry: instantRetry().retry })
    ).rejects.toThrow('Incomplete actions_caches listing 0/1; expected every entry');
    expect(api.allListings).toBe(3);
    expect(api.deletedIds).toEqual([]);
  });

  test('two incomplete sweep listings then a complete one delete from the complete listing', async () => {
    const api = sweepApi();
    api.queuedListingFailures = [
      new IncompleteListing('Incomplete actions_caches listing 4/7; expected every entry'),
      new IncompleteListing('Incomplete actions_caches listing 0/1; expected every entry'),
    ];
    const { retry, environment } = instantRetry();
    await sweepClosedPullRequestCaches(api, { apply: true, retry });
    expect(api.allListings).toBe(3);
    expect(api.deletedIds).toEqual([1, 2, 3]);
    expect(environment.waits).toEqual([5_000, 10_000]);
  });

  test('deletes nothing in a dry run and plans the same set', async () => {
    const api = sweepApi();
    const result = await sweepClosedPullRequestCaches(api, {
      apply: false,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([]);
    expect(result.planned.map((entry) => entry.id)).toEqual([1, 2, 3]);
  });

  test('tolerates a cache that disappeared before its delete', async () => {
    const api = sweepApi();
    api.goneIds.add(3);
    const result = await sweepClosedPullRequestCaches(api, {
      apply: true,
      retry: instantRetry().retry,
    });
    expect(api.deletedIds).toEqual([1, 2]);
    expect(result.alreadyGoneIds).toEqual([3]);
  });
});

describe('command line', () => {
  test('defaults to a dry run', () => {
    expect(parsePullRequestCacheArguments(['--pr', '2222'])).toEqual({
      kind: 'pull-request',
      pullRequest: 2222,
      apply: false,
    });
    expect(parsePullRequestCacheArguments(['--all-closed'])).toEqual({
      kind: 'all-closed',
      apply: false,
    });
  });

  test('applies only with --delete, in any position', () => {
    expect(parsePullRequestCacheArguments(['--delete', '--pr', '2222']).apply).toBe(true);
    expect(parsePullRequestCacheArguments(['--all-closed', '--delete']).apply).toBe(true);
  });

  test('names the received number when it is invalid', () => {
    expect(() => parsePullRequestCacheArguments(['--pr', '12abc'])).toThrow(
      'Invalid pull request number "12abc"; expected a positive integer'
    );
  });

  test.each([
    [[]],
    [['--pr']],
    [['--delete']],
    [['--pr', '1', '--all-closed']],
    [['--pr', '1', '2']],
  ])('refuses the argument shape %j', (args) => {
    expect(() => parsePullRequestCacheArguments(args)).toThrow('Invalid arguments');
  });
});

class FakeGithubHttp extends ScriptedGitHubHttp {
  readonly environment = new RecordedRetryEnvironment();
  // One runtime for the adapter and the cleanup, as in the entrypoint.
  readonly retry = new GitHubRetry(STANDARD_RETRY_POLICY, this.environment);

  api(): GithubPullRequestCacheApi {
    return new GithubPullRequestCacheApi(
      REPOSITORY,
      'fake-token',
      this.request.bind(this),
      this.retry
    );
  }
}

/** Retry runtime that records its waits instead of sleeping, for fakes that bypass HTTP. */
function instantRetry(): { retry: GitHubRetry; environment: RecordedRetryEnvironment } {
  const environment = new RecordedRetryEnvironment();
  return { retry: new GitHubRetry(STANDARD_RETRY_POLICY, environment), environment };
}

describe('GitHub adapter', () => {
  test('follows every page of one ref-scoped cache listing', async () => {
    const http = new FakeGithubHttp();
    const first = Array.from({ length: 100 }, (_, index) => cache(index + 1, 'refs/pull/7/merge'));
    http.replies = [
      { status: 200, body: { total_count: 101, actions_caches: first } },
      {
        status: 200,
        body: {
          total_count: 101,
          actions_caches: [cache(101, 'refs/pull/7/merge')],
        },
      },
    ];
    expect(await http.api().listCachesOnRef('refs/pull/7/merge')).toHaveLength(101);
    expect(http.calls.map(({ url }) => url.searchParams.get('page'))).toEqual(['1', '2']);
    for (const { url, init } of http.calls) {
      expect(url.pathname).toBe(`/repos/${REPOSITORY}/actions/caches`);
      expect(url.searchParams.get('ref')).toBe('refs/pull/7/merge');
      expect(init.method).toBe('GET');
    }
  });

  test('lists every cache without a ref filter for the sweep', async () => {
    const http = new FakeGithubHttp();
    http.replies = [
      {
        status: 200,
        body: {
          total_count: 1,
          actions_caches: [cache(1, 'refs/pull/7/merge')],
        },
      },
    ];
    await http.api().listAllCaches();
    expect(http.calls[0].url.searchParams.has('ref')).toBe(false);
  });

  test('rejects an incomplete listing instead of deleting from a partial one', async () => {
    const http = new FakeGithubHttp();
    const partial = {
      status: 200,
      body: { total_count: 2, actions_caches: [cache(1, 'refs/pull/7/merge')] },
    };
    http.replies = [{ status: 200, body: { state: 'closed' } }, partial, partial, partial];
    await expect(
      cleanupPullRequestCaches(http.api(), 7, { apply: true, retry: http.retry })
    ).rejects.toThrow('Incomplete actions_caches listing 1/2');
    expect(http.calls.map(({ init }) => init.method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(http.environment.waits).toEqual([5_000, 10_000]);
  });

  test('two incomplete listings then a complete one are deleted from the complete one', async () => {
    const http = new FakeGithubHttp();
    const partial = {
      status: 200,
      body: { total_count: 2, actions_caches: [cache(1, 'refs/pull/7/merge')] },
    };
    http.replies = [
      { status: 200, body: { state: 'closed' } },
      partial,
      { status: 200, body: { total_count: 1, actions_caches: [] } },
      {
        status: 200,
        body: {
          total_count: 2,
          actions_caches: [cache(1, 'refs/pull/7/merge'), cache(2, 'refs/pull/7/merge')],
        },
      },
      { status: 204 },
      { status: 204 },
    ];
    const result = await cleanupPullRequestCaches(http.api(), 7, {
      apply: true,
      retry: http.retry,
    });
    expect(result.deletedIds).toEqual([1, 2]);
    expect(http.environment.waits).toEqual([5_000, 10_000]);
  });

  test('a 502 on one listing page is retried without restarting the listing', async () => {
    const http = new FakeGithubHttp();
    http.replies = [
      { status: 502, text: 'Bad Gateway' },
      { status: 200, body: { total_count: 1, actions_caches: [cache(1, 'refs/pull/7/merge')] } },
    ];
    expect(await http.api().listAllCaches()).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
    expect(http.environment.waits).toEqual([5_000]);
  });

  test('a non-JSON 200 names the request, page and expected shape, not a bare parse error', async () => {
    const http = new FakeGithubHttp();
    http.replies = [{ status: 200, text: '<html>Service Unavailable</html>' }];
    const failure = await http
      .api()
      .listAllCaches()
      .catch((error: Error) => error);
    expect((failure as Error).message).not.toContain('JSON Parse error');
    expect((failure as Error).message).toContain('Invalid GET /caches?');
    expect((failure as Error).message).toContain(
      ' page 1; expected an object with a nonnegative integer total_count and a "actions_caches" array as JSON (HTTP 200) | received <html>Service Unavailable</html>'
    );
  });

  test('deletes by numeric ID, accepting 404 as already gone', async () => {
    const http = new FakeGithubHttp();
    http.replies = [{ status: 204 }, { status: 404 }, { status: 403 }];
    const api = http.api();
    expect(await api.deleteCache(5)).toBe(true);
    expect(await api.deleteCache(5)).toBe(false);
    await expect(api.deleteCache(5)).rejects.toThrow('returned 403');
    expect(http.calls.every(({ url }) => url.pathname.endsWith('/actions/caches/5'))).toBe(true);
    await expect(api.deleteCache(0)).rejects.toThrow('Invalid cache ID 0');
  });

  test.each([
    { label: 'a timeout', first: { networkError: 'timed out' } },
    { label: 'a 502', first: { status: 502, text: 'Bad Gateway' } },
  ])(
    'a DELETE retried after $label that then answers 404 is reported deleted, not already gone',
    async ({ first }) => {
      const http = new FakeGithubHttp();
      http.replies = [
        { status: 200, body: { state: 'closed' } },
        { status: 200, body: { total_count: 1, actions_caches: [cache(1, 'refs/pull/7/merge')] } },
        first,
        { status: 404 },
      ];
      const result = await cleanupPullRequestCaches(http.api(), 7, {
        apply: true,
        retry: http.retry,
      });
      expect(
        { deletedIds: result.deletedIds, alreadyGoneIds: result.alreadyGoneIds },
        'expected the cache deleted by the first attempt to count as deleted'
      ).toEqual({ deletedIds: [1], alreadyGoneIds: [] });
      expect(http.environment.waits).toEqual([5_000]);
    }
  );

  test('a first-attempt DELETE 404 stays already gone, also after a rate-limited retry', async () => {
    const http = new FakeGithubHttp();
    http.replies = [
      { status: 404 },
      { status: 429, headers: { 'retry-after': '1' } },
      { status: 404 },
    ];
    const api = http.api();
    expect(await api.deleteCache(5)).toBe(false);
    // A rate limit rejects the request before it is processed, so a 404 after one is a real absence.
    expect(await api.deleteCache(6)).toBe(false);
  });

  test('requests and listing passes spend one 60 s wait budget', async () => {
    const http = new FakeGithubHttp();
    const partial = {
      status: 200,
      body: { total_count: 2, actions_caches: [cache(1, 'refs/pull/7/merge')] },
    };
    const limited = { status: 429, headers: { 'retry-after': '30' } };
    http.replies = [
      { status: 200, body: { state: 'closed' } },
      // The page request alone spends the whole budget: 30 s + 30 s.
      limited,
      limited,
      partial,
      // A second budget for the listing pass would make this complete read reachable.
      {
        status: 200,
        body: {
          total_count: 2,
          actions_caches: [cache(1, 'refs/pull/7/merge'), cache(2, 'refs/pull/7/merge')],
        },
      },
    ];
    await expect(
      cleanupPullRequestCaches(http.api(), 7, { apply: true, retry: http.retry })
    ).rejects.toThrow(
      'Incomplete actions_caches listing 1/2; expected every entry; caches on refs/pull/7/merge gave up after 1 attempts (60 s wait budget spent)'
    );
    expect(http.environment.waits).toEqual([30_000, 30_000]);
    expect(http.retry.waitedMs).toBe(60_000);
    expect(http.replies).toHaveLength(1);
  });

  test('reads pull request state from the pulls endpoint', async () => {
    const http = new FakeGithubHttp();
    http.replies = [
      { status: 200, body: { state: 'closed' } },
      { status: 200, body: { state: 'open' } },
      { status: 404, body: { message: 'Not Found' } },
      { status: 200, body: { state: 'draft' } },
      { status: 500, body: {} },
      { status: 500, body: {} },
      { status: 500, body: {} },
    ];
    const api = http.api();
    expect(await api.pullRequestState(7)).toBe('closed');
    expect(await api.pullRequestState(8)).toBe('open');
    expect(await api.pullRequestState(9)).toBeUndefined();
    await expect(api.pullRequestState(10)).rejects.toThrow(
      'Invalid pull request 10 state "draft"; expected "open" or "closed"'
    );
    await expect(api.pullRequestState(11)).rejects.toThrow('returned 500');
    expect(http.environment.waits).toEqual([5_000, 10_000]);
    expect(http.calls[0].url.pathname).toBe(`/repos/${REPOSITORY}/pulls/7`);
    await expect(api.pullRequestState(0)).rejects.toThrow('expected a positive integer');
  });
});

describe('pr-cache-cleanup workflow policy', () => {
  const workflow = readText(WORKFLOW);
  // Whole-line comments explain the trigger and name refs; only code is scanned.
  const code = workflow
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const jobs = extractJobBlocks(workflow);
  const closedJob = extractJobBlock(workflow, 'closed-pull-request');

  test('runs on pull_request_target closed, not on pull_request', () => {
    expect(workflow).toMatch(/^ {2}pull_request_target:\n {4}types: \[closed\]$/m);
    expect(workflow).not.toMatch(/^ {2}pull_request:/m);
    expect(workflow).toContain('permissions: {}');
  });

  test('never checks out or runs pull request code', () => {
    // The close-time step names the merge ref it deletes from; nothing else may mention a pull ref.
    const refLine = `          ref="refs/pull/${'$'}{PR_NUMBER}/merge"`;
    expect(code, 'expected the close-time step to build its merge ref').toContain(refLine);
    const elsewhere = code.replace(refLine, '');
    expect(elsewhere).not.toMatch(/github\.event\.pull_request\.head/);
    expect(elsewhere).not.toMatch(/github\.head_ref|refs\/pull\/|github\.event\.workflow_run/);
    expect(elsewhere).not.toMatch(/\brepository:/);

    // The close-time job holds the write token and runs on a bare runner: no checkout, no
    // third-party or local action, no Bun, no artifact. Its steps are gh and shell only.
    const closedSteps = extractStepBlocks(closedJob);
    expect(closedSteps, 'closed-pull-request: expected the one delete step').toHaveLength(1);
    const closedCode = closedJob
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(closedCode, 'closed-pull-request: expected no action, checkout or Bun').not.toMatch(
      /\buses:|\bbun\b|download-artifact|actions\/cache|\bcheckout\b/i
    );

    // The sweep still runs the script from a trusted checkout of main.
    const backlog = extractJobBlock(workflow, 'closed-backlog');
    const steps = extractStepBlocks(backlog);
    const checkouts = steps.filter((step) => /uses:\s*actions\/checkout@/.test(step));
    expect(checkouts, 'closed-backlog: expected one checkout').toHaveLength(1);
    expect(checkouts[0]).toMatch(/^\s+ref: main$/m);
    expect(checkouts[0]).toMatch(/^\s+persist-credentials: false$/m);
    // Only the trusted checkout, the repo's Bun composite and the script run.
    for (const step of steps) {
      const uses = /uses:\s*(\S+)/.exec(step)?.[1];
      if (uses)
        expect(uses, 'closed-backlog').toMatch(
          /^(actions\/checkout@[0-9a-f]{40}|[.$]\/\.github\/actions\/setup-bun)$/
        );
    }
    expect(backlog).not.toMatch(/bun (install|run)\b|download-artifact|actions\/cache/);
    expect(jobs.map(({ job }) => job).sort()).toEqual(['closed-backlog', 'closed-pull-request']);
  });

  test('passes the pull request number through env and never interpolates a shell', () => {
    expect(closedJob).toMatch(
      new RegExp(
        `^ {10}PR_NUMBER: \\${EXPRESSION_OPEN} github\\.event\\.pull_request\\.number \\}\\}$`,
        'm'
      )
    );
    expect(closedJob).toMatch(/^ {10}GH_REPO: \$\{\{ github\.repository \}\}$/m);
    expect(closedJob).toMatch(/^ {10}GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
    expect(closedJob).toContain('gh cache delete --all --ref "$ref" --succeed-on-no-caches');
    const scripts = runScriptLines(workflow);
    expect(scripts.length, 'expected run scripts in the workflow').toBeGreaterThan(0);
    for (const { line, text } of scripts)
      expect(text, `${WORKFLOW}:${line}`).not.toContain(EXPRESSION_OPEN);
  });

  test('grants least permissions, a timeout and a per-pull-request concurrency group', () => {
    // Nothing is checked out, so the job needs no contents grant.
    expect(closedJob).not.toMatch(/^ {6}contents:/m);
    expect(closedJob).toMatch(/^ {6}actions: write\b/m);
    expect(closedJob).toMatch(/^ {6}pull-requests: read\b/m);
    expect(closedJob).not.toMatch(/(pull-requests|issues|packages|id-token|checks): write/);
    expect(closedJob).toMatch(/^ {4}timeout-minutes: \d+/m);
    expect(workflow).toContain(
      `group: pr-cache-cleanup-${EXPRESSION_OPEN} github.event.pull_request.number || 'backlog' }}`
    );
    expect(workflow).toContain('cancel-in-progress: false');
  });

  test('keeps the backlog sweep manual, on main and dry-run by default', () => {
    const backlog = extractJobBlock(workflow, 'closed-backlog');
    expect(workflow).toMatch(
      /^ {2}workflow_dispatch:\n {4}inputs:\n {6}delete:[\s\S]*?default: false/m
    );
    expect(backlog).toContain("github.event_name == 'workflow_dispatch'");
    expect(backlog).toContain("github.ref == 'refs/heads/main'");
    expect(backlog).toMatch(/^ {6}pull-requests: read\b/m);
    expect(backlog).toContain(`bun ./scripts/ci/pr-cache-cleanup.ts "${'$'}{args[@]}"`);
    expect(backlog).toContain('args=(--all-closed)');
  });
});

// The close-time job is shell, so its guarantees are proved by running the step's own
// script against a fake `gh` and a fake `sleep` that record what they were asked.
describe.skipIf(process.platform === 'win32')('close-time step behavior (fake gh)', () => {
  const STEP_NAME = "Delete the pull request's caches";
  const MERGE_REF = 'refs/pull/7/merge';

  /** The step's `run:` script, dedented from the workflow text so a copy cannot drift. */
  function closeStepScript(): string {
    const step = extractStepBlock(
      extractJobBlock(readText(WORKFLOW), 'closed-pull-request'),
      STEP_NAME
    );
    const body = /\n\s+run: \|\n([\s\S]*)$/.exec(step)?.[1];
    expect(body, `${WORKFLOW}: step "${STEP_NAME}" expected a \`run: |\` script`).toBeDefined();
    const lines = (body as string).split('\n');
    const indent = lines.find((line) => line.trim() !== '')?.search(/\S/) ?? 0;
    return lines.map((line) => line.slice(indent)).join('\n');
  }

  // FakeGh: logs argv (one line per call, `|` between arguments). `fails-<subcommand>` files
  // name how many leading calls of that subcommand answer like a 504.
  const FAKE_GH = `#!/usr/bin/env bash
(IFS='|'; printf '%s\\n' "$*" >> "$ARGV_LOG")
key="\${1#--}\${2:+-$2}"
case "$1" in api) key=api ;; esac
counter="$FAKE_DIR/count-$key"
calls=$(( $(cat "$counter" 2>/dev/null || echo 0) + 1 ))
echo "$calls" > "$counter"
fails=$(cat "$FAKE_DIR/fails-$key" 2>/dev/null || echo 0)
if [ "$calls" -le "$fails" ]; then echo "fake gh $key: HTTP 504" >&2; exit 1; fi
case "$key" in
  version) echo "gh version 0.0.0 (fake)" ;;
  api) printf '%s\\n' "$FAKE_PR_STATE" ;;
  cache-list) printf '3\\t3000\\t%s\\n' "\${FAKE_LIST_REF:-$4}" ;;
esac
`;
  // FakeSleep: records the requested wait and returns at once.
  const FAKE_SLEEP = `#!/usr/bin/env bash
echo "$1" >> "$SLEEP_LOG"
`;

  interface CloseRun {
    readonly exitCode: number | null;
    readonly output: string;
    readonly argv: string[];
    readonly sleeps: string[];
    readonly summary: string;
  }

  function runCloseStep(options: {
    prNumber: string;
    state?: string;
    fails?: Record<string, number>;
    /** Refs the fake `gh cache list` reports; defaults to the one it was asked for. */
    listedRefs?: string;
  }): CloseRun {
    const dir = mkdtempSync(join(tmpdir(), 'pr-cache-close-'));
    try {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir);
      writeFileSync(join(binDir, 'gh'), FAKE_GH, { mode: 0o755 });
      writeFileSync(join(binDir, 'sleep'), FAKE_SLEEP, { mode: 0o755 });
      for (const [key, count] of Object.entries(options.fails ?? {}))
        writeFileSync(join(dir, `fails-${key}`), String(count));
      const argvLog = join(dir, 'argv.log');
      const sleepLog = join(dir, 'sleep.log');
      const summaryPath = join(dir, 'summary.md');
      const proc = Bun.spawnSync({
        // `bash -e {0}` is what an Actions `run:` without `shell:` gets on Linux.
        cmd: ['bash', '--noprofile', '--norc', '-e', '-c', closeStepScript()],
        cwd: dir,
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          ARGV_LOG: argvLog,
          SLEEP_LOG: sleepLog,
          FAKE_DIR: dir,
          FAKE_PR_STATE: options.state ?? 'closed',
          ...(options.listedRefs ? { FAKE_LIST_REF: options.listedRefs } : {}),
          GH_REPO: REPOSITORY,
          GH_TOKEN: 'fake-token',
          GITHUB_STEP_SUMMARY: summaryPath,
          PR_NUMBER: options.prNumber,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const lines = (path: string): string[] =>
        existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
      return {
        exitCode: proc.exitCode,
        output: proc.stdout.toString() + proc.stderr.toString(),
        argv: lines(argvLog),
        sleeps: lines(sleepLog),
        summary: existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : '',
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const deleteCalls = (run: CloseRun): string[] =>
    run.argv.filter((line) => line.startsWith('cache|delete|'));

  test('deletes exactly the closed pull request merge ref and reports the count', () => {
    const run = runCloseStep({ prNumber: '7' });
    expect(run.exitCode, run.output).toBe(0);
    expect(run.argv[0]).toBe('--version');
    expect(run.argv[1]).toBe(`api|repos/${REPOSITORY}/pulls/7|--jq|.state`);
    expect(deleteCalls(run)).toEqual([
      `cache|delete|--all|--ref|${MERGE_REF}|--succeed-on-no-caches`,
    ]);
    expect(run.argv.filter((line) => line.startsWith('cache|list|'))[0]).toContain(
      `|--ref|${MERGE_REF}|`
    );
    expect(run.summary).toContain(`${MERGE_REF}: 3 caches, 3000 bytes`);
  });

  test('keeps the caches of a pull request that was reopened', () => {
    const run = runCloseStep({ prNumber: '7', state: 'open' });
    expect(run.exitCode, run.output).toBe(0);
    expect(deleteCalls(run), 'expected no delete for an open pull request').toEqual([]);
    expect(run.output).toContain('Pull request #7 is open again');
  });

  test('refuses a state that is neither open nor closed before touching any cache', () => {
    const run = runCloseStep({ prNumber: '7', state: 'draft' });
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain(
      "Invalid state 'draft' for pull request #7; expected open or closed"
    );
    expect(run.argv.filter((line) => line.startsWith('cache|'))).toEqual([]);
  });

  test('stops without deleting when the state read keeps failing, after three attempts', () => {
    const run = runCloseStep({ prNumber: '7', fails: { api: 99 } });
    expect(run.exitCode).not.toBe(0);
    expect(run.argv.filter((line) => line.startsWith('api|'))).toHaveLength(3);
    expect(run.sleeps).toEqual(['5', '10']);
    expect(run.argv.filter((line) => line.startsWith('cache|'))).toEqual([]);
  });

  test('retries a transient failure of the state read and of the delete', () => {
    const run = runCloseStep({ prNumber: '7', fails: { api: 1, 'cache-delete': 2 } });
    expect(run.exitCode, run.output).toBe(0);
    expect(run.argv.filter((line) => line.startsWith('api|'))).toHaveLength(2);
    expect(deleteCalls(run)).toHaveLength(3);
    expect(run.sleeps).toEqual(['5', '5', '10']);
  });

  test.each(['refs/heads/main', 'refs/pull/70/merge', `${MERGE_REF},refs/heads/main`])(
    'deletes nothing when the listing for the merge ref also returns %p',
    (listedRefs) => {
      const run = runCloseStep({ prNumber: '7', listedRefs });
      expect(run.exitCode).not.toBe(0);
      expect(deleteCalls(run), 'expected no delete after a foreign ref in the listing').toEqual([]);
      expect(run.output).toContain(
        `Listing for ${MERGE_REF} returned refs '${listedRefs}'; expected only ${MERGE_REF}`
      );
    }
  );

  test('fails the job when the delete never succeeds', () => {
    const run = runCloseStep({ prNumber: '7', fails: { 'cache-delete': 99 } });
    expect(run.exitCode).not.toBe(0);
    expect(deleteCalls(run)).toHaveLength(3);
    expect(run.summary).toBe('');
  });

  test.each(['', '0', '07', '-1', '7 8', '7;id', '$(id)', 'refs/pull/7/merge', '1e3'])(
    'rejects the pull request number %p before any gh call',
    (prNumber) => {
      const run = runCloseStep({ prNumber });
      expect(run.exitCode).not.toBe(0);
      expect(run.argv, `PR_NUMBER=${JSON.stringify(prNumber)}: expected no gh call`).toEqual([]);
      expect(run.output).toContain(
        `Invalid pull request number '${prNumber}'; expected a positive integer`
      );
    }
  );
});
