import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { type GithubPrsResponse, GithubPrsResponseSchema } from '@mangostudio/shared/github';
import Value from 'typebox/value';

import { createGithubCache } from '../../../src/modules/github/application/github-cache';
import { createGithubReadService } from '../../../src/modules/github/application/github-read-service';
import { createGithubWriteService } from '../../../src/modules/github/application/github-write-service';
import { createGithubRoutes } from '../../../src/modules/github/http/github-routes';
import { insertTestChat, insertTestUser } from '../../support/factories';
import {
  configureFixtureRepository,
  initFixtureRepository,
  runFixtureGit,
} from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { FakeGithubCli } from '../../support/mocks/fake-github-cli';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const TIMEOUT_MS = 30_000;
let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

const makeFixtureDir = useFixtureDirs('github-pull-request-head');

const PR_SUMMARY = JSON.stringify({
  number: 7,
  title: 'T',
  url: 'https://github.example/acme/app/pull/7',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat',
  baseRefName: 'main',
  updatedAt: '2026-08-20T10:00:00Z',
  author: { id: 'x', is_bot: false, login: 'octocat' },
  labels: [],
  reviewDecision: '',
  statusCheckRollup: [],
});

/**
 * A clone of `acme/app` with `main` pushed, one commit on it that the remote lacks, and a `gh`
 * that answers for `nameWithOwner` and opens every pull request it is asked for.
 */
