import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import type { GitOperation, GitStatus } from '@mangostudio/shared/git';

import { gitRoutes } from '../../../src/modules/git/http/git-routes';
import { getRuntimeClient } from '../../../src/services/runtime-client';
import { insertTestChat, insertTestUser } from '../../support/factories';
import { gitFixtureEnv } from '../../support/git-fixture-env';
import { initFixtureRepository, runFixtureGit } from '../../support/git-repository';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { useFixtureDirs } from '../../support/remove-fixture-dir';

const hasGit = Bun.which('git') !== null;
/** `git refs migrate` came after reftable itself. */
const hasReftable =
  hasGit && Bun.spawnSync(['git', 'refs', 'migrate', '-h']).stdout.includes('--ref-format');
const makeFixtureDir = useFixtureDirs('mango-git-operation-');
let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

/** Runs a Git command that is expected to stop: on a conflict, or where it was told to. */
async function stoppingGit(cwd: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    env: { ...gitFixtureEnv(), GIT_EDITOR: 'true', ...env },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await child.exited;
}

async function commitFile(cwd: string, file: string, content: string, message: string) {
  await writeFile(join(cwd, file), content);
  await runFixtureGit(cwd, ['add', file]);
  await runFixtureGit(cwd, ['commit', '-m', message]);
}

/**
 * `main` and `topic` both changed line one of `a.txt`; `topic` is by Alice. The
 * checkout is on `main`.
 */
async function createDivergedRepo(): Promise<string> {
  const workdir = await realpath(makeFixtureDir());
  await initFixtureRepository(workdir, { branch: 'main', files: { 'a.txt': 'one\n' } });
  await runFixtureGit(workdir, ['switch', '-c', 'topic']);
  await writeFile(join(workdir, 'a.txt'), 'topic\n');
  await runFixtureGit(workdir, [
    'commit',
    '-am',
    'topic change',
    '--author=Alice <alice@mangostudio.test>',
  ]);
  await runFixtureGit(workdir, ['switch', 'main']);
  await commitFile(workdir, 'a.txt', 'main\n', 'main change');
  return workdir;
}

/** A rebase of `topic` onto `main`, stopped on the conflict. */
async function startRebase(workdir: string, ...options: string[]) {
  await runFixtureGit(workdir, ['switch', 'topic']);
  await stoppingGit(workdir, ['rebase', ...options, 'main']);
}

/** A `git am` of `topic` on `main`, stopped on the conflict. */
async function startAm(workdir: string) {
  const patch = join(await realpath(makeFixtureDir()), 'topic.patch');
  const text = await runFixtureGit(workdir, ['format-patch', '-1', '--stdout', 'topic']);
  await writeFile(patch, `${text}\n`);
  await stoppingGit(workdir, ['am', patch]);
}

async function resolve(workdir: string, content = 'main and topic\n') {
  await writeFile(join(workdir, 'a.txt'), content);
  await runFixtureGit(workdir, ['add', 'a.txt']);
}

