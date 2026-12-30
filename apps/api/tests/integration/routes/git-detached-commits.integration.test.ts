import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { createGithubCache } from '../../../src/modules/github/application/github-cache';
import { createGithubWriteService } from '../../../src/modules/github/application/github-write-service';
import { createGithubRoutes } from '../../../src/modules/github/http/github-routes';
import { insertTestChat, insertTestUser } from '../../support/factories';
import { initFixtureRepository, runFixtureGit } from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { FakeGithubCli } from '../../support/mocks/fake-github-cli';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const makeFixtureDir = useFixtureDirs('git-detached-commits');
let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

/** A repository on `main`, with a branch `next` that exists only on the remote `origin`. */
async function createRepo(): Promise<string> {
  const workdir = join(await realpath(makeFixtureDir()), 'main');
  await initFixtureRepository(workdir, { branch: 'main', files: { 'tracked.txt': 'initial\n' } });
  await runFixtureGit(workdir, ['remote', 'add', 'origin', 'https://remote.test/repo.git']);
  await runFixtureGit(workdir, ['update-ref', 'refs/remotes/origin/next', 'HEAD']);
  return workdir;
}

/** Commits on a detached HEAD, as an agent or a terminal does, and returns the commit. */
async function commitDetached(workdir: string, subject = 'detached work'): Promise<string> {
  await runFixtureGit(workdir, ['checkout', '--detach']);
  await writeFile(join(workdir, 'detached.txt'), `${subject}\n`);
  await runFixtureGit(workdir, ['add', 'detached.txt']);
  await runFixtureGit(workdir, ['commit', '-m', subject]);
  return await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
}