async function createClone({ nameWithOwner = 'acme/app', canMutate = true } = {}) {
  const host = await realpath(makeFixtureDir('mango-gh-head-host-'));
  const createRepository = async (name: string): Promise<string> => {
    const path = join(host, `${name}.git`);
    await mkdir(path, { recursive: true });
    await runFixtureGit(path, ['init', '--bare', '-b', 'main']);
    return path;
  };
  const origin = await createRepository('acme/app');
  const workdir = await realpath(makeFixtureDir('mango-gh-head-clone-'));
  const git = (...args: string[]) => runFixtureGit(workdir, args);
  await initFixtureRepository(workdir, { branch: 'main' });
  await git('commit', '--allow-empty', '-m', 'base');
  await git('remote', 'add', 'origin', origin);
  await git('push', '-u', 'origin', 'main');
  await git('commit', '--allow-empty', '-m', 'unreviewed work');

  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const gh = new FakeGithubCli({
    canMutate,
    stdout: {
      'repo.view': JSON.stringify({
        nameWithOwner,
        defaultBranchRef: { name: 'main' },
        url: `https://github.example/${nameWithOwner}`,
      }),
      'pr.list': '[]',
      'pr.create': 'https://github.example/acme/app/pull/7\n',
      'pr.view-summary': PR_SUMMARY,
    },
  });
  const cache = createGithubCache();
  const routes = createGithubRoutes({
    reads: createGithubReadService({ client: gh, cache }),
    writes: createGithubWriteService({
      client: gh,
      cache,
      pullRequestTemplate: () => Promise.resolve(''),
      publish: () => Promise.resolve(),
    }),
  });
  const { app, restore } = createAuthenticatedApiTestApp(user, routes);
  restoreAuth = restore;

  const create = async (base?: string) => {
    const body = { chatId: chat.id, title: 'T', push: true, ...(base && { base }) };
    const response = await app.handle(jsonRequest('/github/pr', 'POST', body));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const list = async (): Promise<Extract<GithubPrsResponse, { state: 'ok' }>> => {
    const url = `http://localhost/github/prs?chatId=${chat.id}`;
    const response = (await (await app.handle(new Request(url))).json()) as GithubPrsResponse;
    expect(Value.Check(GithubPrsResponseSchema, response)).toBe(true);
    if (response.state !== 'ok')
      throw new Error(`expected state: ok | received: ${response.state}`);
    return response;
  };
  /** The subject at the tip of a branch of a bare repository; empty without the branch. */
  const subjectOf = (repository: string, branch: string) =>
    runFixtureGit(repository, [
      'for-each-ref',
      '--format=%(contents:subject)',
      `refs/heads/${branch}`,
    ]);
  const created = () => gh.ids().includes('pr.create');
  return { origin, workdir, git, createRepository, create, list, subjectOf, created };
}

const refusedFor = (reason: string) => ({
  status: 409,
  body: { code: 'GITHUB_WRITE_FAILED', details: { operation: 'create', reason } },
});

describe('The head of a new pull request', () => {
  it.skipIf(!hasGit)(
    'pushes nothing from the branch that pull requests merge into',
    async () => {
      const clone = await createClone();
      expect((await clone.list()).checkedOutBaseBranch).toBe('main');

      const refused = await clone.create();

      expect(await clone.subjectOf(clone.origin, 'main')).toBe('base');
      expect(refused).toMatchObject(refusedFor('head-is-base'));
      expect(clone.created()).toBe(false);
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'follows a branch switch without waiting for the cached list',
    async () => {
      const clone = await createClone();
      await clone.list();
      await clone.git('checkout', '-b', 'feat');
      expect(await clone.list()).not.toHaveProperty('checkedOutBaseBranch');
      await clone.git('checkout', '--detach');
      expect(await clone.list()).not.toHaveProperty('checkedOutBaseBranch');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'pushes a branch of its own and opens the pull request',
    async () => {
      const clone = await createClone();
      await clone.git('checkout', '-b', 'feat');

      expect(await clone.create()).toMatchObject({ status: 200, body: { state: 'ok' } });

      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('unreviewed work');
      expect(await clone.subjectOf(clone.origin, 'main')).toBe('base');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'compares with the chosen base, not only with the default branch',
    async () => {
      const clone = await createClone();
      await clone.git('checkout', '-b', 'develop');

      expect(await clone.create('develop')).toMatchObject(refusedFor('head-is-base'));
      expect(await clone.subjectOf(clone.origin, 'develop')).toBe('');

      expect((await clone.create('main')).status).toBe(200);
      expect(await clone.subjectOf(clone.origin, 'develop')).toBe('unreviewed work');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'recognises the base under another local name',
    async () => {
      const clone = await createClone();
      await clone.git('checkout', '-b', 'work');
      await clone.git('branch', '--set-upstream-to=origin/main');
      await clone.git('config', 'push.default', 'upstream');
      expect((await clone.list()).checkedOutBaseBranch).toBe('work');

      expect(await clone.create()).toMatchObject(refusedFor('head-is-base'));

      expect(await clone.subjectOf(clone.origin, 'main')).toBe('base');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'recognises the base of a repository that was renamed on GitHub',
    async () => {
      const clone = await createClone({ nameWithOwner: 'acme/renamed-app' });

      expect(await clone.create()).toMatchObject(refusedFor('head-is-base'));

      expect(await clone.subjectOf(clone.origin, 'main')).toBe('base');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'opens a pull request from main of a fork into main of its parent',
    async () => {
      const clone = await createClone();
      const fork = await clone.createRepository('contributor/app');
      await clone.git('remote', 'rename', 'origin', 'upstream');
      await clone.git('remote', 'add', 'origin', fork);
      await clone.git('push', '-u', 'origin', 'main~1:refs/heads/main');
      await clone.git('config', 'branch.main.remote', 'origin');
      expect(await clone.list()).not.toHaveProperty('checkedOutBaseBranch');

      expect((await clone.create()).status).toBe(200);

      expect(await clone.subjectOf(fork, 'main')).toBe('unreviewed work');
      expect(await clone.subjectOf(clone.origin, 'main')).toBe('base');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'pushes no branch without commits of its own',
    async () => {
      const clone = await createClone();
      await clone.git('checkout', '-b', 'empty', 'origin/main', '--no-track');

      expect(await clone.create()).toMatchObject(refusedFor('no-commits'));

      expect(await clone.subjectOf(clone.origin, 'empty')).toBe('');
      expect(clone.created()).toBe(false);
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'pushes nothing where GitHub writes are turned off',
    async () => {
      const clone = await createClone({ canMutate: false });
      await clone.git('checkout', '-b', 'feat');

      expect(await clone.create()).toMatchObject({
        status: 403,
        body: { code: 'PERMISSION_DENIED' },
      });

      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'reports a refused push as a push and asks for no pull request',
    async () => {
      const clone = await createClone();
      await clone.git('checkout', '-b', 'feat');
      await clone.git('push', '-u', 'origin', 'feat');
      const peer = join(await realpath(makeFixtureDir('mango-gh-head-peer-')), 'peer');
      await runFixtureGit(clone.origin, ['clone', '--branch', 'feat', clone.origin, peer]);
      await configureFixtureRepository(peer);
      await runFixtureGit(peer, ['commit', '--allow-empty', '-m', 'peer work']);
      await runFixtureGit(peer, ['push']);
      await clone.git('commit', '--allow-empty', '-m', 'more work');

      expect(await clone.create()).toMatchObject({
        status: 409,
        body: { code: 'HISTORY_DIVERGED', details: { step: 'push' } },
      });

      expect(clone.created()).toBe(false);
    },
    TIMEOUT_MS
  );
});
