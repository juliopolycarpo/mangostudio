import { afterEach, describe, expect, it } from 'bun:test';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type GitPushResponse,
  GitPushResponseSchema,
  type GitRepoState,
} from '@mangostudio/shared/git';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { insertTestChat, insertTestUser } from '../../support/factories';
import {
  configureFixtureRepository,
  initFixtureRepository,
  runFixtureGit,
} from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const TIMEOUT_MS = 30_000;
let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

const makeFixtureDir = useFixtureDirs('git-push-target');

async function createBareRemote(name: string): Promise<string> {
  const path = await realpath(makeFixtureDir(`mango-git-push-${name}-`));
  await runFixtureGit(path, ['init', '--bare', '-b', 'main']);
  return path;
}

/**
 * A clone of `origin` on a new branch `feat` with one commit of its own, and a
 * second repository, `fork`, that the clone does not know yet.
 */
async function createForkedClone() {
  const origin = await createBareRemote('origin');
  const fork = await createBareRemote('fork');
  const workdir = await realpath(makeFixtureDir('mango-git-push-clone-'));
  const git = (...args: string[]) => runFixtureGit(workdir, args);
  await initFixtureRepository(workdir, { branch: 'main' });
  await git('commit', '--allow-empty', '-m', 'base');
  await git('remote', 'add', 'origin', origin);
  await git('push', '-u', 'origin', 'main');
  await git('checkout', '-b', 'feat');
  await git('commit', '--allow-empty', '-m', 'work');

  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const { app, restore } = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = restore;

  const push = async (force?: string) => {
    const body = { chatId: chat.id, ...(force && { force }) };
    const response = await app.handle(jsonRequest('/git/push', 'POST', body));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const branchState = async () => {
    const url = `http://localhost/git/state?chatId=${chat.id}`;
    const state = (await (await app.handle(new Request(url))).json()) as GitRepoState;
    if (state.state !== 'repo') throw new Error(`expected state: repo | received: ${state.state}`);
    return state.status.branch;
  };
  /** The subject at the tip of a branch of a bare repository; empty without the branch. */
  const subjectOf = (repository: string, branch: string) =>
    runFixtureGit(repository, [
      'for-each-ref',
      '--format=%(contents:subject)',
      `refs/heads/${branch}`,
    ]);
  const branchSettings = async () => {
    const entries = (await git('config', '--local', '--list')).split('\n');
    return entries.filter((entry) => entry.startsWith('branch.feat.')).sort();
  };
  return { origin, fork, git, user, push, branchState, subjectOf, branchSettings };
}

type ForkedClone = Awaited<ReturnType<typeof createForkedClone>>;

/** What `gh pr checkout` writes for a fork that is not a remote of the clone. */
async function configureLikeGhPrCheckout({ git, fork }: ForkedClone): Promise<string> {
  await git('config', 'branch.feat.remote', fork);
  await git('config', 'branch.feat.pushRemote', fork);
  await git('config', 'branch.feat.merge', 'refs/heads/feat');
  return fork;
}

async function trackOriginMain({ git, fork }: ForkedClone): Promise<void> {
  await git('remote', 'add', 'fork', fork);
  await git('branch', '--set-upstream-to=origin/main');
}

/** Setups whose branch already has tracking settings, with the remote each one pushes to. */
const TRACKED_SETUPS: ReadonlyArray<
  readonly [name: string, configure: (clone: ForkedClone) => Promise<string>]
> = [
  ['a fork checked out by `gh pr checkout`', configureLikeGhPrCheckout],
  [
    'remote.pushDefault',
    async (clone) => {
      await trackOriginMain(clone);
      await clone.git('config', 'remote.pushDefault', 'fork');
      return 'fork';
    },
  ],
  [
    'branch.<name>.pushRemote',
    async (clone) => {
      await trackOriginMain(clone);
      await clone.git('config', 'branch.feat.pushRemote', 'fork');
      return 'fork';
    },
  ],
];

describe('Git push target', () => {
  it.skipIf(!hasGit).each(TRACKED_SETUPS)(
    'pushes where Git does and keeps the tracking settings: %s',
    async (_name, configure) => {
      const clone = await createForkedClone();
      const remote = await configure(clone);
      const settings = await clone.branchSettings();
      const { pushTarget } = await clone.branchState();

      const pushed = await clone.push();

      expect(await clone.subjectOf(clone.fork, 'feat'), '(fork): expected the pushed commit').toBe(
        'work'
      );
      expect(await clone.subjectOf(clone.origin, 'feat'), '(origin): expected no branch').toBe('');
      expect(await clone.branchSettings()).toEqual(settings);
      expect(pushTarget).toEqual({ remote, unpushed: null });
      expect(pushed.status).toBe(200);
      expect(Value.Check(GitPushResponseSchema, pushed.body)).toBe(true);
      expect((pushed.body as GitPushResponse).pushedTo).toBe(remote);
      const row = await getDb()
        .selectFrom('activity_events')
        .select('payloadJson')
        .where('userId', '=', clone.user.id)
        .where('kind', '=', 'branch_pushed')
        .executeTakeFirstOrThrow();
      expect(JSON.parse(row.payloadJson ?? '{}')).toEqual({ branch: 'feat', remote });
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit).each(TRACKED_SETUPS)(
    'leases the branch that is really pushed after an amend: %s',
    async (_name, configure) => {
      const clone = await createForkedClone();
      await configure(clone);
      // The same branch name on the other repository must stay out of it.
      await clone.git('push', 'origin', 'main:refs/heads/feat');
      await clone.git('push', clone.fork, 'feat');
      await clone.git('fetch', '--all');
      const seen = await clone.git('rev-parse', 'HEAD');
      await clone.git('commit', '--amend', '--allow-empty', '-m', 'work, reworded');

      const refused = await clone.push();
      expect(refused).toMatchObject({
        status: 409,
        body: { code: 'HISTORY_DIVERGED', details: { tip: seen } },
      });
      const forced = await clone.push(seen);

      expect(forced.status).toBe(200);
      expect(await clone.subjectOf(clone.fork, 'feat')).toBe('work, reworded');
      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('base');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'offers no commit to replace when the fork has one this clone has never seen',
    async () => {
      const clone = await createForkedClone();
      await configureLikeGhPrCheckout(clone);
      await clone.git('push', clone.fork, 'feat');
      const peer = join(await realpath(makeFixtureDir('mango-git-push-peer-')), 'peer');
      await runFixtureGit(clone.fork, ['clone', '--branch', 'feat', clone.fork, peer]);
      await configureFixtureRepository(peer);
      await runFixtureGit(peer, ['commit', '--allow-empty', '-m', 'peer work']);
      await runFixtureGit(peer, ['push']);
      await clone.git('commit', '--amend', '--allow-empty', '-m', 'work, reworded');

      const refused = await clone.push();

      expect(refused).toMatchObject({ status: 409, body: { code: 'HISTORY_DIVERGED' } });
      expect((refused.body as { details?: { tip?: string } }).details?.tip).toBeUndefined();
      expect(await clone.subjectOf(clone.fork, 'feat')).toBe('peer work');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'publishes a new branch to remote.pushDefault and tracks it there',
    async () => {
      const clone = await createForkedClone();
      await clone.git('remote', 'add', 'fork', clone.fork);
      await clone.git('config', 'remote.pushDefault', 'fork');

      const pushed = await clone.push();

      expect(await clone.subjectOf(clone.fork, 'feat'), '(fork): expected the pushed commit').toBe(
        'work'
      );
      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('');
      expect(pushed).toMatchObject({
        status: 200,
        body: { pushedTo: 'fork', status: { branch: { upstream: 'fork/feat', ahead: 0 } } },
      });
      expect(await clone.branchState()).not.toHaveProperty('pushTarget');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'keeps branch.<name>.remote when only the push goes elsewhere',
    async () => {
      const clone = await createForkedClone();
      await clone.git('remote', 'add', 'fork', clone.fork);
      await clone.git('config', 'branch.feat.remote', 'origin');
      await clone.git('config', 'branch.feat.pushRemote', 'fork');
      const settings = await clone.branchSettings();

      expect((await clone.push()).status).toBe(200);

      expect(await clone.subjectOf(clone.fork, 'feat')).toBe('work');
      expect(await clone.branchSettings()).toEqual(settings);
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'counts what the push target lacks, not what the upstream lacks',
    async () => {
      const clone = await createForkedClone();
      await trackOriginMain(clone);
      await clone.git('config', 'remote.pushDefault', 'fork');
      await clone.push();
      expect(await clone.branchState()).toMatchObject({
        upstream: 'origin/main',
        ahead: 1,
        pushTarget: { remote: 'fork', unpushed: 0 },
      });

      await clone.git('commit', '--allow-empty', '-m', 'more work');

      expect(await clone.branchState()).toMatchObject({
        ahead: 2,
        pushTarget: { remote: 'fork', unpushed: 1 },
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'says nothing about the target of an ordinary push to origin',
    async () => {
      const clone = await createForkedClone();
      expect(await clone.branchState()).not.toHaveProperty('pushTarget');
      const published = await clone.push();
      expect(published.status).toBe(200);
      expect(published.body).not.toHaveProperty('pushedTo');
      expect(await clone.branchState()).toEqual({
        name: 'feat',
        upstream: 'origin/feat',
        ahead: 0,
        behind: 0,
      });
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'reports an upstream that was deleted and publishes the branch again',
    async () => {
      const clone = await createForkedClone();
      await clone.push();
      await runFixtureGit(clone.origin, ['branch', '-D', 'feat']);
      await clone.git('fetch', '--prune');
      await clone.git('commit', '--allow-empty', '-m', 'after the merge');
      expect(await clone.branchState()).toEqual({
        name: 'feat',
        upstream: 'origin/feat',
        upstreamGone: true,
        ahead: 0,
        behind: 0,
      });

      expect((await clone.push()).status).toBe(200);

      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('after the merge');
      expect(await clone.branchState()).not.toHaveProperty('upstreamGone');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'pushes every matching branch where push.default says so',
    async () => {
      const clone = await createForkedClone();
      await clone.push();
      await clone.git('commit', '--allow-empty', '-m', 'more work');
      await clone.git('branch', '-f', 'main', 'feat~1');
      await clone.git('config', 'push.default', 'matching');

      expect((await clone.push()).status).toBe(200);

      expect(await clone.subjectOf(clone.origin, 'feat')).toBe('more work');
      expect(await clone.subjectOf(clone.origin, 'main'), '(main): expected a push').toBe('work');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'never shows the login in the URL of a push target',
    async () => {
      const clone = await createForkedClone();
      await clone.git('config', 'branch.feat.pushRemote', 'https://me:PRIVATE@git.test/fork.git');

      const { pushTarget } = await clone.branchState();

      expect(pushTarget?.remote).toBe('https://[key]@git.test/fork.git');
    },
    TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'asks for a remote in a repository that has none',
    async () => {
      const clone = await createForkedClone();
      await clone.git('remote', 'remove', 'origin');

      expect(await clone.push()).toMatchObject({
        status: 409,
        body: { code: 'CONFLICT', error: 'Add a Git remote before pushing.' },
      });
    },
    TIMEOUT_MS
  );
});
