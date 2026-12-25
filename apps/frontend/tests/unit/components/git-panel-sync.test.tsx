import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render } from '../../support/harness/render';
import { gitPanelHooks as hooks, resetGitPanelHooks } from '../../support/mocks/git-panel-hooks';

const hasGit = Bun.which('git') !== null;
let fixtureDir = '';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: fixtureDir,
      GIT_CONFIG_GLOBAL: join(fixtureDir, 'no-config'),
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@mangostudio.test',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@mangostudio.test',
      LC_ALL: 'C',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new ApiError({
      error: 'Git failed.',
      code: 'GIT_COMMAND_FAILED',
      details: { stderr: stderr.trim() },
    });
  }
  return stdout.trim();
}

/** A clone with one staged file, and its bare remote. */
async function createClone(): Promise<{ clone: string; peer: string }> {
  const remote = join(fixtureDir, 'remote.git');
  const peer = join(fixtureDir, 'peer');
  const clone = join(fixtureDir, 'clone');
  await git(fixtureDir, 'init', '--bare', '--initial-branch=main', remote);
  await git(fixtureDir, 'clone', remote, peer);
  await git(peer, 'commit', '--allow-empty', '-m', 'initial');
  await git(peer, 'push', 'origin', 'HEAD:main');
  await git(fixtureDir, 'clone', remote, clone);
  await writeFile(join(clone, 'mine.txt'), 'mine\n');
  await git(clone, 'add', 'mine.txt');
  return { clone, peer };
}

/** The panel's mutations, run by Git in `clone` with the commands the hub uses. */
function runMutationsIn(clone: string): void {
  hooks.gitPull.mockImplementation(() => git(clone, 'pull', '--ff-only'));
  hooks.gitPush.mockImplementation(() => git(clone, 'push'));
  hooks.commit.mockImplementation(async ({ title }: { title: string }) => {
    await git(clone, 'commit', '-m', title);
    return { hash: await git(clone, 'rev-parse', 'HEAD'), subject: title };
  });
}

/** Writes a summary and picks `item` in the commit menu. */
async function commitWith(item: 'Commit and sync' | 'Commit and push'): Promise<void> {
  const user = userEvent.setup();
  render(<Panel />);
  await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
  await user.click(screen.getByRole('button', { name: 'More commit actions' }));
  await user.click(screen.getByRole('menuitem', { name: item }));
}

const toastText = async () => (await screen.findByRole('alert')).textContent;

beforeEach(async () => {
  resetGitPanelHooks();
  fixtureDir = await mkdtemp(join(tmpdir(), 'mango-git-panel-sync-'));
  hooks.data = repoState({
    status: {
      branch: { name: 'main', upstream: 'origin/main', ahead: 0, behind: 0 },
      staged: [{ path: 'mine.txt', status: 'added' }],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: false,
    },
  });
});

afterEach(async () => {
  await rm(fixtureDir, { recursive: true, force: true, maxRetries: 5 });
});

describe('Commit and sync', () => {
  it.skipIf(!hasGit)('brings in new remote commits before it commits', async () => {
    const { clone, peer } = await createClone();
    await git(peer, 'commit', '--allow-empty', '-m', 'theirs');
    await git(peer, 'push', 'origin', 'HEAD:main');
    runMutationsIn(clone);

    await commitWith('Commit and sync');

    expect(await screen.findByText(/^(Committed|The )/)).toHaveTextContent(/^Committed and synced/);
    expect(await git(clone, 'log', '--format=%s', 'origin/main')).toBe('Ship\ntheirs\ninitial');
    expect(await git(clone, 'status', '--porcelain', '--branch')).toBe('## main...origin/main');
  });

  it('commits nothing when the pull fails, and says so', async () => {
    hooks.gitPull.mockRejectedValue(
      new ApiError({ error: 'Cannot be fast-forwarded.', code: 'NON_FAST_FORWARD' })
    );

    await commitWith('Commit and sync');

    expect(await toastText()).toStartWith(
      'The changes could not be pulled. No commit was created.\nThis branch cannot fast-forward.'
    );
    expect(hooks.commit).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Summary' })).toHaveValue('Ship');
  });

  it('finishes a merge before it pulls, because Git does not pull during one', async () => {
    const steps: string[] = [];
    hooks.gitPull
      .mockImplementationOnce(() => {
        steps.push('refused pull');
        return Promise.reject(
          new ApiError({
            error: 'Merge first.',
            code: 'GIT_OPERATION_UNFINISHED',
            details: { operation: 'merge' },
          })
        );
      })
      .mockImplementationOnce(() => Promise.resolve(steps.push('pull')));
    hooks.commit.mockImplementation(() => {
      steps.push('commit');
      return Promise.resolve({ hash: 'abcdef1234567890', subject: 'Ship' });
    });
    hooks.gitPush.mockImplementation(() => Promise.resolve(steps.push('push')));

    await commitWith('Commit and sync');

    await waitFor(() => expect(steps).toEqual(['refused pull', 'commit', 'pull', 'push']));
  });
});

describe('a push that fails after the commit', () => {
  it.each([
    ['HISTORY_DIVERGED', 'Remote history diverged.'],
    ['AUTH_REQUIRED', 'Git authentication is required.'],
    ['CONFLICT', 'Add a Git remote before pushing.'],
  ])('says that the commit was made (%s)', async (code, reason) => {
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship' });
    hooks.gitPush.mockRejectedValue(
      new ApiError({ error: 'Add a Git remote before pushing.', code })
    );

    await commitWith('Commit and push');

    expect(await toastText()).toStartWith(`Committed, but the push failed.\n${reason}`);
  });
});
