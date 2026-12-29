import { beforeEach, describe, expect, it } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render } from '../../support/harness/render';
import { gitPanelHooks as hooks, resetGitPanelHooks } from '../../support/mocks/git-panel-hooks';

beforeEach(resetGitPanelHooks);

function branchState(behind: number) {
  return repoState({
    status: {
      branch: { name: 'main', upstream: 'origin/main', ahead: 1, behind },
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      clean: true,
    },
  });
}

/** A pull refused after its own fetch moved the branch from 1 behind to 2. */
async function refusedPull() {
  const user = userEvent.setup();
  hooks.gitPull.mockRejectedValue(
    new ApiError({ error: 'Cannot be fast-forwarded.', code: 'NON_FAST_FORWARD' })
  );
  hooks.data = branchState(1);
  hooks.readAt = Date.now() - 1000;
  const view = render(<Panel />);
  await user.click(screen.getByRole('button', { name: 'Pull 1 commit' }));
  await waitFor(() => expect(warning()).toBeInTheDocument());

  const readAgain = (behind: number) => {
    hooks.data = branchState(behind);
    hooks.readAt = Date.now() + 1000;
    view.rerender(<Panel />);
  };
  return { user, readAgain };
}

/** The callout in the panel, not a toast that says the same. */
const warning = () =>
  screen
    .queryAllByText(en.git.remote.nonFastForward)
    .find((element) => element.tagName === 'OUTPUT') ?? null;

describe('GitPanel: a remote failure', () => {
  it('stays through the read that follows it, even one that moved the branch', async () => {
    const { readAgain } = await refusedPull();
    readAgain(2);
    expect(warning()).toBeInTheDocument();
    readAgain(2);
    expect(warning()).toBeInTheDocument();
  });

  it('goes once the branch moves after that read', async () => {
    const { readAgain } = await refusedPull();
    readAgain(2);
    readAgain(0);
    expect(warning()).toBeNull();
  });

  it('is said once, in the panel, with no toast over its buttons', async () => {
    await refusedPull();

    // An error toast is an alert; the panel's notice is not.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(warning()).toBeInTheDocument();
  });

  it('goes on Refresh', async () => {
    const { user, readAgain } = await refusedPull();
    readAgain(2);
    await user.click(screen.getByRole('button', { name: en.git.refresh }));
    expect(warning()).toBeNull();
  });
});
