import { beforeEach, describe, expect, it } from 'bun:test';

import type { GitBranchInfo } from '@mangostudio/shared/git';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render } from '../../support/harness/render';
import {
  gitPanelHooks as hooks,
  PUSHED,
  resetGitPanelHooks,
} from '../../support/mocks/git-panel-hooks';

const FORK_URL = 'https://github.com/contributor/repo.git';

function showBranch(branch: Partial<GitBranchInfo>, staged = false): void {
  hooks.data = repoState({
    status: {
      branch: { name: 'feat', ahead: 0, behind: 0, ...branch },
      staged: staged ? [{ path: 'src/panel.tsx', status: 'modified' }] : [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: !staged,
    },
  });
}

async function commitThrough(entry: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
  await user.click(screen.getByRole('button', { name: 'More commit actions' }));
  await user.click(screen.getByRole('menuitem', { name: entry }));
}

beforeEach(resetGitPanelHooks);

describe('Git panel push target', () => {
  it('names a fork before and after the push', async () => {
    showBranch({ pushTarget: { remote: FORK_URL, unpushed: null } });
    hooks.gitPush.mockResolvedValue({ ...PUSHED, pushedTo: FORK_URL });
    render(<Panel />);

    expect(screen.getByText(`Pushes to ${FORK_URL}`)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: `Push branch to ${FORK_URL}` }));

    expect(await screen.findByText(`Branch pushed to ${FORK_URL}.`)).toBeVisible();
  });

  it('counts what the push target lacks', () => {
    showBranch({
      upstream: 'origin/main',
      ahead: 5,
      pushTarget: { remote: 'fork', unpushed: 2 },
    });
    render(<Panel />);

    expect(screen.getByRole('button', { name: 'Push 2 commits to fork' })).toHaveTextContent('2');
  });

  it('offers no push when the push target has every commit', () => {
    showBranch({
      upstream: 'origin/main',
      ahead: 5,
      pushTarget: { remote: 'fork', unpushed: 0 },
    });
    render(<Panel />);

    expect(screen.queryByRole('button', { name: /^(Push|Publish)/ })).toBeNull();
  });

  it.each([
    ['Commit and push', 'Committed abcdef1 and pushed to fork'],
    ['Commit and sync', 'Committed abcdef1, pulled, and pushed to fork'],
  ])('says after "%s" where the commit went', async (entry, message) => {
    showBranch({ upstream: 'origin/main', pushTarget: { remote: 'fork', unpushed: 0 } }, true);
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship' });
    hooks.gitPush.mockResolvedValue({ ...PUSHED, pushedTo: 'fork' });
    render(<Panel />);

    await commitThrough(entry);

    expect(await screen.findByText(message)).toBeVisible();
  });

  it('offers the leased force push on a fork without an upstream', async () => {
    const tip = 'd'.repeat(40);
    showBranch({ pushTarget: { remote: FORK_URL, unpushed: null } });
    hooks.gitPush
      .mockRejectedValueOnce(
        new ApiError({ error: 'Diverged.', code: 'HISTORY_DIVERGED', details: { tip } })
      )
      .mockResolvedValue({ ...PUSHED, pushedTo: FORK_URL });
    render(<Panel />);

    await userEvent.click(screen.getByRole('button', { name: `Push branch to ${FORK_URL}` }));
    await userEvent.click(await screen.findByRole('button', { name: 'Force push (with lease)' }));
    await userEvent.click(screen.getByRole('button', { name: 'Force push' }));

    expect(hooks.gitPush).toHaveBeenLastCalledWith({ force: tip });
    expect(
      await screen.findByText(`Branch pushed to ${FORK_URL} with force-with-lease.`)
    ).toBeVisible();
  });

  it('offers to publish again when the upstream was deleted', async () => {
    showBranch({ upstream: 'origin/feat', upstreamGone: true }, true);
    render(<Panel />);

    expect(screen.getByTitle('origin/feat')).toHaveTextContent(
      'origin/feat no longer exists on the remote'
    );
    expect(screen.getByRole('button', { name: 'Publish branch again' })).toBeEnabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    await userEvent.click(screen.getByRole('button', { name: 'More commit actions' }));
    // There is nothing to pull from.
    expect(screen.getByRole('menuitem', { name: 'Commit and sync' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Commit and push' })).toBeEnabled();
  });
});
