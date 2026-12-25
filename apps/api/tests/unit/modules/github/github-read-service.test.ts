import { describe, expect, it } from 'bun:test';

import { createGithubCache } from '../../../../src/modules/github/application/github-cache';
import { createGithubReadService } from '../../../../src/modules/github/application/github-read-service';
import { GhCliError } from '../../../../src/modules/github/infrastructure/gh-cli';
import { FakeGithubCli } from '../../../support/mocks/fake-github-cli';

const SELECTION = { userId: 'user-1', environmentId: 'devbox' };
const WORKDIR = '/remote/repo';

const repoOutput = JSON.stringify({
  nameWithOwner: 'mango/mangostudio',
  defaultBranchRef: { name: 'main' },
  url: 'https://github.example/mango/mangostudio',
});

const prListOutput = JSON.stringify([
  {
    number: 7,
    title: 'Add the panel',
    url: 'https://github.example/mango/mangostudio/pull/7',
    state: 'OPEN',
    isDraft: false,
    headRefName: 'feat/panel',
    baseRefName: 'main',
    updatedAt: '2026-08-20T10:00:00Z',
    author: { id: 'x', is_bot: false, login: 'octocat', name: 'Mona' },
    labels: [],
    reviewDecision: '',
    statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  },
]);

const searchOutput = JSON.stringify([
  {
    number: 12,
    title: 'Review me',
    url: 'https://github.example/other/repo/pull/12',
    state: 'open',
    isDraft: false,
    updatedAt: '2026-08-20T10:00:00Z',
    author: { id: 'x', is_bot: false, login: 'octocat' },
    labels: [],
    repository: { name: 'repo', nameWithOwner: 'other/repo' },
  },
]);

function createService(client: FakeGithubCli, now: () => number = () => 1_000) {
  return createGithubReadService({
    client,
    cache: createGithubCache({ now }),
    now,
    homeCwd: () => Promise.resolve('/remote/home'),
    readHead: () => Promise.resolve(undefined),
  });
}

const repoRequest = { workdir: WORKDIR, selection: SELECTION };

