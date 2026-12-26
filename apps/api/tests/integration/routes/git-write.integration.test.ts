import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import {
  type CommitResponse,
  CommitResponseSchema,
  type GitStatus,
  GitStatusSchema,
  type StashListResponse,
  StashListResponseSchema,
} from '@mangostudio/shared/git';
import {
  GIT_SCOPES,
  type GitScope,
  gitTopic,
  type GitWriteOperation,
  gitWriteScopes,
  type RealtimeInvalidateEvent,
} from '@mangostudio/shared/realtime';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { updateAppSettings } from '../../../src/modules/app-settings/application/app-settings-service';
import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../src/services/realtime/realtime-bus';
import { insertTestChat, insertTestUser } from '../../support/factories';
import { asGitPath } from '../../support/git-path';
import {
  addFixtureSubmodule,
  initFixtureRepository,
  runFixtureGit,
} from '../../support/git-repository';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { interleaveGit } from '../../support/interleaved-git';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const UNKNOWN_STASH = '0'.repeat(40);
const hasGit = Bun.which('git') !== null;
let restoreAuth: (() => void) | null = null;

const EXPECTED_WRITE_SCOPES = {
  init: GIT_SCOPES,
  stage: ['state', 'diffs'],
  unstage: ['state', 'diffs'],
  discard: ['state', 'diffs'],
  commit: ['state', 'history', 'commits', 'branches', 'diffs', 'github'],
  stashSave: ['state', 'stashes', 'diffs'],
  stashPop: ['state', 'stashes', 'diffs'],
  stashApply: ['state', 'stashes', 'diffs'],
  stashDrop: ['stashes'],
  createBranch: ['state', 'branches'],
  deleteBranch: ['branches'],
  renameBranch: ['state', 'branches', 'github'],
  switchBranch: ['state', 'branches', 'history', 'diffs', 'github'],
  checkoutRemote: ['state', 'branches', 'history', 'diffs', 'github'],
  fetch: ['state', 'branches', 'github'],
  pull: ['state', 'branches', 'history', 'commits', 'diffs', 'github'],
  push: ['state', 'branches', 'github'],
  worktreeAdd: ['branches'],
  worktreeRemove: ['branches'],
} as const satisfies Record<GitWriteOperation, readonly GitScope[]>;

async function createTempRepo(): Promise<string> {
  const path = await realpath(makeFixtureDir());
  await initFixtureRepository(path);
  return path;
}

async function createRouteFixture(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  return { app: authenticated.app, chatId: chat.id, user };
}

function sendJson(
  app: ReturnType<typeof createAuthenticatedApiTestApp>['app'],
  method: 'POST' | 'DELETE',
  path: string,
  body: unknown
) {
  return app.handle(jsonRequest(path, method, body));
}

function postJson(
  app: ReturnType<typeof createAuthenticatedApiTestApp>['app'],
  path: string,
  body: unknown
) {
  return sendJson(app, 'POST', path, body);
}

function deleteJson(
  app: ReturnType<typeof createAuthenticatedApiTestApp>['app'],
  path: string,
  body: unknown
) {
  return sendJson(app, 'DELETE', path, body);
}

function getStashes(app: ReturnType<typeof createAuthenticatedApiTestApp>['app'], chatId: string) {
  const url = new URL('http://localhost/git/stashes');
  url.searchParams.set('chatId', chatId);
  return app.handle(new Request(url.toString()));
}

async function listStashes(
  app: ReturnType<typeof createAuthenticatedApiTestApp>['app'],
  chatId: string
) {
  return ((await (await getStashes(app, chatId)).json()) as StashListResponse).stashes;
}

/** The commit of the top stash entry, which every stash action names. */
function topStash(workdir: string): Promise<string> {
  return runFixtureGit(workdir, ['rev-parse', 'refs/stash']);
}

/** What a terminal does while the panel is open: change the file and stash it. */
async function stashFromTerminal(workdir: string, message: string): Promise<string> {
  await writeFile(join(workdir, 'tracked.txt'), `${message}\n`);
  await runFixtureGit(workdir, ['stash', 'push', '-m', message]);
  return await topStash(workdir);
}

function getBranches(app: ReturnType<typeof createAuthenticatedApiTestApp>['app'], chatId: string) {
  const url = new URL('http://localhost/git/branches');
  url.searchParams.set('chatId', chatId);
  return app.handle(new Request(url.toString()));
}

/**
 * A repo with one commit on `main`. `withRemote` also gives it a bare `origin`
 * that holds `main` and a `feat/remote-only` branch the repo has no local copy
 * of; only the remote group needs it, so the others skip the extra fixture
 * subprocesses.
 */
async function createWriteScopeRepo({ withRemote }: { withRemote: boolean }): Promise<string> {
  const workdir = await createTempRepo();
  await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
  await runFixtureGit(workdir, ['add', 'tracked.txt']);
  await runFixtureGit(workdir, ['commit', '-m', 'initial']);
  await runFixtureGit(workdir, ['branch', '-M', 'main']);
  if (!withRemote) return workdir;

  const remote = await realpath(makeFixtureDir('mango-git-realtime-remote-'));
  await runFixtureGit(remote, ['init', '--bare', '--initial-branch=main']);
  await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);
  await runFixtureGit(workdir, ['push', '-u', 'origin', 'main']);
  await runFixtureGit(workdir, ['switch', '-c', 'feat/remote-only']);
  await runFixtureGit(workdir, ['push', '-u', 'origin', 'feat/remote-only']);
  await runFixtureGit(workdir, ['switch', 'main']);
  await runFixtureGit(workdir, ['branch', '-D', 'feat/remote-only']);
  return workdir;
}

/**
 * Subscribes to the chat's realtime topic and returns an assertion that one
 * mutation publishes exactly one invalidation carrying that operation's scopes.
 */
async function createWriteScopeObserver(workdir: string) {
  const { app, chatId, user } = await createRouteFixture(workdir);
  const bus = createRealtimeBus();
  const events: RealtimeInvalidateEvent[] = [];
  bus.subscribe(user.id, (event) => events.push(event));
  setRealtimeBusForTests(bus);

  const expectInvalidation = async (
    responsePromise: Promise<Response>,
    operation: Exclude<GitWriteOperation, 'init' | 'stage' | 'unstage'>
  ): Promise<Response> => {
    const gitEventsBefore = events.filter((event) => event.topic === gitTopic(chatId)).length;
    const response = await responsePromise;
    expect(response.status, operation).toBe(200);
    expect(
      events.filter((event) => event.topic === gitTopic(chatId)).slice(gitEventsBefore),
      operation
    ).toEqual([
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: [...EXPECTED_WRITE_SCOPES[operation]],
      },
    ]);
    return response;
  };

  return { app, chatId, expectInvalidation };
}

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  setRealtimeBusForTests(undefined);
});

const makeFixtureDir = useFixtureDirs('git-write');

