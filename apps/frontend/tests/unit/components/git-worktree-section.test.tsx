import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { GitWorktree, GitWorktreeListResponse } from '@mangostudio/shared/git';
import { en } from '@mangostudio/shared/i18n';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { render } from '../../support/harness/render';

const hooks = {
  data: { worktrees: [] } as GitWorktreeListResponse,
  error: null as Error | null,
  loading: false,
  fetching: false,
  refetch: jest.fn(),
  add: jest.fn(),
  addPending: false,
  remove: jest.fn(),
  createBranch: jest.fn(),
  removePending: false,
};

void mock.module('../../../src/features/workspace/hooks/use-git-state', () => ({
  useGitWorktrees: () => ({
    data: hooks.data,
    error: hooks.error,
    isLoading: hooks.loading,
    isFetching: hooks.fetching,
    refetch: hooks.refetch,
  }),
  useAddWorktree: () => ({ mutateAsync: hooks.add, isPending: hooks.addPending }),
  useRemoveWorktree: () => ({ mutateAsync: hooks.remove, isPending: hooks.removePending }),
  useCreateBranch: () => ({ mutateAsync: hooks.createBranch, isPending: false }),
}));

// Below the mock, never as a static import: those are evaluated first and the
// section would bind the real query hooks.
const { WorktreeSection } = await import('../../../src/features/workspace/WorktreeSection');

const labels = en.git.worktrees;

function worktree(path: string, overrides: Partial<GitWorktree> = {}): GitWorktree {
  return {
    path,
    head: '0a44a0f9bbf9a15117d5bbc4d543442f2b169d87',
    branch: 'main',
    isMain: false,
    isBare: false,
    isDetached: false,
    isLocked: false,
    isPrunable: false,
    isCurrent: false,
    boundByOtherChat: false,
    ...overrides,
  };
}

const mainWorktree = worktree('/repo', { isMain: true, isCurrent: true });
const linkedWorktree = worktree('/work/feature', { branch: 'feat/panel' });

beforeEach(() => {
  hooks.data = { worktrees: [] };
  hooks.error = null;
  hooks.loading = false;
  hooks.fetching = false;
  hooks.addPending = false;
  hooks.removePending = false;
  hooks.refetch.mockReset();
  hooks.add.mockReset();
  hooks.remove.mockReset();
  hooks.createBranch.mockReset();
});

function renderSection() {
  return render(<WorktreeSection chatId="chat-1" />);
}