describe('GitHub read service', () => {
  it('lists pull requests with the repository and a cache stamp', async () => {
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    const reads = createService(client);

    const response = await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });

    expect(response).toMatchObject({
      state: 'ok',
      cachedAt: 1_000,
      repo: { nameWithOwner: 'mango/mangostudio', defaultBranch: 'main' },
    });
    expect(response.state === 'ok' && response.prs[0]).toMatchObject({
      number: 7,
      reviewDecision: null,
      checks: { passed: 1, failed: 0, pending: 0, total: 1 },
    });
  });

  /**
   * The write controls hang off these two responses, so they say whether a write
   * can run on this machine. The flag is read per request rather than stored with
   * the cached payload: consent can change inside the cache window, and a
   * refresh-less re-read should not keep offering a refused action.
   */
  it('reports whether writes can run on the pull request list and detail', async () => {
    const stdout = { 'repo.view': repoOutput, 'pr.list': prListOutput };
    const allowed = createService(new FakeGithubCli({ stdout, canMutate: true }));
    const refused = createService(new FakeGithubCli({ stdout, canMutate: false }));

    await expect(
      allowed.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toMatchObject({ state: 'ok', canMutate: true });
    await expect(
      refused.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toMatchObject({ state: 'ok', canMutate: false });
  });

  it('answers the write flag from the current consent, not from the cached payload', async () => {
    let canMutate = true;
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    client.canMutate = () => Promise.resolve(canMutate);
    const reads = createService(client);
    const request = { ...repoRequest, filter: 'open' as const, limit: 20 };

    expect(await reads.listPullRequests(request)).toMatchObject({ canMutate: true });
    canMutate = false;
    const second = await reads.listPullRequests(request);

    // Served from the cache (one `pr.list`), yet the flag follows consent.
    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(1);
    expect(second).toMatchObject({ state: 'ok', canMutate: false });
  });

  it('reports every non-ok state without ever running the command', async () => {
    const unavailable = createService(new FakeGithubCli({ available: false }));
    await expect(
      unavailable.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toEqual({ state: 'gh-not-installed' });

    const unauthenticated = createService(new FakeGithubCli({ authenticated: false }));
    await expect(
      unauthenticated.listIssues({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toEqual({ state: 'not-authenticated' });

    const noRemote = createService(
      new FakeGithubCli({
        respond: {
          'repo.view': () =>
            Promise.reject(new GhCliError(['repo', 'view'], 1, 'no git remotes found')),
        },
      })
    );
    await expect(noRemote.getPullRequest({ ...repoRequest, number: 7 })).resolves.toEqual({
      state: 'no-remote',
    });
  });

  it('caches by user, machine, workdir, endpoint and filter', async () => {
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    const reads = createService(client);

    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    expect(client.ids()).toEqual(['repo.view', 'pr.list']);

    // A different filter, page size, workdir or machine is a different answer
    // and must not be served from the first one's entry.
    await reads.listPullRequests({ ...repoRequest, filter: 'mine', limit: 20 });
    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 30 });
    await reads.listPullRequests({
      workdir: '/other',
      selection: SELECTION,
      filter: 'open',
      limit: 20,
    });
    await reads.listPullRequests({
      ...repoRequest,
      selection: { userId: 'user-1', environmentId: 'laptop' },
      filter: 'open',
      limit: 20,
    });

    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(5);
    // The repository is per checkout: only the other workdir and machine ask again.
    expect(client.ids().filter((id) => id === 'repo.view')).toHaveLength(3);
  });

  it('asks which repository a checkout is once across different reads', async () => {
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput, 'issue.list': '[]' },
    });
    const reads = createService(client);

    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    await expect(
      reads.listIssues({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toMatchObject({ state: 'ok', repo: { nameWithOwner: 'mango/mangostudio' } });

    expect(client.ids()).toEqual(['repo.view', 'pr.list', 'issue.list']);
  });

  it('asks again on the next read after a checkout had no remote', async () => {
    let hasRemote = false;
    const client = new FakeGithubCli({
      stdout: { 'issue.list': '[]' },
      respond: {
        'repo.view': () =>
          hasRemote
            ? { stdout: repoOutput, stderr: '', exitCode: 0 }
            : Promise.reject(new GhCliError(['repo', 'view'], 1, 'no git remotes found')),
      },
    });
    const reads = createService(client);

    await expect(
      reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toEqual({ state: 'no-remote' });
    hasRemote = true;

    await expect(
      reads.listIssues({ ...repoRequest, filter: 'open', limit: 20 })
    ).resolves.toMatchObject({ state: 'ok' });
  });

  it('still notices a sign-out while the repository is remembered', async () => {
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    const reads = createService(client);

    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    client.isAuthenticated = () => Promise.resolve(false);

    await expect(reads.listIssues({ ...repoRequest, filter: 'open', limit: 20 })).resolves.toEqual({
      state: 'not-authenticated',
    });
  });

  it('asks again after a sign-in, on every list and without a refresh', async () => {
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput, 'search.prs': searchOutput },
    });
    const reads = createService(client);
    const list = () => reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    const inbox = () => reads.getInbox({ selection: SELECTION, limit: 20 });

    client.isAuthenticated = () => Promise.resolve(false);
    expect((await list()).state).toBe('not-authenticated');
    expect((await inbox()).state).toBe('not-authenticated');

    client.isAuthenticated = () => Promise.resolve(true);
    expect((await list()).state, '(pull requests after sign-in): expected ok').toBe('ok');
    expect((await inbox()).state, '(inbox after sign-in): expected ok').toBe('ok');
  });

  it('expires a cached list after the TTL', async () => {
    let now = 1_000;
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    const reads = createService(client, () => now);

    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    now += 59_999;
    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(1);

    now += 2;
    const refreshed = await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(2);
    expect(refreshed).toMatchObject({ cachedAt: 61_001 });
  });

  it('bypasses a still-fresh cache entry when the caller asks for a refresh', async () => {
    let now = 1_000;
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput, 'pr.list': prListOutput },
    });
    const reads = createService(client, () => now);

    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    now += 1;
    // Well inside the 60s TTL — an ordinary repeat read would still be served
    // from the entry above, the way the TTL test right above this one shows.
    const forced = await reads.listPullRequests({
      ...repoRequest,
      filter: 'open',
      limit: 20,
      refresh: true,
    });
    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(2);
    expect(client.ids().filter((id) => id === 'repo.view')).toHaveLength(2);
    expect(forced).toMatchObject({ cachedAt: 1_001 });

    // The entry a forced read leaves behind is a normal one: the very next
    // read, unforced, is served from it rather than forcing again.
    now += 1;
    await reads.listPullRequests({ ...repoRequest, filter: 'open', limit: 20 });
    expect(client.ids().filter((id) => id === 'pr.list')).toHaveLength(2);
  });

  it('bypasses a still-fresh entry for the detail, checks and review threads on refresh', async () => {
    const client = new FakeGithubCli({
      stdout: {
        'repo.view': repoOutput,
        'pr.view': JSON.stringify({
          number: 7,
          title: 'Add the panel',
          body: '',
          url: 'https://github.example/mango/mangostudio/pull/7',
          isDraft: false,
          reviewDecision: '',
          mergeStateStatus: 'CLEAN',
          mergeable: 'MERGEABLE',
          changedFiles: 1,
          additions: 1,
          deletions: 0,
          latestReviews: [],
          labels: [],
        }),
        'pr.checks': JSON.stringify([
          { name: 'build', bucket: 'pass', state: 'SUCCESS', link: '', workflow: 'CI' },
        ]),
        'pr.review-threads': JSON.stringify({
          data: {
            repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } },
          },
        }),
      },
    });
    const reads = createService(client);
    const perPrReads = [
      ['pr.view', reads.getPullRequest],
      ['pr.checks', reads.getPullRequestChecks],
      ['pr.review-threads', reads.getReviewThreads],
    ] as const;

    for (const [command, read] of perPrReads) {
      const ran = () => client.ids().filter((id) => id === command).length;

      await read({ ...repoRequest, number: 7 });
      await read({ ...repoRequest, number: 7 });
      expect(ran(), `${command} runs after two plain reads`).toBe(1);

      await read({ ...repoRequest, number: 7, refresh: true });
      expect(ran(), `${command} runs after a refresh read`).toBe(2);
    }
  });

  it('reads checks in one round trip and summarizes them from gh’s own buckets', async () => {
    const client = new FakeGithubCli({
      stdout: {
        'repo.view': repoOutput,
        'pr.checks': JSON.stringify([
          { name: 'build', bucket: 'pass', state: 'SUCCESS', link: '', workflow: 'CI' },
          { name: 'lint', bucket: 'fail', state: 'FAILURE', link: '', workflow: 'CI' },
          { name: 'e2e', bucket: 'skipping', state: 'SKIPPED', link: '', workflow: 'CI' },
        ]),
      },
    });
    const reads = createService(client);

    const response = await reads.getPullRequestChecks({ ...repoRequest, number: 7 });

    expect(response).toMatchObject({
      state: 'ok',
      summary: { passed: 1, failed: 1, pending: 0, total: 3 },
    });
    expect(client.ids()).toEqual(['repo.view', 'pr.checks']);
  });

  it('treats gh’s own no-checks message as an empty list', async () => {
    // `gh pr checks` exits 1 with nothing on stdout when a pull request has no
    // checks — the same exit code a failing check uses, which the spec accepts —
    // but it does print the reason to stderr (confirmed against gh 2.98.0).
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput },
      respond: {
        'pr.checks': () => ({
          stdout: '',
          stderr: "no checks reported on the 'feat/x' branch",
          exitCode: 1,
        }),
      },
    });
    const reads = createService(client);

    await expect(reads.getPullRequestChecks({ ...repoRequest, number: 7 })).resolves.toMatchObject({
      state: 'ok',
      summary: { passed: 0, failed: 0, pending: 0, total: 0 },
      checks: [],
    });
  });

  it('refuses a pull request number gh could not resolve rather than reporting no checks', async () => {
    // A pull request that does not exist produces the *same* exit code and the
    // same blank stdout as one with no checks, so answering "no checks" for a
    // number nobody ever opened is a wrong answer wearing an ordinary shape.
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput },
      respond: {
        'pr.checks': () => ({
          stdout: '',
          stderr:
            'GraphQL: Could not resolve to a PullRequest with the number of 999999. (repository.pullRequest)',
          exitCode: 1,
        }),
      },
    });
    const reads = createService(client);

    await expect(reads.getPullRequestChecks({ ...repoRequest, number: 999_999 })).rejects.toThrow(
      /unreadable output/i
    );
  });

  it('refuses an unrecognized blank-output failure instead of reporting no checks', async () => {
    // Exit 1 with blank stdout is not specific to "no checks": a rate limit,
    // an expired token, or a network blip exits the same way, per `gh help
    // exit-codes`. Only gh's own no-checks message earns the empty-list
    // answer; anything else — including a blank stderr, the shape a transport
    // failure with no HTTP response can produce — must surface as a failure
    // rather than a falsely clean panel.
    const client = new FakeGithubCli({
      stdout: { 'repo.view': repoOutput },
      respond: {
        'pr.checks': () => ({
          stdout: '',
          stderr: 'HTTP 401: Bad credentials (https://api.github.com/graphql)',
          exitCode: 1,
        }),
      },
    });
    const reads = createService(client);

    await expect(reads.getPullRequestChecks({ ...repoRequest, number: 7 })).rejects.toThrow(
      /unreadable output/i
    );
  });

  it('splits owner and name for the pinned GraphQL document', async () => {
    const client = new FakeGithubCli({
      stdout: {
        'repo.view': repoOutput,
        'pr.review-threads': JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  totalCount: 1,
                  nodes: [
                    {
                      isResolved: false,
                      isOutdated: true,
                      path: 'a.ts',
                      line: null,
                      comments: {
                        totalCount: 1,
                        nodes: [{ author: { login: 'octocat' }, body: 'hi' }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      },
    });
    const reads = createService(client);

    const response = await reads.getReviewThreads({ ...repoRequest, number: 7 });

    expect(response).toMatchObject({
      state: 'ok',
      threads: [{ line: null, isOutdated: true }],
      truncated: false,
    });
    expect(client.calls.at(-1)?.params).toEqual({
      owner: 'mango',
      name: 'mangostudio',
      number: 7,
    });
  });

  it('runs the inbox outside any repository, on the runtime’s own home directory', async () => {
    // `gh search prs` and `gh auth status` both work outside a git repository,
    // so the inbox needs a machine and a directory that exists there — not a
    // workdir, and not a remote.
    const client = new FakeGithubCli({ stdout: { 'search.prs': searchOutput } });
    const reads = createService(client);

    const response = await reads.getInbox({ selection: SELECTION, limit: 20 });

    expect(response).toMatchObject({
      state: 'ok',
      cachedAt: 1_000,
      items: [{ number: 12, state: 'OPEN', repository: { nameWithOwner: 'other/repo' } }],
    });
    expect(client.ids()).toEqual(['search.prs']);
    expect(client.calls[0]?.cwd).toBe('/remote/home');
  });

  it('reports an unauthenticated inbox without reaching a repository state', async () => {
    const reads = createService(new FakeGithubCli({ authenticated: false }));
    await expect(reads.getInbox({ selection: SELECTION, limit: 20 })).resolves.toEqual({
      state: 'not-authenticated',
    });
  });
});
