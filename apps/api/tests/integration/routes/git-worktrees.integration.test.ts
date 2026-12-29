import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ERROR_CODES } from '@mangostudio/shared/errors';
import {
  type GitWorktreeListResponse,
  GitWorktreeListResponseSchema,
} from '@mangostudio/shared/git';
import { gitTopic, type RealtimeInvalidateEvent } from '@mangostudio/shared/realtime';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { resolveGitCommonDir } from '../../../src/modules/git/domain/git-common-dir';
import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../src/services/realtime/realtime-bus';
import { createTargetPaths } from '../../../src/services/runtime-client/target-paths';
import { insertTestChat, insertTestUser } from '../../support/factories';
import { asGitPath } from '../../support/git-path';
import {
  addFixtureSubmodule,
  initFixtureRepository,
  runFixtureGit,
} from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { removeFixtureDir, useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
// This suite runs real `git` against the actual filesystem rather than a
// runtime host, so the path semantics `resolveGitCommonDir` needs are this
// process's own platform rather than a stub for one.
const hostPaths = createTargetPaths({
  pathStyle: process.platform === 'win32' ? 'win32' : 'posix',
  homeDir: tmpdir(),
} as Parameters<typeof createTargetPaths>[0]);
// A junction needs no privilege on Windows, where a directory symlink does; the
// type argument is ignored everywhere else.
const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';

/** True when the temp volume treats `a` and `A` as one name, as APFS does by default. */
async function detectCaseInsensitiveTmpdir(): Promise<boolean> {
  const probe = await mkdtemp(join(tmpdir(), 'mango-case-probe-'));
  try {
    await writeFile(join(probe, 'lower'), '');
    return await stat(join(probe, 'LOWER')).then(
      () => true,
      () => false
    );
  } finally {
    await removeFixtureDir({ role: 'git-worktrees', path: probe });
  }
}

const caseInsensitiveTmpdir = await detectCaseInsensitiveTmpdir();
let restoreAuth: (() => void) | null = null;

type TestApp = ReturnType<typeof createAuthenticatedApiTestApp>['app'];

/** A repository with one commit — `worktree add` needs a resolvable HEAD. */
async function createTempRepo(): Promise<{ root: string; parent: string }> {
  const parent = await realpath(makeFixtureDir());
  const root = join(parent, 'main');
  await initFixtureRepository(root, { files: { 'tracked.txt': 'initial\n' } });
  return { root, parent };
}

async function createChatFixture(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  return { app: authenticated.app, chatId: chat.id, user };
}

/** A second chat for the same user, pointed at another directory of the same repository. */
async function addChat(userId: string, workdir: string): Promise<string> {
  const chat = await insertTestChat(userId, { workdir });
  return chat.id;
}

/** Removes `path` as the panel does: naming the commit its list shows for it. */
async function sendRemoval(
  app: TestApp,
  { chatId, path, force }: { chatId: string; path: string; force?: true }
) {
  const head = existsSync(path) ? await runFixtureGit(path, ['rev-parse', 'HEAD']) : null;
  return sendJson(app, 'DELETE', { chatId, path, head, ...(force && { force }) });
}

function sendJson(app: TestApp, method: 'POST' | 'DELETE', body: unknown) {
  return app.handle(
    new Request('http://localhost/git/worktrees', {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

function listWorktrees(app: TestApp, chatId: string) {
  const url = new URL('http://localhost/git/worktrees');
  url.searchParams.set('chatId', chatId);
  return app.handle(new Request(url.toString()));
}

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  setRealtimeBusForTests(undefined);
});

const makeFixtureDir = useFixtureDirs('git-worktrees');

describe('Git worktree routes', () => {
  it.skipIf(!hasGit)('lists the main worktree first, then the linked ones', async () => {
    const { root, parent } = await createTempRepo();
    const linked = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', linked]);
    const { app, chatId } = await createChatFixture(root);

    const response = await listWorktrees(app, chatId);
    const payload = (await response.json()) as GitWorktreeListResponse;

    expect(response.status).toBe(200);
    expect(Value.Check(GitWorktreeListResponseSchema, payload)).toBe(true);
    expect(payload.worktrees[0]).toMatchObject({ path: asGitPath(root), isMain: true });
    expect(payload.worktrees[1]).toMatchObject({
      path: asGitPath(linked),
      branch: 'feat/panel',
      isMain: false,
      isDetached: false,
    });
  });

  it.skipIf(!hasGit)('creates a worktree on a new branch and announces it', async () => {
    const { root, parent } = await createTempRepo();
    const { app, chatId, user } = await createChatFixture(root);
    const bus = createRealtimeBus();
    const events: RealtimeInvalidateEvent[] = [];
    bus.subscribe(user.id, (event) => events.push(event));
    setRealtimeBusForTests(bus);
    const target = join(parent, 'feature');

    const response = await sendJson(app, 'POST', {
      chatId,
      path: target,
      mode: 'new-branch',
      branch: 'feat/panel',
    });
    const payload = (await response.json()) as GitWorktreeListResponse;

    expect(response.status).toBe(200);
    expect(Value.Check(GitWorktreeListResponseSchema, payload)).toBe(true);
    expect(payload.worktrees.map((worktree) => worktree.path)).toEqual(
      [root, target].map(asGitPath)
    );
    expect(await runFixtureGit(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat/panel');
    // The bus also carries environment events; only the git topic is this route's.
    expect(events.filter((event) => event.topic === gitTopic(chatId))).toEqual([
      { type: 'invalidate', topic: gitTopic(chatId), scopes: ['branches'] },
    ]);
  });

  it.skipIf(!hasGit)('checks an existing branch out into a new worktree', async () => {
    const { root, parent } = await createTempRepo();
    await runFixtureGit(root, ['branch', 'feat/existing']);
    const { app, chatId } = await createChatFixture(root);
    const target = join(parent, 'existing');

    const response = await sendJson(app, 'POST', {
      chatId,
      path: target,
      mode: 'existing-branch',
      branch: 'feat/existing',
    });
    const payload = (await response.json()) as GitWorktreeListResponse;

    expect(response.status).toBe(200);
    expect(payload.worktrees[1]).toMatchObject({
      path: asGitPath(target),
      branch: 'feat/existing',
    });
  });

  it.skipIf(!hasGit)('refuses a path or branch Git would read as an option', async () => {
    const { root } = await createTempRepo();
    const { app, chatId } = await createChatFixture(root);

    const dashedPath = await sendJson(app, 'POST', {
      chatId,
      path: '--force',
      mode: 'new-branch',
      branch: 'feat/panel',
    });
    const dashedBranch = await sendJson(app, 'POST', {
      chatId,
      path: '/tmp/mango-never-created',
      mode: 'new-branch',
      branch: '--detach',
    });

    expect(dashedPath.status).toBe(422);
    expect(await dashedPath.json()).toMatchObject({ code: ERROR_CODES.VALIDATION });
    expect(dashedBranch.status).toBe(422);
  });

  /**
   * "Which row is this chat's own" is decided here, through the same path
   * normalisation the removal guard uses, so the panel never offers a delete the
   * server will refuse.
   */
  it.skipIf(!hasGit)(
    'flags only the worktree the calling chat resolves to as current',
    async () => {
      const { root, parent } = await createTempRepo();
      const linked = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', linked]);
      // Bound to a subdirectory: the chat's root is the linked worktree, not its workdir.
      const nested = join(linked, 'packages');
      await mkdir(nested);
      const { app, chatId, user } = await createChatFixture(nested);
      const mainChatId = await addChat(user.id, root);

      const fromLinked = (await (
        await listWorktrees(app, chatId)
      ).json()) as GitWorktreeListResponse;
      const fromMain = (await (
        await listWorktrees(app, mainChatId)
      ).json()) as GitWorktreeListResponse;

      expect(Value.Check(GitWorktreeListResponseSchema, fromLinked)).toBe(true);
      expect(fromLinked.worktrees.map(({ path, isCurrent }) => [path, isCurrent])).toEqual([
        [asGitPath(root), false],
        [asGitPath(linked), true],
      ]);
      expect(fromMain.worktrees.map(({ path, isCurrent }) => [path, isCurrent])).toEqual([
        [asGitPath(root), true],
        [asGitPath(linked), false],
      ]);
    }
  );

  it.skipIf(!hasGit)('reads ~ in the path as the home folder', async () => {
    const { root } = await createTempRepo();
    const home = await realpath(homedir());
    const folder = `worktree-${crypto.randomUUID()}`;
    const { app, chatId } = await createChatFixture(root);

    try {
      const response = await sendJson(app, 'POST', {
        chatId,
        path: `~/${folder}/x`,
        mode: 'new-branch',
        branch: 'feat/x',
      });
      const payload = (await response.json()) as GitWorktreeListResponse;

      expect(response.status).toBe(200);
      expect(payload.worktrees.map((worktree) => worktree.path)).toEqual([
        asGitPath(root),
        asGitPath(join(home, folder, 'x')),
      ]);
      expect(existsSync(join(root, '~'))).toBe(false);
    } finally {
      await removeFixtureDir({ role: 'git-worktrees', path: join(home, folder) });
    }
  });

  it.skipIf(!hasGit)('refuses a path another worktree already occupies', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    const { app, chatId } = await createChatFixture(root);

    const response = await sendJson(app, 'POST', {
      chatId,
      path: target,
      mode: 'new-branch',
      branch: 'feat/other',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      error: 'That path already exists and is not an empty folder. Choose another path.',
    });

    const retry = await sendJson(app, 'POST', {
      chatId,
      path: join(parent, 'other'),
      mode: 'new-branch',
      branch: 'feat/other',
    });

    expect(retry.status, 'a second try with the same new branch and a free path').toBe(200);
  });

  it.skipIf(!hasGit)('leaves no local copy of a remote branch after a refusal', async () => {
    const { root, parent } = await createTempRepo();
    const clone = join(parent, 'clone');
    await runFixtureGit(root, ['branch', 'only-remote']);
    await runFixtureGit(parent, ['clone', root, clone]);
    const { app, chatId } = await createChatFixture(clone);

    const response = await sendJson(app, 'POST', {
      chatId,
      path: root,
      mode: 'existing-branch',
      branch: 'only-remote',
    });

    expect(response.status).toBe(409);
    expect(await runFixtureGit(clone, ['branch', '--list', 'only-remote'])).toBe('');
  });

  it.skipIf(!hasGit)('keeps a branch that was there before a refused new one', async () => {
    const { root, parent } = await createTempRepo();
    await runFixtureGit(root, ['branch', 'feat/panel']);
    const { app, chatId } = await createChatFixture(root);

    const response = await sendJson(app, 'POST', {
      chatId,
      path: join(parent, 'feature'),
      mode: 'new-branch',
      branch: 'feat/panel',
    });

    expect(response.status).toBe(409);
    await runFixtureGit(root, ['rev-parse', '--verify', 'refs/heads/feat/panel']);
  });

  it.skipIf(!hasGit)(
    'names the branch, not another worktree, when only its name exists',
    async () => {
      const { root, parent } = await createTempRepo();
      await runFixtureGit(root, ['branch', 'feat/panel']);
      const { app, chatId } = await createChatFixture(root);

      const response = await sendJson(app, 'POST', {
        chatId,
        path: join(parent, 'feature'),
        mode: 'new-branch',
        branch: 'feat/panel',
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: ERROR_CODES.CONFLICT,
        error:
          'A branch with that name already exists. Use the existing branch or choose another name.',
      });
    }
  );

  it.skipIf(!hasGit)('says so when another worktree has the branch checked out', async () => {
    const { root, parent } = await createTempRepo();
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', join(parent, 'feature')]);
    const { app, chatId } = await createChatFixture(root);

    const response = await sendJson(app, 'POST', {
      chatId,
      path: join(parent, 'second'),
      mode: 'existing-branch',
      branch: 'feat/panel',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      error: 'That branch is already checked out in another worktree.',
    });
  });

  it.skipIf(!hasGit)('removes a linked worktree and returns the remaining list', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    const { app, chatId } = await createChatFixture(root);

    const response = await sendRemoval(app, { chatId, path: target });
    const payload = (await response.json()) as GitWorktreeListResponse;

    expect(response.status).toBe(200);
    expect(payload.worktrees.map((worktree) => worktree.path)).toEqual([asGitPath(root)]);
  });

  it.skipIf(!hasGit)('refuses to remove the main worktree', async () => {
    const { root } = await createTempRepo();
    const { app, chatId } = await createChatFixture(root);

    const response = await sendRemoval(app, { chatId, path: root });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });
  });

  it.skipIf(!hasGit)('refuses to remove the worktree the calling chat lives in', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    // The chat is bound to the linked worktree, so removing it would delete the
    // directory every later request in this panel resolves against.
    const { app, chatId } = await createChatFixture(target);

    const response = await sendRemoval(app, { chatId, path: target });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });
  });

  /**
   * With two chats on one repository, the calling chat's own worktree was the
   * only one protected. Removing the one a sibling chat is bound to deleted the
   * directory under it, and every later request in that chat's Git and GitHub
   * panels resolved against a path that no longer existed.
   */
  it.skipIf(!hasGit)('refuses to remove a worktree another chat is bound to', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    const { app, chatId, user } = await createChatFixture(root);
    await addChat(user.id, target);

    const response = await sendRemoval(app, { chatId, path: target });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      error: expect.stringContaining('Another chat'),
    });
    // Refused before Git ran: the worktree is still registered and on disk.
    const listed = (await (await listWorktrees(app, chatId)).json()) as GitWorktreeListResponse;
    expect(listed.worktrees.map((worktree) => worktree.path)).toContain(asGitPath(target));
  });

  it.skipIf(!hasGit)(
    'refuses to remove a worktree a sibling chat is bound to by a subdirectory or a respelled path',
    async () => {
      const { root, parent } = await createTempRepo();
      const target = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
      const { app, chatId, user } = await createChatFixture(root);

      for (const spelling of [join(target, 'packages', 'ui'), `${target}/`, `${target}/./`]) {
        const siblingChatId = await addChat(user.id, spelling);

        const response = await sendRemoval(app, { chatId, path: target });

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });
        await getDb().deleteFrom('chats').where('id', '=', siblingChatId).execute();
      }
    }
  );

  /**
   * A stored workdir is whatever spelling the chat was bound with, and Git lists
   * the real path. Compared as strings, a binding through a symlinked directory
   * (a symlinked home, `/tmp` -> `/private/tmp` on macOS) named neither the
   * worktree nor anything below it, so the removal went through and deleted the
   * directory under the sibling chat.
   */
  it.skipIf(!hasGit)(
    'refuses to remove a worktree a sibling chat is bound to through a symlink',
    async () => {
      const { root, parent } = await createTempRepo();
      const target = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
      await mkdir(join(target, 'packages'));
      const alias = join(parent, 'alias');
      await symlink(parent, alias, symlinkType);
      const { app, chatId, user } = await createChatFixture(root);

      for (const spelling of [join(alias, 'feature'), join(alias, 'feature', 'packages')]) {
        const siblingChatId = await addChat(user.id, spelling);

        const response = await sendRemoval(app, { chatId, path: target });

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: ERROR_CODES.CONFLICT,
          error: expect.stringContaining('Another chat'),
        });
        await getDb().deleteFrom('chats').where('id', '=', siblingChatId).execute();
      }
      // Refused before Git ran: the directory the sibling works in is still there.
      expect((await stat(join(target, 'packages'))).isDirectory()).toBe(true);
    }
  );

  /**
   * On a case-insensitive volume (the macOS default) `Feature` and `feature` are
   * one directory, and the posix path rules the runtime reports compare them
   * as two. Only a filesystem that really folds case can show it.
   */
  it.skipIf(!hasGit || !caseInsensitiveTmpdir)(
    'refuses to remove a worktree a sibling chat is bound to under a different casing',
    async () => {
      const { root, parent } = await createTempRepo();
      const target = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
      const { app, chatId, user } = await createChatFixture(root);
      await addChat(user.id, join(parent, 'FEATURE'));

      const response = await sendRemoval(app, { chatId, path: target });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });
    }
  );

  /**
   * The list and the removal guard answer one question. A row the guard would
   * refuse for a sibling chat is flagged in the list, so the panel never offers
   * a delete the server answers with a 409.
   */
  it.skipIf(!hasGit)(
    'flags the worktree a sibling chat is bound to, through the same comparison as the guard',
    async () => {
      const { root, parent } = await createTempRepo();
      const bound = join(parent, 'bound');
      const free = join(parent, 'free');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/bound', bound]);
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/free', free]);
      const alias = join(parent, 'alias');
      await symlink(parent, alias, symlinkType);
      const { app, chatId, user } = await createChatFixture(root);
      await addChat(user.id, join(alias, 'bound'));

      const listed = (await (await listWorktrees(app, chatId)).json()) as GitWorktreeListResponse;
      const refusal = await sendRemoval(app, { chatId, path: bound });
      const removal = await sendRemoval(app, { chatId, path: free });

      expect(Value.Check(GitWorktreeListResponseSchema, listed)).toBe(true);
      expect(
        listed.worktrees.map(({ path, boundByOtherChat }) => [path, boundByOtherChat])
      ).toEqual([
        [asGitPath(root), false],
        [asGitPath(bound), true],
        [asGitPath(free), false],
      ]);
      expect(refusal.status).toBe(409);
      expect(removal.status).toBe(200);
      // The list a removal answers with carries the flag too.
      const remaining = (await removal.json()) as GitWorktreeListResponse;
      expect(remaining.worktrees.find(({ path }) => path === asGitPath(bound))).toMatchObject({
        boundByOtherChat: true,
      });
    }
  );

  it.skipIf(!hasGit)(
    'still removes a worktree when sibling chats are bound only to other directories',
    async () => {
      const { root, parent } = await createTempRepo();
      const target = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
      const { app, chatId, user } = await createChatFixture(root);
      // The main worktree, and a directory that merely shares the name's prefix.
      await addChat(user.id, root);
      await addChat(user.id, join(parent, 'feature-2'));

      const response = await sendRemoval(app, { chatId, path: target });
      const payload = (await response.json()) as GitWorktreeListResponse;

      expect(response.status).toBe(200);
      expect(payload.worktrees.map((worktree) => worktree.path)).toEqual([asGitPath(root)]);
    }
  );

  it.skipIf(!hasGit)('refuses to remove a locked worktree and surfaces the reason', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    await runFixtureGit(root, ['worktree', 'lock', '--reason', 'held for review', target]);
    const { app, chatId } = await createChatFixture(root);

    const response = await sendRemoval(app, { chatId, path: target, force: true });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.CONFLICT,
      details: { stderr: 'held for review' },
    });
  });

  it.skipIf(!hasGit)('keeps uncommitted work until the caller forces the removal', async () => {
    const { root, parent } = await createTempRepo();
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    await writeFile(join(target, 'tracked.txt'), 'local edit\n');
    const { app, chatId } = await createChatFixture(root);

    const refused = await sendRemoval(app, { chatId, path: target });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });

    const forced = await sendRemoval(app, { chatId, path: target, force: true });
    const payload = (await forced.json()) as GitWorktreeListResponse;
    expect(forced.status).toBe(200);
    expect(payload.worktrees.map((worktree) => worktree.path)).toEqual([asGitPath(root)]);
  });

  it.skipIf(!hasGit)('says that a worktree with submodules needs force', async () => {
    const { root, parent } = await createTempRepo();
    const library = join(parent, 'library');
    await initFixtureRepository(library, { files: { 'lib.txt': 'one\n' } });
    await addFixtureSubmodule(root, library, 'vendor');
    const target = join(parent, 'feature');
    await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', target]);
    await runFixtureGit(target, [
      ...['-c', 'protocol.file.allow=always'],
      ...['submodule', 'update', '--init'],
    ]);
    const { app, chatId } = await createChatFixture(root);

    const refused = await sendRemoval(app, { chatId, path: target });
    expect(await refused.json()).toMatchObject({ code: ERROR_CODES.WORKTREE_HAS_SUBMODULES });
    expect(refused.status).toBe(409);

    const forced = await sendRemoval(app, { chatId, path: target, force: true });
    expect(forced.status).toBe(200);
    expect(existsSync(target)).toBe(false);
  });

  it.skipIf(!hasGit)(
    'keeps a detached worktree that gained a commit after it was listed',
    async () => {
      const { root, parent } = await createTempRepo();
      const target = join(parent, 'detached');
      await runFixtureGit(root, ['worktree', 'add', '--detach', target]);
      const { app, chatId } = await createChatFixture(root);
      const listed = await runFixtureGit(target, ['rev-parse', 'HEAD']);
      // No branch holds this commit: removing the worktree would lose it.
      await runFixtureGit(target, ['commit', '--allow-empty', '-m', 'only here']);

      const response = await sendJson(app, 'DELETE', {
        chatId,
        path: target,
        head: listed,
        force: true,
      });

      expect(existsSync(target)).toBe(true);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: ERROR_CODES.WORKTREE_CHANGED });
    }
  );

  it.skipIf(!hasGit)('answers 404 for a path no worktree occupies', async () => {
    const { root, parent } = await createTempRepo();
    const { app, chatId } = await createChatFixture(root);

    const response = await sendRemoval(app, { chatId, path: join(parent, 'absent') });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.NOT_FOUND });
  });

  it.skipIf(!hasGit)(
    'derives one mutation-lock key from the main worktree and from a linked one',
    async () => {
      const { root, parent } = await createTempRepo();
      const linked = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', linked]);

      // Git answers `--git-common-dir` relative to its own working directory, so
      // the main worktree prints `.git` and the linked one prints an absolute
      // path. Unresolved, those are two keys for one repository — and the two
      // `worktree add` calls that share a registry would not serialize.
      const fromMain = await runFixtureGit(root, ['rev-parse', '--git-common-dir']);
      const fromLinked = await runFixtureGit(linked, ['rev-parse', '--git-common-dir']);
      expect(fromMain).not.toBe(fromLinked);

      expect(resolveGitCommonDir(root, fromMain, hostPaths)).toBe(join(root, '.git'));
      expect(resolveGitCommonDir(linked, fromLinked, hostPaths)).toBe(
        resolveGitCommonDir(root, fromMain, hostPaths)
      );
    }
  );

  it.skipIf(!hasGit)(
    'serializes concurrent adds issued from the main and a linked worktree',
    async () => {
      const { root, parent } = await createTempRepo();
      const linked = join(parent, 'feature');
      await runFixtureGit(root, ['worktree', 'add', '-b', 'feat/panel', linked]);
      const { app, chatId, user } = await createChatFixture(root);
      const linkedChatId = await addChat(user.id, linked);

      const [fromMain, fromLinked] = await Promise.all([
        sendJson(app, 'POST', {
          chatId,
          path: join(parent, 'from-main'),
          mode: 'new-branch',
          branch: 'feat/from-main',
        }),
        sendJson(app, 'POST', {
          chatId: linkedChatId,
          path: join(parent, 'from-linked'),
          mode: 'new-branch',
          branch: 'feat/from-linked',
        }),
      ]);

      expect(fromMain.status).toBe(200);
      expect(fromLinked.status).toBe(200);
      // Both registrations survive: the second add read a registry the first had
      // finished writing rather than one it was halfway through.
      const listed = (await (await listWorktrees(app, chatId)).json()) as GitWorktreeListResponse;
      expect(listed.worktrees.map((worktree) => worktree.path).sort()).toEqual(
        [root, linked, join(parent, 'from-main'), join(parent, 'from-linked')].map(asGitPath).sort()
      );
    }
  );
});
