import { afterEach, describe, expect, it } from 'bun:test';
import { realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DEFAULT_APP_SETTINGS } from '@mangostudio/shared/app-settings';
import {
  type CommitResponse,
  GitBranchesResponseSchema,
  type GitCommitDetailsResponse,
  GitCommitDetailsResponseSchema,
  type GitDiffResponse,
  GitDiffResponseSchema,
  type GitHeadMessageResponse,
  GitHeadMessageResponseSchema,
  type GitHistoryResponse,
  GitHistoryResponseSchema,
  type GitRepoState,
  GitRepoStateSchema,
} from '@mangostudio/shared/git';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { updateAppSettings } from '../../../src/modules/app-settings/application/app-settings-service';
import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { insertTestChat, insertTestUser } from '../../support/factories';
import {
  configureFixtureRepository,
  initFixtureRepository,
  runFixtureGit,
} from '../../support/git-repository';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
const canSignWithSsh = hasGit && Bun.which('ssh-keygen') !== null;
/**
 * Every git-backed case spawns real subprocesses, and `git-cli.ts` already gives each
 * command a 15s budget of its own. The test budget must sit above that so a hung command
 * surfaces as the route's own timeout error instead of an opaque "test timed out".
 */
const GIT_NAVIGATION_TIMEOUT_MS = 30_000;
let restoreAuth: (() => void) | null = null;

/** Narrows an optional fixture value so call sites do not need an unchecked cast. */
function required<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`Expected ${label} to be present`);
  return value;
}

function tempDirectory(prefix: string): Promise<string> {
  return realpath(makeFixtureDir(prefix));
}

async function createTempRepo(): Promise<string> {
  const path = await tempDirectory('mango-git-navigation-');
  await initFixtureRepository(path, { branch: 'main' });
  return path;
}

/**
 * Signs every commit in `workdir` and has Git show the signature of each one it
 * prints, the way `log.showSignature = true` does in a user's own configuration.
 */
async function showSignaturesOfSignedCommits(workdir: string): Promise<void> {
  const key = join(await tempDirectory('mango-git-signing-key-'), 'signing');
  const keygen = Bun.spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key]);
  expect(await keygen.exited, '(ssh-keygen): expected exit 0').toBe(0);
  await runFixtureGit(workdir, ['config', 'gpg.format', 'ssh']);
  await runFixtureGit(workdir, ['config', 'user.signingKey', `${key}.pub`]);
  await runFixtureGit(workdir, ['config', 'commit.gpgSign', 'true']);
  await runFixtureGit(workdir, ['config', 'log.showSignature', 'true']);
}

async function createRouteFixture(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = authenticated.restore;
  return { app: authenticated.app, chatId: chat.id, user };
}

type TestApp = ReturnType<typeof createAuthenticatedApiTestApp>['app'];

function postJson(app: TestApp, path: string, body: unknown) {
  return app.handle(jsonRequest(path, 'POST', body));
}

