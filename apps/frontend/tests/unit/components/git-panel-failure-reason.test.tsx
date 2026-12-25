import { beforeEach, describe, expect, it, type jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render } from '../../support/harness/render';
import { gitPanelHooks as hooks, resetGitPanelHooks } from '../../support/mocks/git-panel-hooks';

const REASON = 'error: src/panel.tsx\nhusky - pre-commit script failed (code 1)';

interface FailingAction {
  readonly name: string;
  readonly hook: ReturnType<typeof jest.fn>;
  /** The label the panel has for this action, in the reader's language. */
  readonly label: string;
  readonly act: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
}

const click = (user: ReturnType<typeof userEvent.setup>, role: string, name: string) =>
  user.click(screen.getByRole(role, { name }));

const ACTIONS: readonly FailingAction[] = [
  {
    name: 'commit',
    hook: hooks.commit,
    label: 'The commit could not be created.',
    act: async (user) => {
      await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
      await click(user, 'button', 'Commit changes');
    },
  },
  {
    name: 'switch',
    hook: hooks.branchSwitch,
    label: 'The branch could not be changed.',
    act: async (user) => {
      await user.click(screen.getByLabelText('Change branch'));
      await click(user, 'button', 'Switch to feat/history');
    },
  },
  {
    name: 'pull',
    hook: hooks.gitPull,
    label: 'The remote operation failed.',
    act: (user) => click(user, 'button', 'Pull 1 commits'),
  },
  {
    name: 'push',
    hook: hooks.gitPush,
    label: 'The remote operation failed.',
    act: (user) => click(user, 'button', 'Push 2 commits'),
  },
  {
    name: 'stash',
    hook: hooks.stashSave,
    label: 'The stash action failed.',
    act: async (user) => {
      await click(user, 'button', 'More repository actions');
      await click(user, 'menuitem', 'Stashes…');
      await click(user, 'button', 'Save stash');
    },
  },
  {
    name: 'discard',
    hook: hooks.discard,
    label: 'The Git action failed.',
    act: async (user) => {
      await click(user, 'button', 'Discard worktree changes in src/panel.tsx');
      await click(user, 'button', 'Discard changes');
    },
  },
];

beforeEach(resetGitPanelHooks);

describe('GitPanel failure reason', () => {
  it.each(ACTIONS)('shows what Git printed when $name fails', async ({ hook, label, act }) => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', upstream: 'origin/main', ahead: 2, behind: 1 },
        staged: [{ path: 'src/new.ts', status: 'added' }],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    hooks.branches = {
      branches: [
        { name: 'main', current: true, ahead: 0, behind: 0 },
        { name: 'feat/history', current: false, ahead: 0, behind: 0 },
      ],
      remotes: [],
    };
    hook.mockRejectedValue(
      new ApiError({
        error: 'Command failed.',
        code: 'GIT_COMMAND_FAILED',
        details: { stderr: REASON },
      })
    );

    render(<Panel />);
    await act(user);

    expect((await screen.findByRole('alert')).textContent).toContain(`${label}\n${REASON}`);
  });

  function showChanges() {
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/new.ts', status: 'added' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    render(<Panel />);
    return userEvent.setup();
  }

  it('names the key that Git could not sign with', async () => {
    const stderr = "error: Couldn't load public key /home/ada/.ssh/id.pub";
    hooks.commit.mockRejectedValue(
      new ApiError({
        error: 'Git could not sign the commit.',
        code: 'SIGNING_FAILED',
        details: { stderr },
      })
    );
    const user = showChanges();
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    await click(user, 'button', 'Commit changes');

    expect((await screen.findByRole('alert')).textContent).toBe(
      `${en.git.commit.signingFailed}\n${stderr}`
    );
  });

  it('gives the reason of the provider below what failed', async () => {
    hooks.generate.mockRejectedValue(
      new ApiError({ error: '401 Incorrect API key: [key]', code: 'PROVIDER_ERROR' })
    );
    const user = showChanges();
    await click(user, 'button', 'Generate message');

    expect((await screen.findByRole('alert')).textContent).toBe(
      `${en.git.commit.generateError}\n401 Incorrect API key: [key]`
    );
  });
});