async function createClient(workdir: string) {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id, { workdir });
  const { app, restore } = createAuthenticatedApiTestApp(user, gitRoutes);
  restoreAuth = restore;
  const post = async (path: string, body: object) => {
    const response = await app.handle(
      jsonRequest(path, 'POST', { chatId: chat.id, ...body }) as Request
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const readStatus = async () => {
    const response = await app.handle(new Request(`http://localhost/git/state?chatId=${chat.id}`));
    return ((await response.json()) as { status: GitStatus }).status;
  };
  return { userId: user.id, post, readStatus };
}

describe.skipIf(!hasGit)('the Git operation in progress', () => {
  it.each<[string, (workdir: string) => Promise<unknown>, GitOperation | undefined]>([
    ['nothing', async () => {}, undefined],
    ['a merge', (w) => stoppingGit(w, ['merge', 'topic']), { kind: 'merge' }],
    ['a cherry-pick', (w) => stoppingGit(w, ['cherry-pick', 'topic']), { kind: 'cherry-pick' }],
    [
      'a revert',
      async (w) => {
        await commitFile(w, 'a.txt', 'later\n', 'later');
        await stoppingGit(w, ['revert', 'HEAD~1']);
      },
      { kind: 'revert' },
    ],
    ['a rebase', (w) => startRebase(w), { kind: 'rebase', replaying: true }],
    ['a rebase --apply', (w) => startRebase(w, '--apply'), { kind: 'rebase', replaying: true }],
    [
      'a rebase stopped at edit',
      async (w) => {
        await stoppingGit(w, ['rebase', '-i', 'HEAD~1'], {
          GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/',
        });
      },
      { kind: 'rebase' },
    ],
    [
      'a rebase stopped by a failed exec',
      (w) => stoppingGit(w, ['rebase', '--exec', 'false', 'HEAD~1']),
      { kind: 'rebase' },
    ],
    [
      'a squash that conflicts',
      async (w) => {
        await commitFile(w, 'a.txt', 'x\n', 'x');
        await commitFile(w, 'a.txt', 'y\n', 'y');
        await commitFile(w, 'a.txt', 'z\n', 'z');
        await stoppingGit(w, ['rebase', '-i', 'HEAD~3'], {
          GIT_SEQUENCE_EDITOR: 'sed -i.bak -e 2s/^pick/drop/ -e 3s/^pick/squash/',
        });
      },
      { kind: 'rebase', replaying: true },
    ],
    ['a git am', startAm, { kind: 'am', replaying: true }],
    [
      'a git am on a branch with no commit yet',
      async (w) => {
        await runFixtureGit(w, ['switch', '--orphan', 'empty']);
        await startAm(w);
      },
      { kind: 'am', replaying: true },
    ],
    [
      'a cherry-pick of two commits after its first was committed by hand',
      async (w) => {
        await runFixtureGit(w, ['switch', '-c', 'other', 'main~1']);
        await commitFile(w, 'b.txt', 'b\n', 'b');
        await runFixtureGit(w, ['switch', 'main']);
        await stoppingGit(w, ['cherry-pick', 'topic', 'other']);
        await resolve(w);
        await runFixtureGit(w, ['commit', '-m', 'by hand']);
      },
      { kind: 'cherry-pick', betweenCommits: true },
    ],
    [
      'a rebase whose stopped commit was made by hand',
      async (w) => {
        await startRebase(w);
        await resolve(w);
        await runFixtureGit(w, ['commit', '-m', 'by hand']);
      },
      { kind: 'rebase' },
    ],
    [
      'a rebase in a repository that colours all output',
      async (w) => {
        await runFixtureGit(w, ['config', 'color.ui', 'always']);
        await startRebase(w);
      },
      { kind: 'rebase', replaying: true },
    ],
  ])('reports %s', async (_case, start, expected) => {
    const workdir = await createDivergedRepo();
    await start(workdir);
    const { readStatus } = await createClient(workdir);

    expect((await readStatus()).operation).toEqual(expected as GitOperation);
  });

  it('reports the operation of the linked worktree the chat is in, not of the main one', async () => {
    const workdir = await createDivergedRepo();
    const linked = join(await realpath(makeFixtureDir()), 'linked');
    await runFixtureGit(workdir, ['worktree', 'add', linked, 'topic']);
    await stoppingGit(linked, ['rebase', 'main']);

    const inLinked = await createClient(linked);
    expect((await inLinked.readStatus()).operation).toEqual({ kind: 'rebase', replaying: true });
    restoreAuth?.();
    const inMain = await createClient(workdir);
    expect((await inMain.readStatus()).operation).toBeUndefined();
  });

  it('adds one Git process to a state read, staged changes or not', async () => {
    const workdir = await createDivergedRepo();
    await startRebase(workdir);
    await resolve(workdir);
    const { userId, readStatus } = await createClient(workdir);
    await readStatus();
    const { git } = await getRuntimeClient(userId, LOCAL_ENVIRONMENT_ID);
    const exec = spyOn(git, 'exec');
    try {
      await readStatus();
      // `runGit` prepends `-c log.showSignature=false`.
      const commands = exec.mock.calls.map(([params]) =>
        params.args.slice(2).find((arg) => !arg.startsWith('-'))
      );
      expect(commands.sort(), `Git processes of one read: ${commands.join(', ')}`).toEqual([
        'grep',
        'rev-parse',
        'status',
      ]);
    } finally {
      exec.mockRestore();
    }
  });

  it.each([[[]], [['--apply']]])(
    'refuses to stash the resolution of a replayed commit (rebase %j)',
    async (options) => {
      const workdir = await createDivergedRepo();
      await startRebase(workdir, ...options);
      await resolve(workdir);
      const { post } = await createClient(workdir);

      const refused = await post('/git/stash', {});

      expect(refused.body).toMatchObject({
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'rebase' },
      });
      expect(refused.status).toBe(409);
      await runFixtureGit(workdir, ['-c', 'core.editor=true', 'rebase', '--continue']);
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%an|%s'])).toBe(
        'Alice|topic change'
      );
    }
  );

  it('refuses to stash a merge that waits for its commit inside a rebase', async () => {
    const workdir = await createDivergedRepo();
    await stoppingGit(workdir, ['rebase', '-i', 'HEAD~1'], {
      GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/',
    });
    await stoppingGit(workdir, ['merge', 'topic']);
    await resolve(workdir);
    const { post, readStatus } = await createClient(workdir);
    expect((await readStatus()).operation).toEqual({ kind: 'rebase' });

    const refused = await post('/git/stash', {});

    expect(refused.body).toMatchObject({
      code: 'GIT_OPERATION_UNFINISHED',
      details: { operation: 'merge' },
    });
    await runFixtureGit(workdir, ['rev-parse', '--verify', 'MERGE_HEAD']);
  });

  it('stashes between two commits of a cherry-pick, which Git goes on with', async () => {
    const workdir = await createDivergedRepo();
    await runFixtureGit(workdir, ['switch', '-c', 'other', 'main~1']);
    await commitFile(workdir, 'b.txt', 'b\n', 'b');
    await runFixtureGit(workdir, ['switch', 'main']);
    await stoppingGit(workdir, ['cherry-pick', 'topic', 'other']);
    await resolve(workdir);
    await runFixtureGit(workdir, ['commit', '-m', 'by hand']);
    await writeFile(join(workdir, 'a.txt'), 'unrelated\n');
    const { post, readStatus } = await createClient(workdir);

    expect((await post('/git/stash', {})).status).toBe(200);
    expect((await readStatus()).operation).toEqual({ kind: 'cherry-pick', betweenCommits: true });
  });

  it.skipIf(!hasReftable).each<[string, (workdir: string) => Promise<unknown>, GitOperation]>([
    ['a rebase', (w) => startRebase(w), { kind: 'rebase', replaying: true }],
    ['a rebase --apply', (w) => startRebase(w, '--apply'), { kind: 'rebase', replaying: true }],
    ['a cherry-pick', (w) => stoppingGit(w, ['cherry-pick', 'topic']), { kind: 'cherry-pick' }],
    [
      'a revert',
      async (w) => {
        await commitFile(w, 'a.txt', 'later\n', 'later');
        await stoppingGit(w, ['revert', 'HEAD~1']);
      },
      { kind: 'revert' },
    ],
  ])('protects %s in a repository with reftable refs', async (_case, start, operation) => {
    const workdir = await createDivergedRepo();
    await runFixtureGit(workdir, ['refs', 'migrate', '--ref-format=reftable']);
    await start(workdir);
    await resolve(workdir);
    const { post, readStatus } = await createClient(workdir);

    expect((await readStatus()).operation).toEqual(operation);
    expect((await post('/git/stash', {})).body).toMatchObject({
      code: 'GIT_OPERATION_UNFINISHED',
      details: { operation: operation.kind },
    });
  });

  it('stashes during a rebase stopped at edit', async () => {
    const workdir = await createDivergedRepo();
    await stoppingGit(workdir, ['rebase', '-i', 'HEAD~1'], {
      GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/',
    });
    await writeFile(join(workdir, 'a.txt'), 'edited\n');
    const { post } = await createClient(workdir);

    expect((await post('/git/stash', {})).status).toBe(200);
  });

  it('says that files are in conflict instead of stashing', async () => {
    const workdir = await createDivergedRepo();
    // Conflicts with no operation behind them, as a popped stash leaves.
    await writeFile(join(workdir, 'a.txt'), 'stashed\n');
    await runFixtureGit(workdir, ['stash', 'push']);
    await commitFile(workdir, 'a.txt', 'moved on\n', 'moved on');
    await stoppingGit(workdir, ['stash', 'pop']);
    const { post } = await createClient(workdir);

    const refused = await post('/git/stash', {});

    expect(refused.body).toMatchObject({ code: 'GIT_CONFLICTS_UNRESOLVED' });
    expect(refused.body.error).toContain('a.txt');
    expect(refused.status).toBe(409);
  });

  it('refuses to commit a replayed commit under another author', async () => {
    const workdir = await createDivergedRepo();
    await startRebase(workdir);
    await resolve(workdir);
    const head = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
    const { post } = await createClient(workdir);

    for (const amend of [{}, { amend: head }]) {
      const refused = await post('/git/commit', { title: 'mine', ...amend });
      expect(refused.body).toMatchObject({
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'rebase' },
      });
      expect(refused.status).toBe(409);
    }
    expect(await runFixtureGit(workdir, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('commits during a rebase stopped at edit', async () => {
    const workdir = await createDivergedRepo();
    await stoppingGit(workdir, ['rebase', '-i', 'HEAD~1'], {
      GIT_SEQUENCE_EDITOR: 'sed -i.bak s/^pick/edit/',
    });
    await resolve(workdir, 'one more\n');
    const { post } = await createClient(workdir);

    expect((await post('/git/commit', { title: 'during edit' })).status).toBe(200);
  });

  it.each([
    ['switches', '/git/branches/switch', { name: 'main' }],
    ['creates and switches to a branch', '/git/branches', { name: 'new' }],
  ])('during a rebase, neither %s', async (_case, path, body) => {
    const workdir = await createDivergedRepo();
    // The detached HEAD has a commit on no branch, which used to be asked about first.
    await startRebase(workdir);
    await resolve(workdir);
    await runFixtureGit(workdir, ['commit', '-m', 'on no branch']);
    const { post } = await createClient(workdir);

    const refused = await post(path, body);

    expect(refused.body).toMatchObject({
      code: 'GIT_OPERATION_UNFINISHED',
      details: { operation: 'rebase' },
    });
    expect(refused.status).toBe(409);
    expect(await runFixtureGit(workdir, ['branch', '--list', 'new'])).toBe('');
  });

  it('refuses a remote checkout during a rebase', async () => {
    const workdir = await createDivergedRepo();
    await runFixtureGit(workdir, ['update-ref', 'refs/remotes/origin/feat', 'main']);
    await startRebase(workdir);
    const { post } = await createClient(workdir);

    const refused = await post('/git/branches/checkout-remote', { remoteRef: 'origin/feat' });

    expect(refused.body).toMatchObject({ code: 'GIT_OPERATION_UNFINISHED' });
  });

  it('still creates a branch at a commit during a rebase, which leaves HEAD alone', async () => {
    const workdir = await createDivergedRepo();
    await startRebase(workdir);
    const at = await runFixtureGit(workdir, ['rev-parse', 'HEAD']);
    const { post } = await createClient(workdir);

    expect((await post('/git/branches', { name: 'kept', at })).status).toBe(200);
  });

  it.each([
    ['rebase', (w: string) => startRebase(w, '--apply')],
    ['am', startAm],
  ] as const)(
    'sees that a stopped %s step was committed by hand, which --skip keeps',
    async (kind, start) => {
      const workdir = await createDivergedRepo();
      await start(workdir);
      await resolve(workdir);
      const { post, readStatus } = await createClient(workdir);
      await runFixtureGit(workdir, ['commit', '-m', 'by hand']);

      expect((await readStatus()).operation).toEqual({ kind, betweenCommits: true });
      await writeFile(join(workdir, 'a.txt'), 'more\n');
      expect((await post('/git/stash', {})).status, 'a stash once nothing replays').toBe(200);

      // What the panel tells people to run.
      await stoppingGit(workdir, [kind, '--continue']);
      await runFixtureGit(workdir, [kind, '--skip']);
      expect(await runFixtureGit(workdir, ['log', '-1', '--format=%s'])).toBe('by hand');
      expect((await readStatus()).operation).toBeUndefined();
    }
  );
});