describe('WorktreeSection', () => {
  it('lists linked worktrees with their branch and marks the chat’s own', () => {
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };

    renderSection();

    expect(screen.getByRole('heading', { name: /Worktrees/ })).toBeInTheDocument();
    expect(screen.getByText('feature')).toBeInTheDocument();
    expect(screen.getByText('feat/panel')).toBeInTheDocument();
    expect(screen.getByText(labels.badges.current)).toBeInTheDocument();
    expect(screen.getByText(labels.badges.main)).toBeInTheDocument();
  });

  it('offers no removal for the main worktree or the one this chat lives in', () => {
    hooks.data = {
      worktrees: [
        { ...mainWorktree, isCurrent: false },
        { ...linkedWorktree, isCurrent: true },
      ],
    };

    renderSection();

    expect(
      screen.queryByRole('button', { name: labels.removeLabel.replace('{path}', '/repo') })
    ).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: labels.removeLabel.replace('{path}', '/work/feature'),
      })
    ).toBeNull();
  });

  /**
   * The server decides which row is the chat's own, after normalising both
   * spellings. A client-side `path === repoRoot` missed any difference between
   * `git rev-parse --show-toplevel` and `git worktree list` (a trailing
   * separator, Windows casing), left the row unbadged and offered a delete the
   * server then refused with 409. The row's path here shares no spelling with
   * any root the client could compare it to.
   */
  it('trusts the server flag for the current row however its path is spelled', () => {
    hooks.data = {
      worktrees: [
        worktree('/repo', { isMain: true }),
        worktree('C:\\Work\\Feature', { branch: 'feat/panel', isCurrent: true }),
      ],
    };

    renderSection();

    expect(screen.getByText(labels.badges.current)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: labels.removeLabel.replace('{path}', 'C:\\Work\\Feature'),
      })
    ).toBeNull();
  });

  it('shows the lock reason and refuses to offer a removal Git would reject', () => {
    hooks.data = {
      worktrees: [
        mainWorktree,
        worktree('/work/held', { isLocked: true, lockReason: 'held for review' }),
      ],
    };

    renderSection();

    expect(screen.getByText(labels.badges.locked)).toBeInTheDocument();
    const remove = screen.getByRole('button', {
      name: labels.removeLabel.replace('{path}', '/work/held'),
    });
    expect(remove).toBeDisabled();
    expect(remove.title).toBe(labels.lockedReason.replace('{reason}', 'held for review'));
  });

  /**
   * The server refuses to remove a worktree another chat works in, and reports
   * that in the list. Offering a live Delete for it sent the user through the
   * confirm dialog to a 409.
   */
  it('disables the removal of a worktree another chat is bound to, and says why', () => {
    hooks.data = {
      worktrees: [mainWorktree, worktree('/work/shared', { boundByOtherChat: true })],
    };

    renderSection();

    expect(screen.getByText(labels.badges.otherChat)).toBeInTheDocument();
    const remove = screen.getByRole('button', {
      name: labels.removeLabel.replace('{path}', '/work/shared'),
    });
    expect(remove).toBeDisabled();
    expect(remove.title).toBe(labels.otherChatReason);
  });

  it('keeps a removal available for a worktree no other chat is bound to', () => {
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };

    renderSection();

    expect(
      screen.getByRole('button', { name: labels.removeLabel.replace('{path}', '/work/feature') })
    ).toBeEnabled();
    expect(screen.queryByText(labels.badges.otherChat)).toBeNull();
  });

  it('names a detached worktree by its commit instead of a branch', () => {
    hooks.data = {
      worktrees: [
        mainWorktree,
        worktree('/work/det', { branch: null, isDetached: true, head: 'abcdef1234567890' }),
      ],
    };

    renderSection();

    expect(screen.getByText(labels.detached.replace('{commit}', 'abcdef1'))).toBeInTheDocument();
    expect(screen.getByText(labels.badges.detached)).toBeInTheDocument();
  });

  it('says a lone main worktree is all there is, without a count of one', () => {
    hooks.data = { worktrees: [mainWorktree] };

    renderSection();

    expect(screen.getByText(labels.empty)).toBeInTheDocument();
    // A standing fact, not an empty list: one quiet line under the title, and
    // no "1" badge beside it.
    expect(screen.getByRole('heading', { name: labels.title })).toHaveTextContent(
      new RegExp(`^${labels.title}$`)
    );
  });

  it('counts the worktrees once there is more than the main one', () => {
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };

    renderSection();

    expect(screen.getByRole('heading', { name: new RegExp(labels.title) })).toHaveTextContent('2');
  });

  it('creates a worktree from the form and closes it', async () => {
    const user = userEvent.setup();
    hooks.data = { worktrees: [mainWorktree] };
    hooks.add.mockResolvedValue({ worktrees: [mainWorktree, linkedWorktree] });

    renderSection();
    await user.click(screen.getByRole('button', { name: labels.add }));
    await user.type(screen.getByLabelText(labels.pathLabel), '/work/feature');
    await user.type(screen.getByLabelText(labels.branchLabel), 'feat/panel');
    await user.click(screen.getByRole('button', { name: labels.submit }));

    await waitFor(() =>
      expect(hooks.add).toHaveBeenCalledWith({
        path: '/work/feature',
        branch: 'feat/panel',
        mode: 'new-branch',
      })
    );
    await waitFor(() => expect(screen.queryByLabelText(labels.pathLabel)).toBeNull());
  });

  it('sends the existing-branch mode when the user picks it', async () => {
    const user = userEvent.setup();
    hooks.data = { worktrees: [mainWorktree] };
    hooks.add.mockResolvedValue({ worktrees: [] });

    renderSection();
    await user.click(screen.getByRole('button', { name: labels.add }));
    await user.type(screen.getByLabelText(labels.pathLabel), '/work/existing');
    await user.type(screen.getByLabelText(labels.branchLabel), 'feat/existing');
    await user.click(screen.getByRole('radio', { name: labels.modeExisting }));
    await user.click(screen.getByRole('button', { name: labels.submit }));

    await waitFor(() =>
      expect(hooks.add).toHaveBeenCalledWith({
        path: '/work/existing',
        branch: 'feat/existing',
        mode: 'existing-branch',
      })
    );
  });

  it('confirms a removal and carries the force choice into the request', async () => {
    const user = userEvent.setup();
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };
    hooks.remove.mockResolvedValue({ worktrees: [mainWorktree] });

    renderSection();
    await user.click(
      screen.getByRole('button', { name: labels.removeLabel.replace('{path}', '/work/feature') })
    );
    await user.click(screen.getByLabelText(labels.force));
    await user.click(screen.getByRole('button', { name: labels.removeConfirm }));

    await waitFor(() =>
      expect(hooks.remove).toHaveBeenCalledWith({
        path: '/work/feature',
        head: linkedWorktree.head,
        force: true,
      })
    );
  });

  it('closes the dialog and explains when the worktree has moved', async () => {
    const user = userEvent.setup();
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };
    hooks.remove.mockRejectedValue(new ApiError({ error: 'It moved.', code: 'WORKTREE_CHANGED' }));

    renderSection();
    await user.click(
      screen.getByRole('button', { name: labels.removeLabel.replace('{path}', '/work/feature') })
    );
    await user.click(screen.getByRole('button', { name: labels.removeConfirm }));

    expect(await screen.findByText(labels.changedError)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: labels.removeConfirm })).not.toBeInTheDocument();
  });

  it('says why a worktree with submodules needs the box, and what is lost with it', async () => {
    const user = userEvent.setup();
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };
    hooks.remove.mockRejectedValueOnce(
      new ApiError({ error: 'It has submodules.', code: 'WORKTREE_HAS_SUBMODULES' })
    );
    hooks.remove.mockResolvedValue({ worktrees: [mainWorktree] });

    renderSection();
    await user.click(
      screen.getByRole('button', { name: labels.removeLabel.replace('{path}', '/work/feature') })
    );
    await user.click(screen.getByRole('button', { name: labels.removeConfirm }));

    const reason = await screen.findByRole('alert');
    expect(reason).toHaveTextContent(labels.submodulesTitle);
    expect(reason).toHaveTextContent('unpushed commits inside the submodules are then lost');
    await user.click(screen.getByLabelText(labels.force));
    await user.click(screen.getByRole('button', { name: labels.removeConfirm }));
    expect(hooks.remove).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
  });

  describe('when the removal would lose commits that no branch has', () => {
    const TIP = 'e'.repeat(40);
    const detached = worktree('/work/detached', { branch: null, head: TIP, isDetached: true });

    async function removeDetached() {
      const user = userEvent.setup();
      hooks.data = { worktrees: [mainWorktree, detached] };
      hooks.remove
        .mockRejectedValueOnce(
          new ApiError({ error: 'No branch.', code: 'DETACHED_COMMITS', details: { tip: TIP } })
        )
        .mockResolvedValueOnce({ worktrees: [mainWorktree] });
      renderSection();
      await user.click(
        screen.getByRole('button', { name: labels.removeLabel.replace('{path}', '/work/detached') })
      );
      expect(screen.getByText(labels.removeDetachedHint)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: labels.removeConfirm }));
      const dialog = await screen.findByRole('dialog', { name: en.git.keepCommits.title });
      expect(dialog).toHaveTextContent('eeeeeee');
      return user;
    }

    it('creates a branch at the commit and then removes the worktree', async () => {
      const user = await removeDetached();

      await user.type(screen.getByLabelText(en.git.keepCommits.nameLabel), 'rescue');
      await user.click(screen.getByRole('button', { name: en.git.keepCommits.create }));

      expect(await screen.findByText(labels.removed)).toBeInTheDocument();
      expect(hooks.createBranch).toHaveBeenCalledWith({ name: 'rescue', at: TIP });
      expect(hooks.remove).toHaveBeenLastCalledWith({
        path: '/work/detached',
        head: TIP,
        force: false,
      });
    });

    it('removes it without a branch only when asked to', async () => {
      const user = await removeDetached();

      await user.click(screen.getByRole('button', { name: en.git.keepCommits.abandon }));

      expect(await screen.findByText(labels.removed)).toBeInTheDocument();
      expect(hooks.createBranch).not.toHaveBeenCalled();
      expect(hooks.remove).toHaveBeenLastCalledWith({
        path: '/work/detached',
        head: TIP,
        force: false,
        abandonCommit: TIP,
      });
    });
  });

  // The Repository panel's header has the one refresh, and it refetches this
  // list with the rest (see git-panel.test.tsx); a second icon here was the
  // third way to do the same thing.
  it('has no refresh of its own', () => {
    hooks.data = { worktrees: [mainWorktree, linkedWorktree] };

    renderSection();

    expect(screen.queryByRole('button', { name: /refresh/i })).toBeNull();
  });

  it('offers a retry when the list cannot be read', async () => {
    const user = userEvent.setup();
    hooks.error = new Error('boom');

    renderSection();
    expect(screen.getByText(labels.loadError)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en.common.retry }));

    expect(hooks.refetch).toHaveBeenCalledTimes(1);
  });
});