/** What a real `gh pr checkout` does to the checkout: move HEAD to the pull request's branch. */
function fakeGh(workdir: string): FakeGithubCli {
  return new FakeGithubCli({
    stdout: {
      'repo.view': JSON.stringify({
        nameWithOwner: 'mango/mangostudio',
        defaultBranchRef: { name: 'main' },
        url: 'https://github.example/mango/mangostudio',
      }),
      'pr.view-summary': JSON.stringify({
        number: 7,
        title: 'Next',
        url: 'https://github.example/mango/mangostudio/pull/7',
        state: 'OPEN',
        isDraft: false,
        headRefName: 'next',
        baseRefName: 'main',
        updatedAt: '2026-08-20T10:00:00Z',
        author: { login: 'octocat' },
        labels: [],
        reviewDecision: '',
        statusCheckRollup: [],
      }),
    },
    respond: {
      'pr.checkout': async () => {
        await runFixtureGit(workdir, ['checkout', '-B', 'next', 'refs/remotes/origin/next']);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
  });
}

async function createFixture(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const githubRoutes = createGithubRoutes({
    writes: createGithubWriteService({
      client: fakeGh(workdir),
      cache: createGithubCache(),
      publish: () => Promise.resolve(),
    }),
  });
  const { app, restore } = createAuthenticatedApiTestApp(user, gitRoutes, githubRoutes);
  restoreAuth = restore;
  const send = (method: 'POST' | 'DELETE', path: string, body: object) =>
    app.handle(jsonRequest(path, method, { chatId: chat.id, ...body }));
  return { send };
}

/** Every route that moves the chat's HEAD to another branch. */
const SWITCHES = [
  { name: 'a branch switch', path: '/git/branches/switch', body: { name: 'main' }, to: 'main' },
  {
    name: 'a remote branch checkout',
    path: '/git/branches/checkout-remote',
    body: { remoteRef: 'origin/next' },
    to: 'next',
  },
  { name: 'a pull request checkout', path: '/github/pr/checkout', body: { number: 7 }, to: 'next' },
];

describe.skipIf(!hasGit)('commits on a detached HEAD', () => {
  it.each(SWITCHES)('stops $name that would lose them', async ({ path, body, to }) => {
    const workdir = await createRepo();
    const tip = await commitDetached(workdir);
    const { send } = await createFixture(workdir);

    const refused = await send('POST', path, body);

    expect(await refused.json()).toMatchObject({ code: 'DETACHED_COMMITS', details: { tip } });
    expect(refused.status).toBe(409);
    expect(await runFixtureGit(workdir, ['rev-parse', 'HEAD'])).toBe(tip);

    // A commit made since the question was asked is one the person has not seen.
    const newer = await commitDetached(workdir, 'more detached work');
    const stale = await send('POST', path, { ...body, abandonCommit: tip });
    expect(await stale.json()).toMatchObject({
      code: 'DETACHED_COMMITS',
      details: { tip: newer },
    });

    const abandoned = await send('POST', path, { ...body, abandonCommit: newer });
    expect(abandoned.status).toBe(200);
    expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe(to);
  });

  it.each(SWITCHES)('lets $name go on once a branch has them', async ({ path, body, to }) => {
    const workdir = await createRepo();
    const tip = await commitDetached(workdir);
    const { send } = await createFixture(workdir);

    const created = await send('POST', '/git/branches', { name: 'kept', at: tip });
    expect(created.status).toBe(200);
    // HEAD stays detached: only the step the person asked for moves it.
    expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe('');

    const response = await send('POST', path, body);
    expect(response.status).toBe(200);
    expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe(to);
    expect(await runFixtureGit(workdir, ['rev-parse', 'refs/heads/kept'])).toBe(tip);
  });

  it.each(SWITCHES)('stops $name during a rebase, before asking', async ({ path, body }) => {
    const workdir = await createRepo();
    // Stops with HEAD detached on a commit that no branch has.
    await expect(
      runFixtureGit(workdir, ['rebase', '--root', '--force-rebase', '--exec', 'false'])
    ).rejects.toThrow('expected exit 0');
    const { send } = await createFixture(workdir);

    const refused = await send('POST', path, body);

    expect(await refused.json()).toMatchObject({
      code: 'GIT_OPERATION_UNFINISHED',
      details: { operation: 'rebase' },
    });
    expect(refused.status).toBe(409);
  });

  it.each(['refs/tags/kept', 'refs/remotes/origin/kept'])(
    'does not ask when %s has them',
    async (ref) => {
      const workdir = await createRepo();
      await runFixtureGit(workdir, ['update-ref', ref, await commitDetached(workdir)]);
      const { send } = await createFixture(workdir);

      const response = await send('POST', '/git/branches/switch', { name: 'main' });

      expect(response.status).toBe(200);
    }
  );

  it('stops the removal of the worktree that has them, also with force', async () => {
    const workdir = await createRepo();
    const worktree = join(workdir, '..', 'detached');
    await runFixtureGit(workdir, ['worktree', 'add', '--detach', worktree]);
    const tip = await commitDetached(worktree);
    const { send } = await createFixture(workdir);
    const removal = { path: worktree, head: tip };

    for (const force of [false, true]) {
      const refused = await send('DELETE', '/git/worktrees', { ...removal, force });
      expect(await refused.json()).toMatchObject({ code: 'DETACHED_COMMITS', details: { tip } });
      expect(refused.status).toBe(409);
      expect(existsSync(worktree)).toBe(true);
    }

    const abandoned = await send('DELETE', '/git/worktrees', { ...removal, abandonCommit: tip });
    expect(abandoned.status).toBe(200);
    expect(existsSync(worktree)).toBe(false);
  });

  it('removes a detached worktree without asking when a branch has its commit', async () => {
    const workdir = await createRepo();
    const worktree = join(workdir, '..', 'detached');
    await runFixtureGit(workdir, ['worktree', 'add', '--detach', worktree]);
    const head = await runFixtureGit(worktree, ['rev-parse', 'HEAD']);
    const { send } = await createFixture(workdir);

    const response = await send('DELETE', '/git/worktrees', { path: worktree, head });

    expect(response.status).toBe(200);
    expect(existsSync(worktree)).toBe(false);
  });
});