describe('Git write routes', () => {
  it('keeps every write operation on the canonical Git scope vocabulary', () => {
    expect(gitWriteScopes).toEqual(EXPECTED_WRITE_SCOPES);
    expect(new Set(Object.values(gitWriteScopes).flat())).toEqual(new Set(GIT_SCOPES));
  });

  it.skipIf(!hasGit)('publishes no invalidation when a write fails', async () => {
    const workdir = await createWriteScopeRepo({ withRemote: false });
    const { app, chatId, user } = await createRouteFixture(workdir);
    const bus = createRealtimeBus();
    const events: RealtimeInvalidateEvent[] = [];
    bus.subscribe(user.id, (event) => events.push(event));
    setRealtimeBusForTests(bus);

    const refused = await postJson(app, '/git/branches/switch', { chatId, name: 'missing' });

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: 'Switching branches failed.' });
    expect(events.filter((event) => event.topic === gitTopic(chatId))).toEqual([]);
  });

  it.skipIf(!hasGit)('stages and unstages explicit paths or the complete index', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await writeFile(join(workdir, 'tracked.txt'), 'changed\n');
    await writeFile(join(workdir, 'untracked.txt'), 'new\n');
    const { app, chatId, user } = await createRouteFixture(workdir);
    const bus = createRealtimeBus();
    const events: RealtimeInvalidateEvent[] = [];
    bus.subscribe(user.id, (event) => events.push(event));
    setRealtimeBusForTests(bus);

    const stagedPath = await postJson(app, '/git/stage', {
      chatId,
      paths: ['tracked.txt'],
    });
    const stagedPathPayload = (await stagedPath.json()) as GitStatus;
    expect(stagedPath.status).toBe(200);
    expect(Value.Check(GitStatusSchema, stagedPathPayload)).toBe(true);
    expect(stagedPathPayload.staged).toContainEqual({ path: 'tracked.txt', status: 'modified' });
    expect(stagedPathPayload.untracked).toContainEqual({
      path: 'untracked.txt',
      status: 'untracked',
    });

    const stagedAll = await postJson(app, '/git/stage', { chatId, all: true });
    const stagedAllPayload = (await stagedAll.json()) as GitStatus;
    expect(stagedAll.status).toBe(200);
    expect(stagedAllPayload.staged).toContainEqual({ path: 'untracked.txt', status: 'added' });

    const unstagedPath = await postJson(app, '/git/unstage', {
      chatId,
      paths: ['tracked.txt'],
    });
    const unstagedPathPayload = (await unstagedPath.json()) as GitStatus;
    expect(unstagedPath.status).toBe(200);
    expect(unstagedPathPayload.unstaged).toContainEqual({
      path: 'tracked.txt',
      status: 'modified',
    });

    const unstagedAll = await postJson(app, '/git/unstage', { chatId, all: true });
    const unstagedAllPayload = (await unstagedAll.json()) as GitStatus;
    expect(unstagedAll.status).toBe(200);
    expect(unstagedAllPayload.staged).toEqual([]);
    expect(unstagedAllPayload.untracked).toContainEqual({
      path: 'untracked.txt',
      status: 'untracked',
    });
    expect(events.filter((event) => event.topic === gitTopic(chatId))).toEqual([
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs'],
      },
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs'],
      },
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs'],
      },
      {
        type: 'invalidate',
        topic: gitTopic(chatId),
        scopes: ['state', 'diffs'],
      },
    ]);
  });

  // The write surface is split by concern so each case stays a handful of Git
  // subprocesses, and a failure names the group instead of one 20-step walk.
  it.skipIf(!hasGit)(
    'publishes the expected chat-scoped event after every worktree mutation',
    async () => {
      const workdir = await createWriteScopeRepo({ withRemote: false });
      const { app, chatId, expectInvalidation } = await createWriteScopeObserver(workdir);

      await writeFile(join(workdir, 'tracked.txt'), 'discard me\n');
      await expectInvalidation(
        postJson(app, '/git/discard', {
          chatId,
          paths: ['tracked.txt'],
          mode: 'tracked',
        }),
        'discard'
      );

      await writeFile(join(workdir, 'tracked.txt'), 'committed\n');
      await postJson(app, '/git/stage', { chatId, all: true });
      await expectInvalidation(
        postJson(app, '/git/commit', { chatId, title: 'realtime commit' }),
        'commit'
      );

      await writeFile(join(workdir, 'tracked.txt'), 'stashed\n');
      await expectInvalidation(postJson(app, '/git/stash', { chatId }), 'stashSave');
      await expectInvalidation(
        postJson(app, '/git/stash/apply', { chatId, hash: await topStash(workdir) }),
        'stashApply'
      );
      await postJson(app, '/git/discard', {
        chatId,
        paths: ['tracked.txt'],
        mode: 'tracked',
      });
      await expectInvalidation(
        postJson(app, '/git/stash/pop', { chatId, hash: await topStash(workdir) }),
        'stashPop'
      );
      await postJson(app, '/git/discard', {
        chatId,
        paths: ['tracked.txt'],
        mode: 'tracked',
      });

      await writeFile(join(workdir, 'tracked.txt'), 'drop this stash\n');
      await postJson(app, '/git/stash', { chatId });
      await expectInvalidation(
        postJson(app, '/git/stash/drop', { chatId, hash: await topStash(workdir) }),
        'stashDrop'
      );
    }
  );

  it.skipIf(!hasGit)(
    'publishes the expected chat-scoped event after every branch mutation',
    async () => {
      const workdir = await createWriteScopeRepo({ withRemote: false });
      const { app, chatId, expectInvalidation } = await createWriteScopeObserver(workdir);

      await expectInvalidation(
        postJson(app, '/git/branches', { chatId, name: 'feat/realtime' }),
        'createBranch'
      );
      await expectInvalidation(
        postJson(app, '/git/branches/rename', {
          chatId,
          name: 'feat/realtime',
          newName: 'feat/live',
        }),
        'renameBranch'
      );
      await expectInvalidation(
        postJson(app, '/git/branches/switch', { chatId, name: 'main' }),
        'switchBranch'
      );
      await expectInvalidation(
        deleteJson(app, '/git/branches', { chatId, name: 'feat/live' }),
        'deleteBranch'
      );
    }
  );

  it.skipIf(!hasGit)(
    'publishes the expected chat-scoped event after every remote mutation',
    async () => {
      const workdir = await createWriteScopeRepo({ withRemote: true });
      const { app, chatId, expectInvalidation } = await createWriteScopeObserver(workdir);

      await expectInvalidation(
        postJson(app, '/git/branches/checkout-remote', {
          chatId,
          remoteRef: 'origin/feat/remote-only',
        }),
        'checkoutRemote'
      );
      await postJson(app, '/git/branches/switch', { chatId, name: 'main' });

      await expectInvalidation(postJson(app, '/git/fetch', { chatId }), 'fetch');
      await expectInvalidation(postJson(app, '/git/pull', { chatId }), 'pull');
      // A local commit ahead of origin, so the push sends something.
      await writeFile(join(workdir, 'tracked.txt'), 'ahead of origin\n');
      await runFixtureGit(workdir, ['commit', '-am', 'ahead of origin']);
      await expectInvalidation(postJson(app, '/git/push', { chatId }), 'push');
    }
  );

  it.skipIf(!hasGit)('refuses to widen a selection through a magic pathspec', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await writeFile(join(workdir, 'tracked.txt'), 'changed\n');
    await writeFile(join(workdir, 'secret.txt'), 'not selected\n');
    const { app, chatId } = await createRouteFixture(workdir);

    // `:/` means "everything from the repository top" and survives `--`, so
    // without literal pathspecs this single entry would stage secret.txt too.
    const staged = await postJson(app, '/git/stage', { chatId, paths: [':/'] });

    expect(staged.status).toBe(422);
    expect(await staged.json()).toMatchObject({ code: 'GIT_COMMAND_FAILED' });

    const state = await postJson(app, '/git/unstage', { chatId, all: true });
    const payload = (await state.json()) as GitStatus;
    expect(payload.staged).toEqual([]);
    expect(payload.untracked).toContainEqual({ path: 'secret.txt', status: 'untracked' });
  });

  it.skipIf(!hasGit)(
    'unstages an explicit path before the repository has a first commit',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'first.txt'), 'first\n');
      const { app, chatId } = await createRouteFixture(workdir);

      const staged = await postJson(app, '/git/stage', { chatId, paths: ['first.txt'] });
      expect(staged.status).toBe(200);

      const unstaged = await postJson(app, '/git/unstage', { chatId, paths: ['first.txt'] });
      const payload = (await unstaged.json()) as GitStatus;
      expect(unstaged.status).toBe(200);
      expect(payload.staged).toEqual([]);
      expect(payload.untracked).toContainEqual({ path: 'first.txt', status: 'untracked' });
    }
  );

  it.skipIf(!hasGit)(
    'commits title and body, applies sign-off settings, and amends HEAD',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'tracked.txt'), 'first\n');
      const { app, chatId, user } = await createRouteFixture(workdir);
      await postJson(app, '/git/stage', { chatId, all: true });

      const committed = await postJson(app, '/git/commit', {
        chatId,
        title: '  initial subject  ',
        body: 'Commit body text',
      });
      const committedPayload = (await committed.json()) as CommitResponse;
      expect(committed.status).toBe(200);
      expect(Value.Check(CommitResponseSchema, committedPayload)).toBe(true);
      expect(committedPayload.subject).toBe('initial subject');
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%s%x00%b'])).toBe(
        'initial subject\0Commit body text'
      );

      await updateAppSettings(getDb(), user.id, {
        ...DEFAULT_APP_SETTINGS,
        gitSettings: { ...DEFAULT_APP_SETTINGS.gitSettings, signCommits: false, signOff: true },
      });
      await writeFile(join(workdir, 'tracked.txt'), 'second\n');
      await postJson(app, '/git/stage', { chatId, all: true });

      const signedOff = await postJson(app, '/git/commit', {
        chatId,
        title: 'signed off subject',
      });
      expect(signedOff.status).toBe(200);
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%B'])).toContain(
        'Signed-off-by: Fixture <fixture@mangostudio.test>'
      );

      const beforeAmend = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
      const amended = await postJson(app, '/git/commit', {
        chatId,
        title: 'amended subject',
        amend: beforeAmend,
      });
      const amendedPayload = (await amended.json()) as CommitResponse;
      expect(amended.status).toBe(200);
      expect(amendedPayload.subject).toBe('amended subject');
      expect(amendedPayload.hash).not.toBe(beforeAmend);
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%s'])).toBe('amended subject');
    }
  );

  it.skipIf(!hasGit)(
    'returns typed commit errors for an empty index and amend without HEAD',
    async () => {
      const emptyRepo = await createTempRepo();
      const { app, chatId } = await createRouteFixture(emptyRepo);

      const nothingToCommit = await postJson(app, '/git/commit', {
        chatId,
        title: 'nothing yet',
      });
      expect(nothingToCommit.status).toBe(409);
      expect(await nothingToCommit.json()).toMatchObject({ code: 'NOTHING_TO_COMMIT' });

      const amendWithoutHead = await postJson(app, '/git/commit', {
        chatId,
        title: 'missing head',
        amend: '0'.repeat(40),
      });
      expect(amendWithoutHead.status).toBe(409);
      expect(await amendWithoutHead.json()).toMatchObject({ code: 'AMEND_WITHOUT_HEAD' });
    }
  );

  it.skipIf(!hasGit)(
    'refuses to amend a commit that landed after the form was opened',
    async () => {
      const workdir = await createWriteScopeRepo({ withRemote: false });
      const { app, chatId } = await createRouteFixture(workdir);
      const shown = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
      await writeFile(join(workdir, 'tracked.txt'), 'from a terminal\n');
      await runFixtureGit(workdir, ['commit', '-am', 'from a terminal']);

      const response = await postJson(app, '/git/commit', {
        chatId,
        title: 'reworded',
        amend: shown,
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'HEAD_CHANGED' });
      expect(await runFixtureGit(workdir, ['log', '--format=%s'])).toBe('from a terminal\ninitial');
    }
  );

  it.skipIf(!hasGit)('serializes concurrent commits for the same working directory', async () => {
    const workdir = await createTempRepo();
    const hooksDir = join(workdir, '.git', 'hooks');
    await mkdir(hooksDir, { recursive: true });
    const preCommitHook = join(hooksDir, 'pre-commit');
    const postCommitHook = join(hooksDir, 'post-commit');
    await writeFile(preCommitHook, '#!/bin/sh\nsleep 0.2\n');
    await writeFile(
      postCommitHook,
      '#!/bin/sh\nprintf next >> serialized.txt\ngit add serialized.txt\n'
    );
    await Promise.all([chmod(preCommitHook, 0o755), chmod(postCommitHook, 0o755)]);
    await writeFile(join(workdir, 'seed.txt'), 'seed\n');
    await runFixtureGit(workdir, ['add', 'seed.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    const [first, second] = await Promise.all([
      postJson(app, '/git/commit', { chatId, title: 'first serialized commit' }),
      postJson(app, '/git/commit', { chatId, title: 'second serialized commit' }),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await runFixtureGit(workdir, ['rev-list', '--count', 'HEAD'])).toBe('2');
    expect((await runFixtureGit(workdir, ['log', '-2', '--format=%s'])).split('\n').sort()).toEqual(
      ['first serialized commit', 'second serialized commit']
    );
  });

  /** What `ssh-keygen` prints when it cannot sign, and the code that names the cause. */
  const SIGNER_FAILURES = [
    {
      problem: 'a passphrase nobody can type',
      output: 'Load key "/home/ada/.ssh/id": incorrect passphrase supplied to decrypt private key',
      code: 'SIGNING_KEY_LOCKED',
    },
    {
      problem: 'a key that the agent does not have',
      output: "Couldn't find key in agent?",
      code: 'SIGNING_FAILED',
    },
  ];
  it.skipIf(!hasGit).each(SIGNER_FAILURES)(
    'names $problem as the reason a commit was not signed, without secrets',
    async ({ output, code }) => {
      const workdir = await createTempRepo();
      const signer = join(workdir, '.git', 'failing-signer');
      const printed = `${output}\nsee https://ada:hunter2@keys.example/help?token=t0ps3cret`;
      await writeFile(signer, `#!/bin/sh\ncat >&2 <<'EOF'\n${printed}\nEOF\nexit 1\n`);
      await chmod(signer, 0o755);
      await runFixtureGit(workdir, ['config', 'gpg.format', 'ssh']);
      await runFixtureGit(workdir, ['config', 'gpg.ssh.program', asGitPath(signer)]);
      await runFixtureGit(workdir, ['config', 'user.signingKey', '/home/ada/.ssh/id']);
      await runFixtureGit(workdir, ['config', 'commit.gpgSign', 'true']);
      await writeFile(join(workdir, 'tracked.txt'), 'content\n');
      await runFixtureGit(workdir, ['add', 'tracked.txt']);
      const { app, chatId } = await createRouteFixture(workdir);

      const response = await postJson(app, '/git/commit', { chatId, title: 'signed' });

      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({
        code,
        details: { stderr: expect.stringContaining(output) },
      });
      expect(response.status).toBe(422);
      expect(body).not.toContain('hunter2');
      expect(body).not.toContain('t0ps3cret');
    }
  );

  it.skipIf(!hasGit)('does not blame the signing key for what a hook says', async () => {
    const workdir = await createTempRepo();
    const hookPath = join(workdir, '.git', 'hooks', 'pre-commit');
    await writeFile(hookPath, '#!/bin/sh\necho "passphrase found in config.ts" >&2\nexit 1\n');
    await chmod(hookPath, 0o755);
    await writeFile(join(workdir, 'tracked.txt'), 'content\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/commit', { chatId, title: 'rejected' });

    expect(await response.json()).toMatchObject({ code: 'GIT_COMMAND_FAILED' });
  });

  it.skipIf(!hasGit)('returns hook stderr as actionable commit failure detail', async () => {
    const workdir = await createTempRepo();
    const hookPath = join(workdir, '.git', 'hooks', 'pre-commit');
    await writeFile(hookPath, '#!/bin/sh\necho "project hook rejected commit" >&2\nexit 1\n');
    await chmod(hookPath, 0o755);
    await writeFile(join(workdir, 'tracked.txt'), 'content\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/commit', { chatId, title: 'rejected commit' });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      code: 'GIT_COMMAND_FAILED',
      details: { stderr: 'project hook rejected commit' },
    });
  });

  it.skipIf(!hasGit)('sends hook output as short plain text without the remote login', async () => {
    const workdir = await createTempRepo();
    const hookPath = join(workdir, '.git', 'hooks', 'pre-commit');
    await writeFile(
      hookPath,
      [
        '#!/bin/sh',
        String.raw`printf '\033[31mlint failed\033[0m\n'`,
        'echo "remote https://ana:s3cret@git.example/a.git"',
        'i=0; while [ $i -lt 400 ]; do i=$((i+1)); echo "problem $i"; done',
        'exit 1',
        '',
      ].join('\n')
    );
    await chmod(hookPath, 0o755);
    await writeFile(join(workdir, 'tracked.txt'), 'content\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/commit', { chatId, title: 'rejected commit' });

    expect(await response.json()).toEqual({
      error: 'Commit failed.',
      code: 'GIT_COMMAND_FAILED',
      details: {
        stderr: [
          'lint failed',
          'remote https://git.example/a.git',
          'problem 1',
          '…',
          'problem 397',
          'problem 398',
          'problem 399',
          'problem 400',
        ].join('\n'),
      },
    });
  });

  it.skipIf(!hasGit)('rejects escaping paths before they reach Git', async () => {
    const workdir = await createTempRepo();
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/stage', {
      chatId,
      paths: ['../outside.txt'],
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: 'VALIDATION' });
  });

  it.skipIf(!hasGit)('reports a busy Git index as a retryable typed conflict', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'locked.txt'), 'content\n');
    await writeFile(join(workdir, '.git', 'index.lock'), 'held by another Git process');
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/stage', { chatId, all: true });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'GIT_LOCKED',
      details: { stderr: expect.stringContaining('index.lock') },
    });
  });

  it.skipIf(!hasGit)('saves, lists, and pops tracked and untracked stash changes', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    const branch = await runFixtureGit(workdir, ['branch', '--show-current']);
    await writeFile(join(workdir, 'tracked.txt'), 'stashed\n');
    await writeFile(join(workdir, 'untracked.txt'), 'untracked\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const saved = await postJson(app, '/git/stash', {
      chatId,
      message: 'panel work',
      includeUntracked: true,
    });
    const savedPayload = await saved.json();
    expect(saved.status).toBe(200);
    expect(savedPayload).toMatchObject({ state: 'repo', status: { clean: true } });

    const listed = await getStashes(app, chatId);
    const listedPayload = (await listed.json()) as StashListResponse;
    expect(listed.status).toBe(200);
    expect(Value.Check(StashListResponseSchema, listedPayload)).toBe(true);
    expect(listedPayload.stashes).toEqual([
      { hash: await topStash(workdir), index: 0, branch, message: 'panel work' },
    ]);

    const popped = await postJson(app, '/git/stash/pop', {
      chatId,
      hash: listedPayload.stashes[0].hash,
    });
    const poppedPayload = await popped.json();
    expect(popped.status).toBe(200);
    expect(poppedPayload).toMatchObject({
      state: 'repo',
      status: {
        unstaged: [{ path: 'tracked.txt', status: 'modified' }],
        untracked: [{ path: 'untracked.txt', status: 'untracked' }],
      },
    });
    const stashesAfterPop = (await (await getStashes(app, chatId)).json()) as StashListResponse;
    expect(stashesAfterPop.stashes).toEqual([]);
  });

  it.skipIf(!hasGit)('refuses a stash that would save nothing', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    // An older entry must not be taken for the one this request asked for.
    const existing = await stashFromTerminal(workdir, 'older work');
    await writeFile(join(workdir, 'untracked.txt'), 'new file\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const refused = await postJson(app, '/git/stash', { chatId, message: 'new files' });

    expect({ status: refused.status, body: await refused.json() }).toEqual({
      status: 409,
      body: {
        code: 'NOTHING_TO_STASH',
        error:
          'Nothing was stashed: tracked files have no changes. Untracked files are stashed only when included.',
      },
    });
    expect((await listStashes(app, chatId)).map(({ hash }) => hash)).toEqual([existing]);

    const saved = await postJson(app, '/git/stash', { chatId, includeUntracked: true });
    expect(saved.status).toBe(200);
    expect(existsSync(join(workdir, 'untracked.txt'))).toBe(false);

    const empty = await postJson(app, '/git/stash', { chatId, includeUntracked: true });
    expect(empty.status).toBe(409);
    expect(await empty.json()).toEqual({
      code: 'NOTHING_TO_STASH',
      error: 'Nothing was stashed: there are no changes.',
    });
  });

  it.skipIf(!hasGit)('applies a stash without consuming it, then drops the entry', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await writeFile(join(workdir, 'tracked.txt'), 'stashed\n');
    const { app, chatId } = await createRouteFixture(workdir);
    await postJson(app, '/git/stash', { chatId, message: 'reusable work' });

    const hash = await topStash(workdir);

    const applied = await postJson(app, '/git/stash/apply', { chatId, hash });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({
      state: 'repo',
      status: { unstaged: [{ path: 'tracked.txt', status: 'modified' }] },
    });
    const afterApply = (await (await getStashes(app, chatId)).json()) as StashListResponse;
    expect(afterApply.stashes).toEqual([
      { hash, index: 0, branch: expect.any(String), message: 'reusable work' },
    ]);

    const dropped = await postJson(app, '/git/stash/drop', { chatId, hash });
    const droppedPayload = (await dropped.json()) as StashListResponse;
    expect(dropped.status).toBe(200);
    expect(Value.Check(StashListResponseSchema, droppedPayload)).toBe(true);
    expect(droppedPayload.stashes).toEqual([]);
    // Dropping removes a stack entry only; the applied worktree edit survives.
    expect(await Bun.file(join(workdir, 'tracked.txt')).text()).toBe('stashed\n');
  });

  describe.skipIf(!hasGit)('when another Git process changes the stash stack', () => {
    async function setupStashes() {
      const workdir = await createWriteScopeRepo({ withRemote: false });
      const mine = await stashFromTerminal(workdir, 'mine');
      const fixture = await createRouteFixture(workdir);
      return { ...fixture, workdir, mine };
    }
    const fileText = (workdir: string) => Bun.file(join(workdir, 'tracked.txt')).text();

    it.each(['drop', 'pop', 'apply'])(
      '%s acts on the listed entry after a push',
      async (action) => {
        const { app, chatId, workdir, mine } = await setupStashes();
        await stashFromTerminal(workdir, 'theirs');

        const response = await postJson(app, `/git/stash/${action}`, { chatId, hash: mine });

        expect(response.status).toBe(200);
        expect((await listStashes(app, chatId)).map(({ message }) => message)).toEqual(
          action === 'apply' ? ['theirs', 'mine'] : ['theirs']
        );
        expect(await fileText(workdir)).toBe(action === 'drop' ? 'initial\n' : 'mine\n');
      }
    );

    it.each(['drop', 'pop', 'apply'])('%s refuses an entry that is gone', async (action) => {
      const { app, chatId, workdir, mine } = await setupStashes();
      const theirs = await stashFromTerminal(workdir, 'theirs');
      await runFixtureGit(workdir, ['stash', 'drop', 'stash@{1}']);

      const response = await postJson(app, `/git/stash/${action}`, { chatId, hash: mine });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'STASH_CHANGED' });
      expect((await listStashes(app, chatId)).map(({ hash }) => hash)).toEqual([theirs]);
      expect(await fileText(workdir)).toBe('initial\n');
    });

    it.each(['drop', 'pop', 'apply'])('%s refuses an entry listed twice', async (action) => {
      const { app, chatId, workdir, mine } = await setupStashes();
      await stashFromTerminal(workdir, 'theirs');
      await runFixtureGit(workdir, ['stash', 'store', '-m', 'copy', mine]);

      const response = await postJson(app, `/git/stash/${action}`, { chatId, hash: mine });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'STASH_CHANGED' });
      expect(await listStashes(app, chatId)).toHaveLength(3);
    });

    it.each(['drop', 'pop'])(
      '%s keeps a stash pushed between its check and its drop',
      async (action) => {
        const { app, chatId, user, workdir, mine } = await setupStashes();
        let theirs = '';
        {
          // A linked worktree shares the stack but not the files a pop restores.
          const linked = join(await realpath(makeFixtureDir()), 'linked');
          await runFixtureGit(workdir, ['worktree', 'add', '-b', 'linked', linked]);
          using _terminal = await interleaveGit(user.id, ['stash', 'drop'], async () => {
            theirs = await stashFromTerminal(linked, 'theirs');
          });

          const response = await postJson(app, `/git/stash/${action}`, { chatId, hash: mine });
          expect(response.status).toBe(200);
        }

        expect(await listStashes(app, chatId)).toEqual([
          { hash: theirs, index: 0, branch: 'linked', message: 'theirs' },
        ]);
        expect(await fileText(workdir)).toBe(action === 'drop' ? 'initial\n' : 'mine\n');
      }
    );

    it('drops the entry when another drop moves it past the end of the stack', async () => {
      const { app, chatId, user, workdir, mine } = await setupStashes();
      await stashFromTerminal(workdir, 'theirs');
      using _terminal = await interleaveGit(user.id, ['stash', 'drop'], () =>
        runFixtureGit(workdir, ['stash', 'drop', 'stash@{0}'])
      );

      const response = await postJson(app, '/git/stash/drop', { chatId, hash: mine });

      expect(response.status).toBe(200);
      expect(await listStashes(app, chatId)).toEqual([]);
    });

    it('applies the checked entry when a push lands between the check and the apply', async () => {
      const { app, chatId, user, workdir, mine } = await setupStashes();
      using _terminal = await interleaveGit(user.id, ['stash', 'apply'], () =>
        stashFromTerminal(workdir, 'theirs')
      );

      const response = await postJson(app, '/git/stash/apply', { chatId, hash: mine });

      expect(response.status).toBe(200);
      expect(await fileText(workdir)).toBe('mine\n');
    });
  });

  it.skipIf(!hasGit)('renames a branch and reports the new checked-out name', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await runFixtureGit(workdir, ['branch', '-M', 'main']);
    const { app, chatId } = await createRouteFixture(workdir);

    const renamed = await postJson(app, '/git/branches/rename', {
      chatId,
      name: 'main',
      newName: 'trunk',
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      state: 'repo',
      status: { branch: { name: 'trunk' } },
    });
    expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe('trunk');

    const invalid = await postJson(app, '/git/branches/rename', {
      chatId,
      name: 'trunk',
      newName: 'feat/..bad',
    });
    expect(invalid.status).toBe(422);
    expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe('trunk');
  });

  it.skipIf(!hasGit)('deletes a branch only when it is safe or forced', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await runFixtureGit(workdir, ['branch', '-M', 'main']);
    await runFixtureGit(workdir, ['checkout', '-b', 'feat/merged']);
    await runFixtureGit(workdir, ['checkout', '-b', 'feat/unmerged']);
    await writeFile(join(workdir, 'unmerged.txt'), 'only here\n');
    await runFixtureGit(workdir, ['add', 'unmerged.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'unmerged work']);
    await runFixtureGit(workdir, ['checkout', 'main']);
    const { app, chatId } = await createRouteFixture(workdir);

    const current = await deleteJson(app, '/git/branches', { chatId, name: 'main' });
    expect(current.status).toBe(409);
    expect(await current.json()).toMatchObject({ code: 'CONFLICT' });

    const unmerged = await deleteJson(app, '/git/branches', { chatId, name: 'feat/unmerged' });
    expect(unmerged.status).toBe(409);
    const tip = await runFixtureGit(workdir, ['rev-parse', 'feat/unmerged']);
    expect(await unmerged.json()).toMatchObject({ code: 'BRANCH_NOT_MERGED', details: { tip } });

    const merged = await deleteJson(app, '/git/branches', { chatId, name: 'feat/merged' });
    const mergedPayload = (await merged.json()) as { branches: Array<{ name: string }> };
    expect(merged.status).toBe(200);
    expect(mergedPayload.branches.map((branch) => branch.name)).not.toContain('feat/merged');

    const forced = await deleteJson(app, '/git/branches', {
      chatId,
      name: 'feat/unmerged',
      force: tip,
    });
    expect(forced.status).toBe(200);
    const remaining = (await (await getBranches(app, chatId)).json()) as {
      branches: Array<{ name: string }>;
    };
    expect(remaining.branches.map((branch) => branch.name)).toEqual(['main']);
  });

  describe.skipIf(!hasGit)('when a forced branch delete is confirmed', () => {
    const BRANCH = 'feat/unmerged';

    /** A commit on top of `BRANCH`, as a terminal in another worktree would add. */
    async function commitOnBranch(workdir: string): Promise<string> {
      const tree = `${BRANCH}^{tree}`;
      const commit = ['commit-tree', tree, '-p', BRANCH, '-m', 'landed meanwhile'];
      const hash = await runFixtureGit(workdir, commit);
      await runFixtureGit(workdir, ['update-ref', `refs/heads/${BRANCH}`, hash]);
      return hash;
    }

    /** The user has asked for the delete and been told the branch is not merged. */
    async function setupRefusedDelete() {
      const workdir = await createWriteScopeRepo({ withRemote: false });
      await runFixtureGit(workdir, ['branch', BRANCH]);
      await commitOnBranch(workdir);
      const fixture = await createRouteFixture(workdir);
      const refusal = await deleteJson(fixture.app, '/git/branches', {
        chatId: fixture.chatId,
        name: BRANCH,
      });
      const { details } = (await refusal.json()) as { details: { tip: string } };
      const confirm = () =>
        deleteJson(fixture.app, '/git/branches', {
          chatId: fixture.chatId,
          name: BRANCH,
          force: details.tip,
        });
      return { ...fixture, workdir, confirm };
    }

    const branchTip = (workdir: string) =>
      runFixtureGit(workdir, ['for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}`]);

    it('keeps a commit made after the dialog opened', async () => {
      const { workdir, confirm } = await setupRefusedDelete();
      const landed = await commitOnBranch(workdir);

      const response = await confirm();

      expect(await branchTip(workdir)).toBe(landed);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'BRANCH_CHANGED' });
    });

    it('keeps a commit made right before Git deletes the branch', async () => {
      const { user, workdir, confirm } = await setupRefusedDelete();
      let landed = '';
      using _terminal = await interleaveGit(user.id, ['update-ref'], async () => {
        landed = await commitOnBranch(workdir);
      });

      const response = await confirm();

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'BRANCH_CHANGED' });
      expect(await branchTip(workdir)).toBe(landed);
    });

    it('leaves no upstream settings and no reflog behind', async () => {
      const { workdir, confirm } = await setupRefusedDelete();
      await runFixtureGit(workdir, ['config', `branch.${BRANCH}.remote`, 'origin']);
      await runFixtureGit(workdir, ['config', `branch.${BRANCH}.merge`, `refs/heads/${BRANCH}`]);

      expect((await confirm()).status).toBe(200);

      expect(await branchTip(workdir)).toBe('');
      expect(await runFixtureGit(workdir, ['config', '--local', '--list'])).not.toContain(BRANCH);
      expect(existsSync(join(workdir, '.git', 'logs', 'refs', 'heads', BRANCH))).toBe(false);
    });

    it.each([
      ['has checked out', []],
      ['is bisecting', ['bisect', 'start']],
    ])('refuses a branch that another worktree %s', async (_state, command) => {
      const { workdir, confirm } = await setupRefusedDelete();
      const linked = join(await realpath(makeFixtureDir()), 'linked');
      await runFixtureGit(workdir, ['worktree', 'add', linked, BRANCH]);
      if (command.length > 0) {
        await runFixtureGit(linked, command);
        await runFixtureGit(linked, ['checkout', '--detach']);
      }
      const tip = await branchTip(workdir);

      expect((await confirm()).status).toBe(422);

      expect(await branchTip(workdir)).toBe(tip);
    });
  });

  it.skipIf(!hasGit)('reports stash-pop conflicts and leaves conflict state visible', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'conflict.txt'), 'base\n');
    await runFixtureGit(workdir, ['add', 'conflict.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'base']);
    await writeFile(join(workdir, 'conflict.txt'), 'stashed version\n');
    const { app, chatId } = await createRouteFixture(workdir);
    await postJson(app, '/git/stash', { chatId, message: 'conflicting work' });
    await writeFile(join(workdir, 'conflict.txt'), 'current version\n');
    await runFixtureGit(workdir, ['add', 'conflict.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'current']);

    const popped = await postJson(app, '/git/stash/pop', {
      chatId,
      hash: await topStash(workdir),
    });
    expect(popped.status).toBe(409);
    expect(await popped.json()).toMatchObject({ code: 'STASH_CONFLICT' });

    const statusOutput = await runFixtureGit(workdir, ['status', '--porcelain']);
    expect(statusOutput).toContain('UU conflict.txt');
  });

  it.skipIf(!hasGit)('finishes a branch switch whose client went away', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, '.gitattributes'), 'gated.txt filter=gate\n');
    await writeFile(join(workdir, 'gated.txt'), 'main\n');
    await runFixtureGit(workdir, ['add', '-A']);
    await runFixtureGit(workdir, ['commit', '-m', 'main']);
    await runFixtureGit(workdir, ['branch', '-M', 'main']);
    await runFixtureGit(workdir, ['switch', '-c', 'topic']);
    await writeFile(join(workdir, 'gated.txt'), 'topic\n');
    await runFixtureGit(workdir, ['commit', '-am', 'topic']);
    await runFixtureGit(workdir, ['switch', 'main']);
    // The checkout of gated.txt announces itself and then waits for the test.
    await runFixtureGit(workdir, [
      'config',
      'filter.gate.smudge',
      'touch .git/gate-reached; while [ ! -e .git/gate-open ]; do sleep 0.05; done; cat',
    ]);
    const { app, chatId, user } = await createRouteFixture(workdir);
    const bus = createRealtimeBus();
    const topics: string[] = [];
    bus.subscribe(user.id, (event) => topics.push(event.topic));
    setRealtimeBusForTests(bus);

    const client = new AbortController();
    let settled = false;
    const switched = app
      .handle(
        new Request(jsonRequest('/git/branches/switch', 'POST', { chatId, name: 'topic' }), {
          signal: client.signal,
        })
      )
      .finally(() => {
        settled = true;
      });
    while (!settled && !existsSync(join(workdir, '.git', 'gate-reached'))) await Bun.sleep(20);
    expect(settled).toBe(false);

    client.abort();
    // The runtime reads its requests in order, so by this answer it has seen any cancel.
    await getBranches(app, chatId);
    await writeFile(join(workdir, '.git', 'gate-open'), '');
    await switched;

    expect({
      indexLocked: existsSync(join(workdir, '.git', 'index.lock')),
      branch: await runFixtureGit(workdir, ['branch', '--show-current']),
      status: await runFixtureGit(workdir, ['status', '--porcelain']),
      published: topics.filter((topic) => topic === gitTopic(chatId)).length,
    }).toEqual({ indexLocked: false, branch: 'topic', status: '', published: 1 });
  });

  it('enforces chat ownership for every write and stash-list route', async () => {
    const [requestingUser, owner] = await Promise.all([insertTestUser(), insertTestUser()]);
    const foreignChat = await insertTestChat(owner.id);
    const authenticated = createAuthenticatedApiTestApp(requestingUser, gitRoutes);
    restoreAuth = authenticated.restore;

    const responses = await Promise.all([
      postJson(authenticated.app, '/git/stage', {
        chatId: foreignChat.id,
        paths: ['file.txt'],
      }),
      postJson(authenticated.app, '/git/unstage', {
        chatId: foreignChat.id,
        paths: ['file.txt'],
      }),
      postJson(authenticated.app, '/git/commit', {
        chatId: foreignChat.id,
        title: 'foreign commit',
      }),
      postJson(authenticated.app, '/git/commit-message', { chatId: foreignChat.id }),
      postJson(authenticated.app, '/git/stash', { chatId: foreignChat.id }),
      postJson(authenticated.app, '/git/stash/pop', {
        chatId: foreignChat.id,
        hash: UNKNOWN_STASH,
      }),
      postJson(authenticated.app, '/git/stash/apply', {
        chatId: foreignChat.id,
        hash: UNKNOWN_STASH,
      }),
      postJson(authenticated.app, '/git/stash/drop', {
        chatId: foreignChat.id,
        hash: UNKNOWN_STASH,
      }),
      deleteJson(authenticated.app, '/git/branches', { chatId: foreignChat.id, name: 'feat/x' }),
      postJson(authenticated.app, '/git/branches/rename', {
        chatId: foreignChat.id,
        name: 'feat/x',
        newName: 'feat/y',
      }),
      getStashes(authenticated.app, foreignChat.id),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'OWNERSHIP' });
    }
  });

  it('requires authentication for every write and stash-list route', async () => {
    const app = createApiTestApp(gitRoutes);
    const responses = await Promise.all([
      postJson(app, '/git/stage', { chatId: 'chat-1', paths: ['file.txt'] }),
      postJson(app, '/git/unstage', { chatId: 'chat-1', paths: ['file.txt'] }),
      postJson(app, '/git/commit', { chatId: 'chat-1', title: 'unauthorized commit' }),
      postJson(app, '/git/commit-message', { chatId: 'chat-1' }),
      postJson(app, '/git/stash', { chatId: 'chat-1' }),
      postJson(app, '/git/stash/pop', { chatId: 'chat-1', hash: UNKNOWN_STASH }),
      postJson(app, '/git/stash/apply', { chatId: 'chat-1', hash: UNKNOWN_STASH }),
      postJson(app, '/git/stash/drop', { chatId: 'chat-1', hash: UNKNOWN_STASH }),
      deleteJson(app, '/git/branches', { chatId: 'chat-1', name: 'feat/x' }),
      postJson(app, '/git/branches/rename', {
        chatId: 'chat-1',
        name: 'feat/x',
        newName: 'feat/y',
      }),
      getStashes(app, 'chat-1'),
    ]);

    for (const response of responses) expect(response.status).toBe(401);
  });

  it('returns conflict and not found when staging requires a bound workdir', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
    restoreAuth = authenticated.restore;

    const noWorkdir = await postJson(authenticated.app, '/git/stage', {
      chatId: chat.id,
      paths: ['file.txt'],
    });
    expect(noWorkdir.status).toBe(409);
    expect(await noWorkdir.json()).toEqual({
      error: 'Chat has no working directory',
      code: 'CONFLICT',
    });

    const missing = await postJson(authenticated.app, '/git/stage', {
      chatId: 'chat-does-not-exist',
      paths: ['file.txt'],
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Chat not found', code: 'NOT_FOUND' });
  });

  it.skipIf(!hasGit)('does not claim to discard the changes inside a submodule', async () => {
    const parent = await realpath(makeFixtureDir());
    const library = join(parent, 'library');
    const workdir = join(parent, 'main');
    await initFixtureRepository(library, { files: { 'lib.txt': 'one\n' } });
    await initFixtureRepository(workdir, { files: { 'tracked.txt': 'one\n' } });
    await addFixtureSubmodule(workdir, library, 'vendor');
    await writeFile(join(workdir, 'vendor', 'lib.txt'), 'edited\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/discard', {
      chatId,
      paths: ['vendor'],
      mode: 'tracked',
    });

    expect(await response.json()).toMatchObject({
      code: 'CONFLICT',
      error: 'Git does not discard changes in a submodule from here: vendor',
    });
    expect(response.status).toBe(409);
    expect(await runFixtureGit(join(workdir, 'vendor'), ['diff', '--name-only'])).toBe('lib.txt');
  });

  it.skipIf(!hasGit)('discards tracked worktree changes without clearing the index', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await writeFile(join(workdir, 'tracked.txt'), 'staged\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await writeFile(join(workdir, 'tracked.txt'), 'worktree\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const discarded = await postJson(app, '/git/discard', {
      chatId,
      paths: ['tracked.txt'],
      mode: 'tracked',
    });
    const payload = (await discarded.json()) as GitStatus;
    expect(discarded.status).toBe(200);
    expect(Value.Check(GitStatusSchema, payload)).toBe(true);
    expect(payload.staged).toContainEqual({ path: 'tracked.txt', status: 'modified' });
    expect(payload.unstaged).toEqual([]);
    expect(await Bun.file(join(workdir, 'tracked.txt')).text()).toBe('staged\n');
  });

  it.skipIf(!hasGit)(
    'deletes only selected untracked files and rejects tracked paths',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
      await runFixtureGit(workdir, ['add', 'tracked.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'initial']);
      await writeFile(join(workdir, 'keep.txt'), 'keep\n');
      await writeFile(join(workdir, 'drop.txt'), 'drop\n');
      const { app, chatId } = await createRouteFixture(workdir);

      const rejected = await postJson(app, '/git/discard', {
        chatId,
        paths: ['tracked.txt'],
        mode: 'untracked',
      });
      expect(rejected.status).toBe(422);

      const deleted = await postJson(app, '/git/discard', {
        chatId,
        paths: ['drop.txt'],
        mode: 'untracked',
      });
      const payload = (await deleted.json()) as GitStatus;
      expect(deleted.status).toBe(200);
      expect(payload.untracked).toContainEqual({ path: 'keep.txt', status: 'untracked' });
      expect(payload.untracked.some((change) => change.path === 'drop.txt')).toBe(false);
      expect(await Bun.file(join(workdir, 'keep.txt')).exists()).toBe(true);
      expect(await Bun.file(join(workdir, 'drop.txt')).exists()).toBe(false);
    }
  );

  it.skipIf(!hasGit)('reports the untracked paths Git refused to delete', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'initial\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    // `git clean -f` skips a directory owned by another repository and still
    // exits 0, so the route must not report the no-op as a deletion.
    await mkdir(join(workdir, 'nested'));
    await runFixtureGit(join(workdir, 'nested'), ['init']);
    await writeFile(join(workdir, 'nested', 'inner.txt'), 'inner\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const response = await postJson(app, '/git/discard', {
      chatId,
      paths: ['nested/'],
      mode: 'untracked',
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code: string }).code).toBe('CONFLICT');
    expect(await Bun.file(join(workdir, 'nested', 'inner.txt')).exists()).toBe(true);
  });

  it.skipIf(!hasGit)(
    'switches to and deletes a branch that shares its name with a tag',
    async () => {
      const workdir = await realpath(makeFixtureDir());
      await initFixtureRepository(workdir, { branch: 'main', files: { 'a.txt': 'one\n' } });
      await runFixtureGit(workdir, ['branch', 'v2']);
      await runFixtureGit(workdir, ['tag', 'v2']);
      await runFixtureGit(workdir, ['update-ref', 'refs/remotes/origin/next', 'HEAD']);
      await runFixtureGit(workdir, ['config', 'remote.origin.url', workdir]);
      await runFixtureGit(workdir, [
        'config',
        'remote.origin.fetch',
        '+refs/heads/*:refs/remotes/origin/*',
      ]);
      await runFixtureGit(workdir, ['tag', 'origin/next']);
      const { app, chatId } = await createRouteFixture(workdir);

      const listed = (await (await getBranches(app, chatId)).json()) as {
        branches: Array<{ name: string }>;
        remotes: unknown[];
      };
      expect(listed.branches.map((branch) => branch.name)).toEqual(['main', 'v2']);
      expect(listed.remotes).toEqual([{ name: 'next', remote: 'origin', ref: 'origin/next' }]);

      const body = { chatId, name: listed.branches[1]?.name };
      const switched = await postJson(app, '/git/branches/switch', body);
      expect(await switched.json()).toMatchObject({ status: { branch: { name: 'v2' } } });

      const tracked = await postJson(app, '/git/branches/checkout-remote', {
        chatId,
        remoteRef: 'origin/next',
      });
      expect(await tracked.json()).toMatchObject({ status: { branch: { name: 'next' } } });
      expect(await runFixtureGit(workdir, ['config', 'branch.next.merge'])).toBe('refs/heads/next');

      const deleted = await deleteJson(app, '/git/branches', body);
      expect(deleted.status).toBe(200);
      expect(
        await runFixtureGit(workdir, ['for-each-ref', '--format=%(refname)', 'refs/heads'])
      ).toBe('refs/heads/main\nrefs/heads/next');
    }
  );

  /** A repository where `git <command> topic` stopped at a conflict in `a.txt`. */
  async function createConflictedRepo(command: 'merge' | 'cherry-pick' = 'merge') {
    const workdir = await realpath(makeFixtureDir());
    await initFixtureRepository(workdir, { branch: 'main', files: { 'a.txt': 'one\n' } });
    await runFixtureGit(workdir, ['switch', '-c', 'topic']);
    await writeFile(join(workdir, 'a.txt'), 'topic\n');
    await runFixtureGit(workdir, ['commit', '-am', 'topic']);
    await runFixtureGit(workdir, ['switch', 'main']);
    await writeFile(join(workdir, 'a.txt'), 'main\n');
    await runFixtureGit(workdir, ['commit', '-am', 'main']);
    await expect(runFixtureGit(workdir, [command, 'topic'])).rejects.toThrow('expected exit 0');
    return workdir;
  }

  it.skipIf(!hasGit)('reports a pending merge also while other files have changes', async () => {
    const workdir = await createConflictedRepo();
    await runFixtureGit(workdir, ['checkout', '--ours', 'a.txt']);
    await writeFile(join(workdir, 'notes.txt'), 'not part of the merge\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const staged = await postJson(app, '/git/stage', { chatId, paths: ['a.txt'] });
    expect(await staged.json()).toMatchObject({
      staged: [],
      untracked: [{ path: 'notes.txt' }],
      clean: false,
      operation: { kind: 'merge' },
    });

    const committed = await postJson(app, '/git/commit', { chatId, title: 'Merge topic' });
    expect(committed.status).toBe(200);
    expect(await runFixtureGit(workdir, ['log', '-1', '--format=%P'])).toMatch(/^\w{40} \w{40}$/);
    expect(await runFixtureGit(workdir, ['status', '--porcelain'])).toBe('?? notes.txt');
  });

  it.skipIf(!hasGit).each([{ paths: ['a.txt'] }, { all: true }])(
    'does not stage a conflicted file that still has markers (%j)',
    async (selection) => {
      const workdir = await createConflictedRepo();
      // Lock files are often marked so; Git still writes markers into them.
      await writeFile(join(workdir, '.git', 'info', 'attributes'), 'a.txt -diff\n');
      const { app, chatId } = await createRouteFixture(workdir);
      const stage = (extra: object = {}) =>
        postJson(app, '/git/stage', { chatId, ...selection, ...extra });

      const refused = await stage();
      expect(await refused.json()).toMatchObject({
        code: 'CONFLICT_MARKERS',
        details: { paths: 'a.txt' },
      });
      expect(refused.status).toBe(409);
      expect(await runFixtureGit(workdir, ['ls-files', '--unmerged'])).not.toBe('');

      const onPurpose = await stage({ withConflictMarkers: true });
      expect(onPurpose.status).toBe(200);
      expect(await runFixtureGit(workdir, ['show', ':a.txt'])).toContain('<<<<<<< HEAD');
    }
  );

  it.skipIf(!hasGit)('stages a conflict resolved by hand, and markers outside one', async () => {
    const workdir = await createConflictedRepo();
    await writeFile(join(workdir, 'a.txt'), 'main and topic\n');
    await writeFile(join(workdir, 'guide.md'), '<<<<<<< HEAD\n=======\n>>>>>>> topic\n');
    const { app, chatId } = await createRouteFixture(workdir);

    const staged = await postJson(app, '/git/stage', { chatId, paths: ['a.txt', 'guide.md'] });

    expect(staged.status).toBe(200);
    expect(await staged.json()).toMatchObject({
      staged: [{ path: 'a.txt' }, { path: 'guide.md' }],
      conflicted: [],
    });
  });

  it.skipIf(!hasGit).each(['merge', 'cherry-pick', 'revert'] as const)(
    'does not stash away a %s that waits for its commit',
    async (operation) => {
      let workdir: string;
      if (operation === 'revert') {
        workdir = await realpath(makeFixtureDir());
        await initFixtureRepository(workdir, { branch: 'main', files: { 'a.txt': 'one\n' } });
        await writeFile(join(workdir, 'a.txt'), 'two\n');
        await runFixtureGit(workdir, ['commit', '-am', 'two']);
        await runFixtureGit(workdir, ['revert', '--no-commit', 'HEAD']);
      } else {
        workdir = await createConflictedRepo(operation);
        await writeFile(join(workdir, 'a.txt'), 'main and topic\n');
        await runFixtureGit(workdir, ['add', 'a.txt']);
      }
      const ref = `${operation.replace('-', '_').toUpperCase()}_HEAD`;
      const pending = await runFixtureGit(workdir, ['rev-parse', ref]);
      const { app, chatId } = await createRouteFixture(workdir);

      for (const includeUntracked of [false, true]) {
        const refused = await postJson(app, '/git/stash', { chatId, includeUntracked });
        expect(await refused.json()).toMatchObject({
          code: 'GIT_OPERATION_UNFINISHED',
          details: { operation },
        });
        expect(refused.status).toBe(409);
      }
      expect(await runFixtureGit(workdir, ['rev-parse', ref])).toBe(pending);
      expect(await runFixtureGit(workdir, ['status', '--porcelain'])).toBe('M  a.txt');
    }
  );

  it.skipIf(!hasGit)('reports a merge resolved to this branch until it is committed', async () => {
    const workdir = await createConflictedRepo();
    await runFixtureGit(workdir, ['checkout', '--ours', 'a.txt']);
    const { app, chatId } = await createRouteFixture(workdir);

    // The panel's own "stage" answers with the status it shows next.
    const staged = await postJson(app, '/git/stage', { chatId, paths: ['a.txt'] });
    expect(await staged.json()).toMatchObject({ clean: true, operation: { kind: 'merge' } });
    const readState = async () =>
      (await (
        await app.handle(new Request(`http://localhost/git/state?chatId=${chatId}`))
      ).json()) as { status: GitStatus };
    expect((await readState()).status).toMatchObject({ clean: true, operation: { kind: 'merge' } });

    const committed = await postJson(app, '/git/commit', { chatId, title: 'Merge topic' });
    expect(committed.status).toBe(200);
    expect(await runFixtureGit(workdir, ['log', '-1', '--format=%P'])).toMatch(/^\w{40} \w{40}$/);
    expect((await readState()).status).not.toHaveProperty('operation');
  });

  it.skipIf(!hasGit)('lists remote branches and creates a local tracking branch', async () => {
    const bare = await realpath(makeFixtureDir('mango-git-bare-'));
    await runFixtureGit(bare, ['init', '--bare']);

    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'readme.txt'), 'hello\n');
    await runFixtureGit(workdir, ['add', 'readme.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await runFixtureGit(workdir, ['branch', '-M', 'main']);
    await runFixtureGit(workdir, ['remote', 'add', 'origin', bare]);
    await runFixtureGit(workdir, ['push', '-u', 'origin', 'main']);
    await runFixtureGit(workdir, ['checkout', '-b', 'feat/remote-only']);
    await writeFile(join(workdir, 'feature.txt'), 'feature\n');
    await runFixtureGit(workdir, ['add', 'feature.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'feature']);
    await runFixtureGit(workdir, ['push', '-u', 'origin', 'feat/remote-only']);
    await runFixtureGit(workdir, ['checkout', 'main']);
    await runFixtureGit(workdir, ['branch', '-D', 'feat/remote-only']);

    const { app, chatId } = await createRouteFixture(workdir);
    const branchesUrl = new URL('http://localhost/git/branches');
    branchesUrl.searchParams.set('chatId', chatId);
    const listed = await app.handle(new Request(branchesUrl.toString()));
    const listedPayload = (await listed.json()) as {
      branches: Array<{ name: string }>;
      remotes: Array<{ name: string; remote: string; ref: string }>;
    };
    expect(listed.status).toBe(200);
    expect(listedPayload.remotes).toContainEqual({
      name: 'feat/remote-only',
      remote: 'origin',
      ref: 'origin/feat/remote-only',
    });

    const checkedOut = await postJson(app, '/git/branches/checkout-remote', {
      chatId,
      remoteRef: 'origin/feat/remote-only',
    });
    expect(checkedOut.status).toBe(200);
    const state = (await checkedOut.json()) as { status: { branch: { name: string | null } } };
    expect(state.status.branch.name).toBe('feat/remote-only');
  });

  it.skipIf(!hasGit)(
    'records where it pushed a branch that a single-branch clone does not fetch',
    async () => {
      const bare = await realpath(makeFixtureDir('mango-git-bare-'));
      await runFixtureGit(bare, ['init', '--bare', '--initial-branch=main']);
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'readme.txt'), 'hello\n');
      await runFixtureGit(workdir, ['add', 'readme.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'initial']);
      await runFixtureGit(workdir, ['branch', '-M', 'main']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', bare]);
      await runFixtureGit(workdir, ['push', 'origin', 'main']);
      const fetchOnlyMain = '+refs/heads/main:refs/remotes/origin/main';
      await runFixtureGit(workdir, ['config', 'remote.origin.fetch', fetchOnlyMain]);
      await runFixtureGit(workdir, ['checkout', '-b', 'feat/x']);
      const { app, chatId } = await createRouteFixture(workdir);

      // Twice: such a branch never shows an upstream, so every push is a first one.
      for (const subject of ['first', 'second']) {
        await runFixtureGit(workdir, ['commit', '--allow-empty', '-m', subject]);
        const pushed = await postJson(app, '/git/push', { chatId });
        expect(pushed.status).toBe(200);

        const head = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
        const tracked = await runFixtureGit(workdir, [
          'for-each-ref',
          '--format=%(objectname)',
          'refs/remotes/origin/feat/x',
        ]);
        expect(
          tracked,
          `(refs/remotes/origin/feat/x after the ${subject} push): expected ${head} | received: ${tracked || 'no such ref'}`
        ).toBe(head);
      }
      expect(await runFixtureGit(workdir, ['config', '--get-all', 'remote.origin.fetch'])).toBe(
        fetchOnlyMain
      );
    }
  );
});

describe('Git write routes — activity emission', () => {
  it.skipIf(!hasGit)('a commit writes a commit_created row naming the branch', async () => {
    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'content\n');
    const { app, chatId, user } = await createRouteFixture(workdir);
    await postJson(app, '/git/stage', { chatId, all: true });

    const committed = await postJson(app, '/git/commit', { chatId, title: 'activity commit' });
    expect(committed.status).toBe(200);

    const branch = await runFixtureGit(workdir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const row = await getDb()
      .selectFrom('activity_events')
      .selectAll()
      .where('userId', '=', user.id)
      .where('kind', '=', 'commit_created')
      .executeTakeFirst();

    expect(row).toBeDefined();
    expect(row?.chatId).toBe(chatId);
    expect(row?.workdir).toBe(workdir);
    const payload = JSON.parse(row?.payloadJson ?? '{}');
    expect(payload.subject).toBe('activity commit');
    expect(payload.branch).toBe(branch);
  });

  it.skipIf(!hasGit)('a push writes a branch_pushed row naming the branch and remote', async () => {
    const remote = await realpath(makeFixtureDir('mango-git-activity-remote-'));
    await runFixtureGit(remote, ['init', '--bare', '--initial-branch=main']);

    const workdir = await createTempRepo();
    await writeFile(join(workdir, 'tracked.txt'), 'content\n');
    await runFixtureGit(workdir, ['add', 'tracked.txt']);
    await runFixtureGit(workdir, ['commit', '-m', 'initial']);
    await runFixtureGit(workdir, ['branch', '-M', 'main']);
    await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);

    const { app, chatId, user } = await createRouteFixture(workdir);
    const pushed = await postJson(app, '/git/push', { chatId });
    expect(pushed.status).toBe(200);

    const row = await getDb()
      .selectFrom('activity_events')
      .selectAll()
      .where('userId', '=', user.id)
      .where('kind', '=', 'branch_pushed')
      .executeTakeFirst();

    expect(row).toBeDefined();
    expect(row?.chatId).toBe(chatId);
    expect(row?.workdir).toBe(workdir);
    expect(JSON.parse(row?.payloadJson ?? '{}')).toEqual({ branch: 'main', remote: 'origin' });
  });
});