function getRoute(app: TestApp, path: string, query: Record<string, string>) {
  const url = new URL(`http://localhost${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return app.handle(new Request(url.toString()));
}

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

const makeFixtureDir = useFixtureDirs('git-navigation');

describe('Git navigation routes', () => {
  it.skipIf(!hasGit)(
    'lists, creates, and safely switches local branches',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'shared.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'shared.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      const { app, chatId } = await createRouteFixture(workdir);

      const optionInjection = await postJson(app, '/git/branches/switch', {
        chatId,
        name: '--detach',
      });
      expect(optionInjection.status).toBe(422);
      expect(await runFixtureGit(workdir, ['branch', '--show-current'])).toBe('main');

      const created = await postJson(app, '/git/branches', { chatId, name: 'feat/navigation' });
      expect(created.status).toBe(200);
      const createdPayload = (await created.json()) as GitRepoState;
      expect(Value.Check(GitRepoStateSchema, createdPayload)).toBe(true);
      expect(createdPayload).toMatchObject({
        state: 'repo',
        status: { branch: { name: 'feat/navigation' } },
      });

      await writeFile(join(workdir, 'shared.txt'), 'feature\n');
      await runFixtureGit(workdir, ['add', 'shared.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'feature version']);
      expect((await postJson(app, '/git/branches/switch', { chatId, name: 'main' })).status).toBe(
        200
      );

      const listed = await getRoute(app, '/git/branches', { chatId });
      expect(listed.status).toBe(200);
      const listedPayload = await listed.json();
      expect(Value.Check(GitBranchesResponseSchema, listedPayload)).toBe(true);
      expect(listedPayload).toMatchObject({
        branches: [
          { name: 'main', current: true },
          { name: 'feat/navigation', current: false },
        ],
      });

      await writeFile(join(workdir, 'shared.txt'), 'local work\n');
      const blocked = await postJson(app, '/git/branches/switch', {
        chatId,
        name: 'feat/navigation',
      });
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({
        code: 'CHECKOUT_BLOCKED',
        details: { paths: 'shared.txt' },
      });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'paginates history and returns worktree, staged, and commit diffs',
    async () => {
      const workdir = await createTempRepo();
      // Staging once up front lets every commit use `-a`, halving the git spawns this
      // fixture needs while keeping the same 22-commit history over `history.ts`.
      await writeFile(join(workdir, 'history.ts'), 'export const value = 0;\n');
      await runFixtureGit(workdir, ['add', 'history.ts']);
      for (let index = 0; index < 22; index++) {
        await writeFile(join(workdir, 'history.ts'), `export const value = ${index};\n`);
        await runFixtureGit(workdir, ['commit', '-a', '-m', `history ${index}`]);
      }
      const { app, chatId } = await createRouteFixture(workdir);

      const firstPage = await getRoute(app, '/git/history', { chatId });
      expect(firstPage.status).toBe(200);
      const firstPayload = (await firstPage.json()) as GitHistoryResponse;
      expect(Value.Check(GitHistoryResponseSchema, firstPayload)).toBe(true);
      expect(firstPayload.commits).toHaveLength(20);
      expect(firstPayload.nextCursor).toBe('20');

      const secondPage = await getRoute(app, '/git/history', {
        chatId,
        cursor: required(firstPayload.nextCursor, 'history nextCursor'),
      });
      expect(secondPage.status).toBe(200);
      const secondPayload = (await secondPage.json()) as GitHistoryResponse;
      expect(Value.Check(GitHistoryResponseSchema, secondPayload)).toBe(true);
      expect(secondPayload.commits).toHaveLength(2);
      expect(secondPayload.nextCursor).toBeUndefined();

      const selectedHash = required(firstPayload.commits[0]?.hash, 'newest commit hash');
      const details = await getRoute(app, '/git/commit', { chatId, hash: selectedHash });
      expect(details.status).toBe(200);
      const detailsPayload = (await details.json()) as GitCommitDetailsResponse;
      expect(Value.Check(GitCommitDetailsResponseSchema, detailsPayload)).toBe(true);
      expect(detailsPayload.files).toContainEqual(
        expect.objectContaining({ path: 'history.ts', status: 'modified' })
      );

      await writeFile(join(workdir, 'history.ts'), 'export const value = 100;\n');
      const worktreeDiff = await getRoute(app, '/git/diff', { chatId, path: 'history.ts' });
      expect(worktreeDiff.status).toBe(200);
      const worktreePayload = (await worktreeDiff.json()) as GitDiffResponse;
      expect(Value.Check(GitDiffResponseSchema, worktreePayload)).toBe(true);
      expect(worktreePayload.diff).toContain('+export const value = 100;');

      await runFixtureGit(workdir, ['add', 'history.ts']);
      const stagedDiff = await getRoute(app, '/git/diff', {
        chatId,
        path: 'history.ts',
        staged: 'true',
      });
      expect(stagedDiff.status).toBe(200);
      const stagedPayload = (await stagedDiff.json()) as GitDiffResponse;
      expect(Value.Check(GitDiffResponseSchema, stagedPayload)).toBe(true);
      expect(stagedPayload.diff).toContain('+export const value = 100;');

      const commitDiff = await getRoute(app, '/git/diff', {
        chatId,
        path: 'history.ts',
        commit: selectedHash,
      });
      expect(commitDiff.status).toBe(200);
      const commitPayload = (await commitDiff.json()) as GitDiffResponse;
      expect(Value.Check(GitDiffResponseSchema, commitPayload)).toBe(true);
      expect(commitPayload.diff).toContain('+export const value = 21;');

      await writeFile(join(workdir, 'untracked.ts'), 'export const untracked = true;\n');
      const untrackedDiff = await getRoute(app, '/git/diff', { chatId, path: 'untracked.ts' });
      expect(untrackedDiff.status).toBe(200);
      const untrackedPayload = (await untrackedDiff.json()) as GitDiffResponse;
      expect(Value.Check(GitDiffResponseSchema, untrackedPayload)).toBe(true);
      expect(untrackedPayload.diff).toContain('+export const untracked = true;');

      await runFixtureGit(workdir, ['restore', '--staged', '--worktree', 'history.ts']);
      await runFixtureGit(workdir, ['mv', 'history.ts', 'renamed-history.ts']);
      await runFixtureGit(workdir, ['commit', '-m', 'rename history']);
      const renameHash = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
      // SHA-1 repos yield 40 hex chars, SHA-256 repos 64; accept either object format.
      expect(renameHash).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
      const renameResponse = await getRoute(app, '/git/commit', { chatId, hash: renameHash });
      expect(renameResponse.status).toBe(200);
      const renameDetails = (await renameResponse.json()) as GitCommitDetailsResponse;
      expect(Value.Check(GitCommitDetailsResponseSchema, renameDetails)).toBe(true);
      expect(renameDetails.commit.changedFiles).toBe(1);
      expect(renameDetails.files).toContainEqual(
        expect.objectContaining({
          path: 'renamed-history.ts',
          oldPath: 'history.ts',
          status: 'renamed',
        })
      );
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'reads the HEAD message and strips sign-off only when the setting adds it back',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'amend.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'amend.txt']);
      await runFixtureGit(workdir, [
        'commit',
        '-m',
        'feat(git): land the panel',
        '-m',
        'Explain the change.\n\nSigned-off-by: Co Author <co-author@mangostudio.test>\nSigned-off-by: Fixture <fixture@mangostudio.test>',
      ]);
      const { app, chatId, user } = await createRouteFixture(workdir);

      const preserved = await getRoute(app, '/git/head-message', { chatId });
      expect(preserved.status).toBe(200);
      const preservedPayload = (await preserved.json()) as GitHeadMessageResponse;
      expect(Value.Check(GitHeadMessageResponseSchema, preservedPayload)).toBe(true);
      expect(preservedPayload.hash).toBe(await runFixtureGit(workdir, ['rev-parse', 'HEAD']));
      expect(preservedPayload.title).toBe('feat(git): land the panel');
      expect(preservedPayload.body).toBe(
        'Explain the change.\n\nSigned-off-by: Co Author <co-author@mangostudio.test>\nSigned-off-by: Fixture <fixture@mangostudio.test>'
      );

      await updateAppSettings(getDb(), user.id, {
        ...DEFAULT_APP_SETTINGS,
        gitSettings: { ...DEFAULT_APP_SETTINGS.gitSettings, signOff: true },
      });

      // Only this committer's trailer goes: `--signoff` re-adds that one, and a
      // co-signer dropped here could never be recovered by the form.
      const stripped = await getRoute(app, '/git/head-message', { chatId });
      expect(stripped.status).toBe(200);
      const strippedPayload = (await stripped.json()) as GitHeadMessageResponse;
      expect(strippedPayload.title).toBe('feat(git): land the panel');
      expect(strippedPayload.body).toBe(
        'Explain the change.\n\nSigned-off-by: Co Author <co-author@mangostudio.test>'
      );

      const amended = await postJson(app, '/git/commit', {
        chatId,
        title: strippedPayload.title,
        body: strippedPayload.body,
        amend: strippedPayload.hash,
      });
      expect(amended.status).toBe(200);
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%B'])).toBe(
        'feat(git): land the panel\n\nExplain the change.\n\nSigned-off-by: Co Author <co-author@mangostudio.test>\nSigned-off-by: Fixture <fixture@mangostudio.test>'
      );
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!canSignWithSsh)(
    'reads signed commits without the signature lines log.showSignature adds',
    async () => {
      const workdir = await createTempRepo();
      await showSignaturesOfSignedCommits(workdir);
      await writeFile(join(workdir, 'signed.txt'), 'signed\n');
      await runFixtureGit(workdir, ['add', 'signed.txt']);
      const { app, chatId } = await createRouteFixture(workdir);

      const committed = await postJson(app, '/git/commit', { chatId, title: 'signed commit' });
      const { hash } = (await committed.json()) as CommitResponse;
      const head = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
      const shown = await runFixtureGit(workdir, ['log', '-1', '--format=%H']);
      expect(shown, 'expected Git to print a signature before the hash').not.toBe(head);

      const read = async (path: string, query: Record<string, string> = {}) => {
        const response = await getRoute(app, path, { chatId, ...query });
        return { status: response.status, body: (await response.json()) as unknown };
      };
      const history = await read('/git/history');
      const headMessage = await read('/git/head-message');
      const details = await read('/git/commit', { hash: head });
      const diff = await read('/git/diff', { path: 'signed.txt', commit: head });

      expect
        .soft(hash, `(new commit): expected hash: ${head} | received: ${JSON.stringify(hash)}`)
        .toBe(head);
      expect.soft(history, '(history): expected the one signed commit').toMatchObject({
        status: 200,
        body: { commits: [{ hash: head, subject: 'signed commit' }] },
      });
      expect.soft(headMessage, '(head message): expected the signed commit').toMatchObject({
        status: 200,
        body: { hash: head, title: 'signed commit' },
      });
      expect.soft(details, '(commit details): expected the signed commit').toMatchObject({
        status: 200,
        body: { commit: { hash: head, subject: 'signed commit' } },
      });
      expect((diff.body as GitDiffResponse).diff).toStartWith('diff --git');
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'reports a repository without commits as an amend without HEAD',
    async () => {
      const workdir = await createTempRepo();
      const { app, chatId } = await createRouteFixture(workdir);

      const response = await getRoute(app, '/git/head-message', { chatId });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'AMEND_WITHOUT_HEAD' });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'accepts a leased force push after an amend and rejects it once the peer moves',
    async () => {
      const remote = await tempDirectory('mango-git-lease-remote-');
      await runFixtureGit(remote, ['init', '--bare', '-b', 'main']);
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'leased.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'leased.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);
      const { app, chatId } = await createRouteFixture(workdir);
      expect((await postJson(app, '/git/push', { chatId })).status).toBe(200);

      await runFixtureGit(workdir, ['commit', '--amend', '-m', 'base, reworded']);
      const rejected = await postJson(app, '/git/push', { chatId });
      expect(rejected.status).toBe(409);
      const seen = await runFixtureGit(remote, ['rev-parse', 'main']);
      expect(await rejected.json()).toMatchObject({
        code: 'HISTORY_DIVERGED',
        details: { tip: seen },
      });

      const leased = await postJson(app, '/git/push', { chatId, force: seen });
      expect(leased.status).toBe(200);
      expect(Value.Check(GitRepoStateSchema, await leased.json())).toBe(true);
      expect(await runFixtureGit(remote, ['log', '-1', '--format=%s', 'main'])).toBe(
        'base, reworded'
      );

      // A peer commit the clone has not fetched invalidates the lease, which is
      // the whole point of preferring it over a plain --force.
      const peerParent = await tempDirectory('mango-git-lease-peer-');
      await runFixtureGit(peerParent, ['clone', remote, 'peer']);
      const peer = join(peerParent, 'peer');
      await configureFixtureRepository(peer);
      await writeFile(join(peer, 'peer.txt'), 'peer\n');
      await runFixtureGit(peer, ['add', 'peer.txt']);
      await runFixtureGit(peer, ['commit', '-m', 'peer ahead']);
      await runFixtureGit(peer, ['push']);
      await runFixtureGit(workdir, ['commit', '--amend', '-m', 'base, reworded twice']);

      const refused = await postJson(app, '/git/push', { chatId });
      const { details } = (await refused.json()) as { details: { tip: string } };
      // An editor or an agent fetches while the dialog is open. The tracking ref now
      // matches the remote, which is all an unnamed lease compares.
      await runFixtureGit(workdir, ['fetch']);

      const staleLease = await postJson(app, '/git/push', { chatId, force: details.tip });
      expect(await runFixtureGit(remote, ['log', '-1', '--format=%s', 'main'])).toBe('peer ahead');
      expect(staleLease.status).toBe(409);
      expect(await staleLease.json()).toMatchObject({ code: 'REMOTE_CHANGED' });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit).each([
    ['the upstream, under another name', { 'push.default': 'upstream' }, 'main'],
    ['the branch of the same name', { 'push.default': 'current' }, 'work'],
    ['a push refspec', { 'remote.origin.push': 'refs/heads/*:refs/heads/mine/*' }, 'mine/work'],
  ])(
    'force pushes to %s',
    async (_destination, config, remoteBranch) => {
      const remote = await tempDirectory('mango-git-lease-ref-');
      await runFixtureGit(remote, ['init', '--bare', '-b', 'main']);
      const workdir = await createTempRepo();
      await runFixtureGit(workdir, ['commit', '--allow-empty', '-m', 'base']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);
      await runFixtureGit(workdir, ['push', 'origin', 'HEAD:refs/heads/main']);
      await runFixtureGit(workdir, ['push', 'origin', `HEAD:refs/heads/${remoteBranch}`]);
      await runFixtureGit(workdir, ['checkout', '-b', 'work', '--track', 'origin/main']);
      for (const [key, value] of Object.entries(config)) {
        await runFixtureGit(workdir, ['config', key, value]);
      }
      const { app, chatId } = await createRouteFixture(workdir);
      await runFixtureGit(workdir, ['commit', '--amend', '--allow-empty', '-m', 'reworded']);
      const refused = await postJson(app, '/git/push', { chatId });
      const { details } = (await refused.json()) as { details: { tip: string } };

      const forced = await postJson(app, '/git/push', { chatId, force: details.tip });

      expect(forced.status).toBe(200);
      expect(await runFixtureGit(remote, ['log', '-1', '--format=%s', remoteBranch])).toBe(
        'reworded'
      );
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'refuses a leased force push on a branch that has no upstream',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'unpublished.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'unpublished.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      const { app, chatId } = await createRouteFixture(workdir);

      const response = await postJson(app, '/git/push', { chatId, force: 'a'.repeat(40) });

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ code: 'VALIDATION' });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'keeps diff reads inside the repository root',
    async () => {
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'tracked.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'tracked.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);

      const outside = await tempDirectory('mango-git-outside-');
      await writeFile(join(outside, 'secret.txt'), 'TOPSECRET\n');
      // An untracked directory symlink escapes a purely lexical containment check,
      // and `git diff --no-index` follows it where Git's own worktree walk will not.
      await symlink(outside, join(workdir, 'escape'));

      const { app, chatId } = await createRouteFixture(workdir);

      const traversal = await getRoute(app, '/git/diff', { chatId, path: '../secret.txt' });
      expect(traversal.status).toBe(422);

      const viaSymlink = await getRoute(app, '/git/diff', { chatId, path: 'escape/secret.txt' });
      expect(viaSymlink.status).toBe(422);
      expect(JSON.stringify(await viaSymlink.json())).not.toContain('TOPSECRET');
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'shows untracked files and never the ones Git does not report',
    async () => {
      const workdir = await createTempRepo();
      const put = (path: string, text: string) => Bun.write(join(workdir, path), `${text}\n`);
      await put('.gitignore', '.env\nbuild/');
      await runFixtureGit(workdir, ['add', '.gitignore']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', 'https://u:PRIVATE@git.test/r']);

      const library = await createTempRepo();
      await writeFile(join(library, 'lib.txt'), 'base\n');
      await runFixtureGit(library, ['add', 'lib.txt']);
      await runFixtureGit(library, ['commit', '-m', 'base']);
      const addSubmodule = ['submodule', 'add', library, 'submodule'];
      await runFixtureGit(workdir, ['-c', 'protocol.file.allow=always', ...addSubmodule]);
      await runFixtureGit(workdir, ['commit', '-m', 'submodule']);
      await runFixtureGit(workdir, ['worktree', 'add', 'linked']);
      await initFixtureRepository(join(workdir, 'nested'), { branch: 'main' });

      const hidden = [
        '.env',
        'build/out.txt',
        'folder/.env',
        'submodule/new.txt',
        'linked/new.txt',
        'nested/new.txt',
      ];
      for (const path of hidden) await put(path, 'PRIVATE');
      await put('folder/deep/new.txt', 'visible');
      await symlink('.env', join(workdir, 'link'));

      const { app, chatId } = await createRouteFixture(workdir);
      const readDiff = async (path: string) => {
        const response = await getRoute(app, '/git/diff', { chatId, path });
        expect(response.status, `(git diff ${path}): expected status 200`).toBe(200);
        return ((await response.json()) as GitDiffResponse).diff;
      };

      const gitFiles = ['.git/config', 'submodule/.git', 'linked/.git', 'nested/.git/config'];
      const respelled = ['./.env', 'folder/../.env', 'folder/', 'nested/'];
      for (const path of [...hidden, ...gitFiles, ...respelled]) {
        expect(await readDiff(path), `(git diff ${path}): expected no content`).toBe('');
      }

      expect(await readDiff('folder/deep/new.txt')).toContain('+visible');
      const link = await readDiff('link');
      expect(link).toContain('+.env');
      expect(link).not.toContain('PRIVATE');

      // From inside the linked worktree its own files are the repository's.
      const linked = await createRouteFixture(join(workdir, 'linked'));
      const inLinked = async (path: string) =>
        await (await getRoute(linked.app, '/git/diff', { chatId: linked.chatId, path })).json();
      expect(await inLinked('new.txt')).toMatchObject({
        diff: expect.stringContaining('+PRIVATE'),
      });
      expect(await inLinked('.git')).toMatchObject({ diff: '' });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'never shows the files of the hub when the home directory is the repository',
    async () => {
      const home = await tempDirectory('mango-git-home-');
      await initFixtureRepository(home, { branch: 'main' });
      await Bun.write(join(home, '.mango', 'run', 'server.json'), 'PRIVATE\n');
      await Bun.write(join(home, '.bashrc'), 'visible\n');
      const { app, chatId } = await createRouteFixture(home);
      const previous = process.env.MANGO_HOME;
      process.env.MANGO_HOME = join(home, '.mango');
      try {
        const own = await getRoute(app, '/git/diff', { chatId, path: '.mango/run/server.json' });
        expect(await own.json()).toMatchObject({ diff: '' });
        const other = await getRoute(app, '/git/diff', { chatId, path: '.bashrc' });
        expect(await other.json()).toMatchObject({ diff: expect.stringContaining('+visible') });
      } finally {
        if (previous === undefined) delete process.env.MANGO_HOME;
        else process.env.MANGO_HOME = previous;
      }
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  it.skipIf(!hasGit)(
    'pushes, fetches, pulls fast-forward, and rejects divergence',
    async () => {
      const remote = await tempDirectory('mango-git-remote-');
      await runFixtureGit(remote, ['init', '--bare', '-b', 'main']);
      const workdir = await createTempRepo();
      await writeFile(join(workdir, 'remote.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'remote.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);
      const { app, chatId } = await createRouteFixture(workdir);

      const firstPush = await postJson(app, '/git/push', { chatId });
      expect(firstPush.status).toBe(200);
      expect(Value.Check(GitRepoStateSchema, await firstPush.json())).toBe(true);
      expect(await runFixtureGit(workdir, ['rev-parse', '--abbrev-ref', '@{upstream}'])).toBe(
        'origin/main'
      );

      const peerParent = await tempDirectory('mango-git-peer-');
      await runFixtureGit(peerParent, ['clone', remote, 'peer']);
      const peer = join(peerParent, 'peer');
      await configureFixtureRepository(peer);
      await writeFile(join(peer, 'remote.txt'), 'remote ahead\n');
      await runFixtureGit(peer, ['add', 'remote.txt']);
      await runFixtureGit(peer, ['commit', '-m', 'remote ahead']);
      await runFixtureGit(peer, ['push']);

      const fetched = await postJson(app, '/git/fetch', { chatId, prune: true });
      expect(fetched.status).toBe(200);
      const fetchedPayload = (await fetched.json()) as GitRepoState;
      expect(Value.Check(GitRepoStateSchema, fetchedPayload)).toBe(true);
      expect(fetchedPayload).toMatchObject({
        state: 'repo',
        status: { branch: { behind: 1 } },
      });
      expect((await postJson(app, '/git/pull', { chatId })).status).toBe(200);
      expect(await runFixtureGit(workdir, ['show', 'HEAD:remote.txt'])).toBe('remote ahead');

      await writeFile(join(workdir, 'local.txt'), 'local\n');
      await runFixtureGit(workdir, ['add', 'local.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'local ahead']);
      await writeFile(join(peer, 'peer.txt'), 'peer\n');
      await runFixtureGit(peer, ['add', 'peer.txt']);
      await runFixtureGit(peer, ['commit', '-m', 'peer ahead']);
      await runFixtureGit(peer, ['push']);

      const nonFastForward = await postJson(app, '/git/pull', { chatId });
      expect(nonFastForward.status).toBe(409);
      expect(await nonFastForward.json()).toMatchObject({ code: 'NON_FAST_FORWARD' });

      const divergedPush = await postJson(app, '/git/push', { chatId });
      expect(divergedPush.status).toBe(409);
      expect(await divergedPush.json()).toMatchObject({ code: 'HISTORY_DIVERGED' });
    },
    GIT_NAVIGATION_TIMEOUT_MS
  );

  describe.skipIf(!hasGit)('a pull with something staged', () => {
    /** A clone one commit behind its remote, with a staged change to a tracked file. */
    async function createStagedClone() {
      const remote = await tempDirectory('mango-git-remote-');
      await runFixtureGit(remote, ['init', '--bare', '-b', 'main']);
      const workdir = await createTempRepo();
      await runFixtureGit(workdir, ['checkout', '-B', 'main']);
      await writeFile(join(workdir, 'mine.txt'), 'base\n');
      await runFixtureGit(workdir, ['add', 'mine.txt']);
      await runFixtureGit(workdir, ['commit', '-m', 'base']);
      await runFixtureGit(workdir, ['remote', 'add', 'origin', remote]);
      await runFixtureGit(workdir, ['push', '-u', 'origin', 'main']);
      const theirs = ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'theirs'];
      const commit = await runFixtureGit(workdir, theirs);
      await runFixtureGit(workdir, ['push', 'origin', `${commit}:refs/heads/main`]);
      await writeFile(join(workdir, 'mine.txt'), 'staged\n');
      await runFixtureGit(workdir, ['add', 'mine.txt']);
      return { workdir, commit, ...(await createRouteFixture(workdir)) };
    }

    it.each(['pull.rebase', 'merge.autostash'])('keeps it staged with %s set', async (setting) => {
      const { app, chatId, workdir, commit } = await createStagedClone();
      await runFixtureGit(workdir, ['config', setting, 'true']);

      const pulled = await postJson(app, '/git/pull', { chatId });

      expect(await pulled.json()).toMatchObject({
        state: 'repo',
        status: { staged: [{ path: 'mine.txt' }], unstaged: [], branch: { behind: 0 } },
      });
      expect(await runFixtureGit(workdir, ['rev-parse', 'HEAD'])).toBe(commit);
    });

    it('names the merge that has to be committed first', async () => {
      const { app, chatId, workdir } = await createStagedClone();
      const head = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
      await writeFile(join(workdir, '.git', 'MERGE_HEAD'), `${head}\n`);

      const refused = await postJson(app, '/git/pull', { chatId });

      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'merge' },
      });
    });
  });

  it('enforces authentication and chat ownership on navigation routes', async () => {
    const unauthenticated = createApiTestApp(gitRoutes);
    const unauthorized = await Promise.all([
      getRoute(unauthenticated, '/git/branches', { chatId: 'chat-1' }),
      getRoute(unauthenticated, '/git/history', { chatId: 'chat-1' }),
      postJson(unauthenticated, '/git/push', { chatId: 'chat-1' }),
    ]);
    for (const response of unauthorized) expect(response.status).toBe(401);

    const [requestingUser, owner] = await Promise.all([insertTestUser(), insertTestUser()]);
    const foreignChat = await insertTestChat(owner.id);
    const authenticated = createAuthenticatedApiTestApp(requestingUser, gitRoutes);
    restoreAuth = authenticated.restore;
    const forbidden = await Promise.all([
      getRoute(authenticated.app, '/git/branches', { chatId: foreignChat.id }),
      getRoute(authenticated.app, '/git/history', { chatId: foreignChat.id }),
      postJson(authenticated.app, '/git/fetch', { chatId: foreignChat.id }),
    ]);
    for (const response of forbidden) expect(response.status).toBe(403);
  });

  it('returns conflict when navigation routes require a bound workdir', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
    restoreAuth = authenticated.restore;

    const response = await getRoute(authenticated.app, '/git/branches', { chatId: chat.id });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Chat has no working directory',
      code: 'CONFLICT',
    });
  });

  it('returns not found when the chat id does not exist', async () => {
    const user = await insertTestUser();
    const authenticated = createAuthenticatedApiTestApp(user, gitRoutes);
    restoreAuth = authenticated.restore;

    const response = await getRoute(authenticated.app, '/git/branches', {
      chatId: 'chat-does-not-exist',
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Chat not found', code: 'NOT_FOUND' });
  });
});
