import { beforeEach, describe, expect, it } from 'bun:test';

import type { GitFileChange } from '@mangostudio/shared/git';
import { en } from '@mangostudio/shared/i18n';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render } from '../../support/harness/render';
import { gitPanelHooks as hooks, resetGitPanelHooks } from '../../support/mocks/git-panel-hooks';

/** Opens the commit split button's menu, which holds every non-default action. */
async function openCommitMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'More commit actions' }));
}

beforeEach(resetGitPanelHooks);

const STASH_HASH = 'a'.repeat(40);
const UNMERGED_TIP = 'c'.repeat(40);
const REMOTE_TIP = 'd'.repeat(40);

describe('GitPanel', () => {
  it('shows branch divergence and merges unstaged work into one changes group', () => {
    hooks.data = repoState({
      workdir: '/srv/projects/mangostudio/apps/frontend',
      status: {
        branch: { name: 'feat/git-panel', upstream: 'origin/main', ahead: 2, behind: 1 },
        staged: [{ path: 'src/new.ts', oldPath: 'src/old.ts', status: 'renamed' }],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [{ path: 'src/conflict.ts', status: 'conflicted' }],
        clean: false,
      },
    });

    render(<Panel />);

    expect(screen.getByText('feat/git-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Push 2 commits' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pull 1 commit' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Conflicts/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Staged/ })).toBeInTheDocument();

    // Tracked edits and untracked files share one group, VS Code style, and the
    // status glyph is what distinguishes them.
    const changesGroup = screen.getByRole('heading', { name: /^Changes/ });
    expect(changesGroup).toHaveTextContent('2');
    // A path is laid out name first, so the tooltip is what carries the whole of it.
    const panel = within(screen.getByTitle('src/panel.tsx'));
    expect(panel.getByText('panel.tsx')).toBeInTheDocument();
    expect(panel.getByText('src')).toBeInTheDocument();
    expect(screen.getByTitle('notes.txt')).toBeInTheDocument();
    expect(
      within(screen.getByTitle('src/conflict.ts')).getByText('conflict.ts')
    ).toBeInTheDocument();
    // A rename keeps what changed visible: the old name struck through, then the new one.
    const renamed = within(screen.getByTitle('src/old.ts → src/new.ts'));
    expect(renamed.getByText('old.ts')).toHaveClass('line-through');
    expect(renamed.getByText('new.ts')).toBeInTheDocument();
  });

  it('offers stash-first recovery when local changes block a branch switch', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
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
    hooks.branchSwitch
      .mockRejectedValueOnce(
        new ApiError({
          error: 'Local changes would be overwritten.',
          code: 'CHECKOUT_BLOCKED',
          details: { paths: 'src/panel.tsx' },
        })
      )
      .mockResolvedValueOnce(undefined);

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'Switch to feat/history' }));
    const dialog = screen.getByRole('dialog', { name: 'Local changes block this switch' });
    expect(dialog).toBeVisible();
    expect(dialog).toHaveTextContent('src/panel.tsx');

    await user.click(screen.getByRole('button', { name: 'Stash and switch' }));
    expect(hooks.stashSave).toHaveBeenCalledWith({
      message: 'Before switching to feat/history',
      includeUntracked: true,
    });
    expect(hooks.branchSwitch).toHaveBeenLastCalledWith({ name: 'feat/history' });
  });

  describe('when a switch would lose commits that no branch has', () => {
    const TIP = 'e'.repeat(40);
    const losesCommits = () =>
      new ApiError({ error: 'No branch.', code: 'DETACHED_COMMITS', details: { tip: TIP } });
    const blocked = () => new ApiError({ error: 'Blocked.', code: 'CHECKOUT_BLOCKED' });
    const dialog = () => screen.findByRole('dialog', { name: 'These commits are on no branch' });

    beforeEach(() => {
      hooks.data = repoState();
      hooks.branches = {
        branches: [{ name: 'main', current: false, ahead: 0, behind: 0 }],
        remotes: [{ name: 'next', remote: 'origin', ref: 'origin/next' }],
      };
    });

    it('names the commit, and switches once a branch holds it', async () => {
      const user = userEvent.setup();
      hooks.branchSwitch.mockRejectedValueOnce(losesCommits()).mockResolvedValueOnce(undefined);
      hooks.data = repoState({
        status: {
          branch: { name: null, detachedAt: TIP, ahead: 0, behind: 0 },
          staged: [],
          unstaged: [],
          untracked: [],
          conflicted: [],
          clean: true,
        },
      });
      render(<Panel />);

      await user.click(screen.getByLabelText('Change branch'));
      await user.click(screen.getByRole('button', { name: 'Switch to main' }));
      expect(await dialog()).toHaveTextContent('eeeeeee');
      expect(screen.getByLabelText('Name of the branch that keeps them')).toHaveFocus();
      await user.keyboard('rescue{Enter}');

      expect(await screen.findByText('Switched to main.')).toBeInTheDocument();
      expect(hooks.branchCreate).toHaveBeenCalledWith({ name: 'rescue', at: TIP });
      expect(hooks.branchSwitch).toHaveBeenLastCalledWith({ name: 'main' });
    });

    it('stays when the branch cannot be created', async () => {
      const user = userEvent.setup();
      hooks.branchSwitch.mockRejectedValueOnce(losesCommits());
      hooks.branchCreate.mockRejectedValueOnce(new ApiError({ error: 'It exists.' }));
      render(<Panel />);

      await user.click(screen.getByLabelText('Change branch'));
      await user.click(screen.getByRole('button', { name: 'Switch to main' }));
      await dialog();
      await user.type(screen.getByLabelText('Name of the branch that keeps them'), 'taken{Enter}');

      expect(await screen.findByText('It exists.')).toBeInTheDocument();
      expect(await dialog()).toBeInTheDocument();
      expect(hooks.branchSwitch).toHaveBeenCalledTimes(1);
    });

    it('keeps the consent through "Stash and switch" of a remote branch', async () => {
      const user = userEvent.setup();
      hooks.checkoutRemote
        .mockRejectedValueOnce(losesCommits())
        .mockRejectedValueOnce(blocked())
        .mockResolvedValueOnce(undefined);
      render(<Panel />);

      await user.click(screen.getByLabelText('Change branch'));
      await user.click(screen.getByRole('button', { name: 'Check out origin/next' }));
      await dialog();
      await user.click(screen.getByRole('button', { name: 'Go on without a branch' }));
      await user.click(await screen.findByRole('button', { name: 'Stash and switch' }));

      expect(await screen.findByText('Switched to next.')).toBeInTheDocument();
      expect(hooks.checkoutRemote).toHaveBeenLastCalledWith({
        remoteRef: 'origin/next',
        abandonCommit: TIP,
      });
    });
  });

  // Git allows `$` in a branch name, and `String.replace` reads `$$` and `$&` in
  // its replacement as patterns: the name came out as `fix$x` or with `{branch}` in it.
  it.each(['fix$$x', 'a$&b', "c$'d"])(
    'names the branch %s as written in the toast after a switch',
    async (name) => {
      const user = userEvent.setup();
      hooks.data = repoState();
      hooks.branches = {
        branches: [
          { name: 'main', current: true, ahead: 0, behind: 0 },
          { name, current: false, ahead: 0, behind: 0 },
        ],
        remotes: [],
      };
      hooks.branchSwitch.mockResolvedValueOnce(undefined);

      render(<Panel />);

      await user.click(screen.getByLabelText('Change branch'));
      await user.click(screen.getByTitle(name));

      const toast = await screen.findByText(/^Switched to /);
      expect(toast.textContent).toBe(`Switched to ${name}.`);
    }
  );

  it.each(['fix$$x', 'a$&b', "c$'d"])(
    'names the branch %s as written in the stash message',
    async (name) => {
      const user = userEvent.setup();
      hooks.data = repoState();
      hooks.branches = {
        branches: [
          { name: 'main', current: true, ahead: 0, behind: 0 },
          { name, current: false, ahead: 0, behind: 0 },
        ],
        remotes: [],
      };
      hooks.branchSwitch
        .mockRejectedValueOnce(
          new ApiError({
            error: 'Local changes would be overwritten.',
            code: 'CHECKOUT_BLOCKED',
            details: { paths: 'src/panel.tsx' },
          })
        )
        .mockResolvedValueOnce(undefined);

      render(<Panel />);

      await user.click(screen.getByLabelText('Change branch'));
      await user.click(screen.getByTitle(name));
      await user.click(screen.getByRole('button', { name: 'Stash and switch' }));

      expect(hooks.stashSave).toHaveBeenCalledWith({
        message: `Before switching to ${name}`,
        includeUntracked: true,
      });
    }
  );

  it('creates and switches to a named branch from the branch menu', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [{ name: 'main', current: true, ahead: 0, behind: 0 }],
      remotes: [],
    };

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.type(screen.getByPlaceholderText('feat/branch-name'), 'feat/navigation');
    await user.click(screen.getByRole('button', { name: 'Create branch' }));

    expect(hooks.branchCreate).toHaveBeenCalledWith({ name: 'feat/navigation' });
  });

  it('renames a branch from its row menu', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [
        { name: 'main', current: true, ahead: 0, behind: 0 },
        { name: 'feat/history', current: false, ahead: 0, behind: 0 },
      ],
      remotes: [],
    };

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'More actions for feat/history' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));

    const input = screen.getByRole('textbox', { name: 'New branch name' });
    expect(input).toHaveValue('feat/history');
    await user.clear(input);
    await user.type(input, 'feat/renamed');
    await user.click(screen.getByRole('button', { name: 'Rename branch' }));

    expect(hooks.branchRename).toHaveBeenCalledWith({
      name: 'feat/history',
      newName: 'feat/renamed',
    });
  });

  it('upgrades the delete dialog to a force delete when the branch is unmerged', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [
        { name: 'main', current: true, ahead: 0, behind: 0 },
        { name: 'feat/history', current: false, ahead: 0, behind: 0 },
      ],
      remotes: [],
    };
    hooks.branchDelete
      .mockRejectedValueOnce(
        new ApiError({
          error: 'not fully merged',
          code: 'BRANCH_NOT_MERGED',
          details: { tip: UNMERGED_TIP },
        })
      )
      .mockResolvedValueOnce({ branches: [], remotes: [] });

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'More actions for feat/history' }));
    // `feat/history` is not checked out, so the safe delete is available.
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeEnabled();
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));

    await user.click(screen.getByRole('button', { name: 'Delete branch' }));
    expect(hooks.branchDelete).toHaveBeenNthCalledWith(1, { name: 'feat/history' });

    expect(
      await screen.findByRole('dialog', { name: 'The branch has unmerged work' })
    ).toBeVisible();
    expect(screen.getByText('ccccccc')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }));
    expect(hooks.branchDelete).toHaveBeenNthCalledWith(2, {
      name: 'feat/history',
      force: UNMERGED_TIP,
    });
  });

  it('closes the forced delete and explains when the branch has moved', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [
        { name: 'main', current: true, ahead: 0, behind: 0 },
        { name: 'feat/history', current: false, ahead: 0, behind: 0 },
      ],
      remotes: [],
    };
    hooks.branchDelete
      .mockRejectedValueOnce(
        new ApiError({
          error: 'not fully merged',
          code: 'BRANCH_NOT_MERGED',
          details: { tip: UNMERGED_TIP },
        })
      )
      .mockRejectedValueOnce(new ApiError({ error: 'It moved.', code: 'BRANCH_CHANGED' }));

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'More actions for feat/history' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete branch' }));
    await user.click(await screen.findByRole('button', { name: 'Delete anyway' }));

    expect(
      await screen.findByText(en.git.branch.deleteChanged.replace('{branch}', 'feat/history'))
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete anyway' })).not.toBeInTheDocument();
  });

  it('disables deleting the branch that is checked out', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [{ name: 'main', current: true, ahead: 0, behind: 0 }],
      remotes: [],
    };

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'More actions for main' }));

    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeDisabled();
  });

  it('names only the remote under a branch that tracks its namesake there', () => {
    hooks.data = repoState({
      status: {
        branch: {
          name: 'feat/rate-limit-buckets',
          upstream: 'origin/feat/rate-limit-buckets',
          ahead: 0,
          behind: 0,
        },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });
    const { unmount } = render(<Panel />);

    // The branch name is already above; repeating it in full said nothing new.
    const tracking = screen.getByTitle('origin/feat/rate-limit-buckets');
    expect(tracking).toHaveTextContent(/^Tracking origin$/);
    unmount();

    // An upstream with another name is named in full.
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', upstream: 'origin/main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });
    render(<Panel />);
    expect(screen.getByTitle('origin/main')).toHaveTextContent(/^Tracking origin\/main$/);
  });

  it('labels a detached HEAD with the seven-character hash', () => {
    hooks.data = repoState({
      status: {
        branch: { name: null, detachedAt: '7a46b996c0ffee00', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });

    render(<Panel />);

    expect(screen.getByText('Detached at 7a46b99')).toBeInTheDocument();
  });

  it('reduces the branch pull request to a one-line chip', async () => {
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/github-context', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });
    hooks.githubData = {
      state: 'ok',
      repo: {
        nameWithOwner: 'mango/mangostudio',
        defaultBranch: 'main',
        url: 'https://github.example/mango/mangostudio',
      },
      pr: {
        number: 42,
        title: 'Expose GitHub context',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.example/mango/mangostudio/pull/42',
        headRefName: 'feat/github-context',
        baseRefName: 'main',
      },
    };

    render(<Panel />);

    // What used to sit here was a second, smaller GitHub panel — repository
    // name, default branch, install and auth hints, its own error and loading
    // states. All of that now has a panel of its own, so the Git panel keeps
    // only the fact it still needs: this branch has a pull request, and here is
    // its state. Checks read "no checks" because nothing answered the checks
    // query in this harness, which is the honest rendering of not knowing.
    expect(await screen.findByText('#42 · no checks')).toBeVisible();
    expect(screen.getByText('Open')).toBeVisible();
    // The details the panel no longer duplicates.
    expect(screen.queryByText('mango/mangostudio')).not.toBeInTheDocument();
    expect(screen.queryByText('main ← feat/github-context')).not.toBeInTheDocument();
  });

  it('shows no pull request chip when there is nothing to link to', () => {
    hooks.data = repoState();

    // Every not-connected state, and "connected but this branch has no pull
    // request", collapse to the same rendering here: silence. The GitHub panel
    // is what explains a missing CLI now, and an empty GitHub heading inside a
    // panel about the working tree is pure furniture.
    const { rerender } = render(<Panel />);
    expect(screen.queryByText(/·/)).not.toBeInTheDocument();

    for (const state of ['gh-not-installed', 'not-authenticated', 'not-a-github-remote'] as const) {
      hooks.githubData = { state };
      rerender(<Panel />);
      expect(screen.queryByText('GitHub')).not.toBeInTheDocument();
    }
  });

  it('initializes a working directory that is not a repository', async () => {
    const user = userEvent.setup();
    hooks.data = { state: 'not-a-repo', workdir: '/srv/projects/new-project' };

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'Initialize repository' }));

    expect(hooks.mutate).toHaveBeenCalledTimes(1);
  });

  it('offers a retry when repository inspection fails', async () => {
    const user = userEvent.setup();
    hooks.error = new Error('failed');

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(hooks.refetch).toHaveBeenCalledTimes(1);
  });

  it('stages and unstages individual file changes, including both rename paths', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [{ path: 'src/new.ts', oldPath: 'src/old.ts', status: 'renamed' }],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'Stage src/panel.tsx' }));
    expect(hooks.stage).toHaveBeenCalledWith({ paths: ['src/panel.tsx'] });

    await user.click(screen.getByRole('button', { name: 'Unstage src/new.ts' }));
    expect(hooks.unstage).toHaveBeenCalledWith({ paths: ['src/old.ts', 'src/new.ts'] });
  });

  it('stages every change in the merged group from its header', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'Stage all Changes' }));

    expect(hooks.stage).toHaveBeenCalledWith({ paths: ['src/panel.tsx', 'notes.txt'] });
  });

  it('discards a mixed group with one call per mode after naming both effects', async () => {
    const user = userEvent.setup();
    hooks.discard.mockResolvedValue(undefined);
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    // The bulk discard is in the group's menu, last, after the two narrower ones.
    await user.click(screen.getByRole('button', { name: 'More actions in Changes' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Discard tracked changes',
      'Delete untracked files',
      'Discard everything in Changes',
    ]);
    await user.click(screen.getByRole('menuitem', { name: 'Discard everything in Changes' }));

    const dialog = screen.getByRole('dialog', { name: 'Discard changes and delete files?' });
    expect(dialog).toHaveTextContent('deletes untracked files from disk');
    expect(dialog).toHaveTextContent('src/panel.tsx');
    expect(dialog).toHaveTextContent('notes.txt');

    await user.click(screen.getByRole('button', { name: 'Discard and delete' }));

    expect(hooks.discard).toHaveBeenNthCalledWith(1, {
      paths: ['src/panel.tsx'],
      mode: 'tracked',
    });
    expect(hooks.discard).toHaveBeenNthCalledWith(2, { paths: ['notes.txt'], mode: 'untracked' });
  });

  // One kind in the group means one narrower item: "everything" would repeat it.
  // The menu is always there, so the bulk discard has one home whatever the mix.
  it('offers only the matching bulk discard for a group of one kind, with no standalone discard button', async () => {
    const user = userEvent.setup();
    hooks.discard.mockResolvedValue(undefined);
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    expect(screen.queryByRole('button', { name: /Discard everything in/ })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'More actions in Changes' }));
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Delete untracked files',
    ]);
    await user.click(screen.getByRole('menuitem', { name: 'Delete untracked files' }));
    await user.click(screen.getByRole('button', { name: 'Delete files' }));

    expect(hooks.discard).toHaveBeenCalledWith({ paths: ['notes.txt'], mode: 'untracked' });
  });

  describe('with submodules that changed', () => {
    const OWN = { path: 'vendor/own', status: 'modified', submodule: 'own-changes' } as const;
    const MOVED = { path: 'vendor/moved', status: 'modified', submodule: 'new-commits' } as const;
    const show = (unstaged: GitFileChange[]) => {
      hooks.data = repoState({
        status: {
          branch: { name: 'main', ahead: 0, behind: 0 },
          staged: [],
          unstaged,
          untracked: [],
          conflicted: [],
          clean: false,
        },
      });
      render(<Panel />);
    };

    it('offers neither action for changes inside one, and says why', () => {
      show([OWN]);

      expect(screen.getByRole('button', { name: 'View diff for vendor/own' })).toBeVisible();
      // A coarse pointer makes the button 44px high: the name stays level with its icon.
      expect(screen.getByRole('button', { name: 'View diff for vendor/own' })).toHaveClass(
        'items-center'
      );
      expect(screen.getByText(en.git.submodule.ownChanges)).toBeVisible();
      for (const name of [/^Stage /, /^Discard /, 'More actions in Changes']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
    });

    it('stages one that moved to another commit, and discards only the files', async () => {
      const user = userEvent.setup();
      hooks.discard.mockResolvedValue(undefined);
      show([OWN, MOVED, { path: 'src/panel.tsx', status: 'modified' }]);

      expect(screen.getByText(en.git.submodule.newCommits)).toBeVisible();
      expect(
        screen.queryByRole('button', { name: 'Discard worktree changes in vendor/moved' })
      ).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Stage all Changes' }));
      expect(hooks.stage).toHaveBeenCalledWith({ paths: ['vendor/moved', 'src/panel.tsx'] });

      await user.click(screen.getByRole('button', { name: 'More actions in Changes' }));
      await user.click(screen.getByRole('menuitem', { name: 'Discard tracked changes' }));
      await user.click(screen.getByRole('button', { name: 'Discard changes' }));
      expect(hooks.discard).toHaveBeenCalledWith({ paths: ['src/panel.tsx'], mode: 'tracked' });
    });
  });

  // One refresh, in the rail header beside the collapse chevron, and it reads
  // everything the panel shows: the repository, GitHub and the worktrees.
  it('refreshes the repository, GitHub and the worktrees from the one header button', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.refetch.mockResolvedValue(undefined);
    hooks.githubRefetch.mockResolvedValue(undefined);
    hooks.worktreesRefetch.mockResolvedValue(undefined);

    render(<Panel />);

    expect(screen.getAllByRole('button', { name: /refresh/i })).toHaveLength(1);
    const header = screen.getByRole('banner');
    await user.click(within(header).getByRole('button', { name: 'Refresh repository state' }));

    expect(hooks.refetch).toHaveBeenCalledTimes(1);
    expect(hooks.githubRefetch).toHaveBeenCalledTimes(1);
    expect(hooks.worktreesRefetch).toHaveBeenCalledTimes(1);
    // The overflow menu holds the panel's settings, not a second Refresh.
    await user.click(within(header).getByRole('button', { name: 'More repository actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Refresh' })).toBeNull();
  });

  it('deletes a single untracked file after confirming', async () => {
    const user = userEvent.setup();
    hooks.discard.mockResolvedValue(undefined);
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'Delete untracked file notes.txt' }));
    expect(screen.getByRole('dialog', { name: 'Delete untracked files?' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Delete files' }));

    // `toHaveBeenCalledExactlyOnceWith` is a Vitest matcher `bun test` does not
    // have; the pair below asserts the same thing.
    expect(hooks.discard).toHaveBeenCalledTimes(1);
    expect(hooks.discard).toHaveBeenCalledWith({
      paths: ['notes.txt'],
      mode: 'untracked',
    });
  });

  it('opens a line-numbered worktree diff from a changed file', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    hooks.diff = {
      path: 'src/panel.tsx',
      binary: false,
      diff: '@@ -4,2 +4,2 @@\n-old title\n+new title\n',
    };

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'View diff for src/panel.tsx' }));

    await act(async () => {
      await import('../../../src/features/workspace/DiffViewer');
    });
    // `find`, not `get`: whichever test opens the first diff in this file meets
    // the lazy chunk cold, and the view lands a few microtasks after the import.
    // The frame (and so the region) renders before the lazy body, holding
    // "Loading diff…" until it lands; wait for the body's text, not the region.
    const diff = await screen.findByRole('region', { name: 'View diff for src/panel.tsx' });
    expect(diff).toBeVisible();
    await waitFor(() => expect(diff).toHaveTextContent('old title'));
    expect(diff).toHaveTextContent('new title');
    expect(screen.getAllByText('4')).toHaveLength(2);
  });

  it('keeps one line-number gutter per row for a narrow rail and a tooltip on the hunk header', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    hooks.diff = {
      path: 'src/panel.tsx',
      binary: false,
      diff: '@@ -4,2 +4,2 @@ export function Panel() {\n-old title\n+new title\n',
    };

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'View diff for src/panel.tsx' }));
    await act(async () => {
      await import('../../../src/features/workspace/DiffViewer');
    });

    // The whole header is the tooltip: it truncates to one line like the code rows.
    const header = await screen.findByText('@@ -4,2 +4,2 @@ export function Panel() {');
    expect(header).toHaveAttribute('title', '@@ -4,2 +4,2 @@ export function Panel() {');
    expect(header).toHaveClass('truncate');

    // `@max-sm` is a container query: it hides one gutter of the two, and the
    // survivor is the one that holds a number (old for a deletion, new otherwise).
    const [deletionNumber, additionNumber] = screen.getAllByText('4');
    expect(deletionNumber).not.toHaveClass('@max-sm:hidden');
    expect(deletionNumber?.nextElementSibling).toHaveClass('@max-sm:hidden');
    expect(additionNumber).not.toHaveClass('@max-sm:hidden');
    expect(additionNumber?.previousElementSibling).toHaveClass('@max-sm:hidden');
  });

  it('asks for the diff of a renamed file with the path it came from', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/new.ts', oldPath: 'src/old.ts', status: 'renamed' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    hooks.historyPages = [
      {
        commits: [
          {
            hash: '1234567890abcdef',
            shortHash: '1234567',
            subject: 'Move a file',
            author: 'Mango Maintainer',
            authoredAt: '2026-07-21T12:00:00.000Z',
            refs: [],
            changedFiles: 1,
            additions: 0,
            deletions: 0,
          },
        ],
      },
    ];
    hooks.commitDetails = {
      commit: hooks.historyPages[0]?.commits[0] as never,
      files: [
        {
          path: 'src/moved.ts',
          oldPath: 'src/before.ts',
          status: 'renamed',
          additions: 0,
          deletions: 0,
        },
      ],
    };

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'View diff for src/new.ts' }));
    await waitFor(() =>
      expect(hooks.diffInput).toMatchObject({
        path: 'src/new.ts',
        oldPath: 'src/old.ts',
        staged: true,
      })
    );
    expect(screen.getByRole('region', { name: 'View diff for src/new.ts' })).toHaveTextContent(
      'old.ts'
    );

    await user.click(screen.getByRole('button', { name: 'Close diff' }));
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('button', { name: /Move a file/ }));
    await user.click(screen.getByRole('button', { name: /src\/moved\.ts/ }));
    await waitFor(() =>
      expect(hooks.diffInput).toMatchObject({
        path: 'src/moved.ts',
        oldPath: 'src/before.ts',
        commit: '1234567890abcdef',
      })
    );
  });

  it('navigates commit history and opens a commit file diff', async () => {
    const user = userEvent.setup();
    const commit = {
      hash: '1234567890abcdef',
      shortHash: '1234567',
      subject: 'Ship repository navigation',
      author: 'Mango Maintainer',
      authoredAt: '2026-07-21T12:00:00.000Z',
      refs: ['HEAD -> main'],
      changedFiles: 1,
      additions: 4,
      deletions: 2,
    };
    hooks.data = repoState();
    hooks.historyPages = [{ commits: [commit] }];
    hooks.commitDetails = {
      commit,
      files: [{ path: 'src/git.ts', status: 'modified', additions: 4, deletions: 2 }],
    };
    hooks.diff = {
      path: 'src/git.ts',
      binary: false,
      diff: '@@ -1 +1 @@\n-old\n+new\n',
    };

    render(<Panel />);
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('button', { name: /Ship repository navigation/ }));

    expect(screen.getByRole('region', { name: 'Commit details' })).toBeVisible();
    // The short hash is what is read; the whole of it is the tooltip, not a
    // 40-character token wrapping mid-hash.
    expect(screen.getByText('1234567')).toHaveAttribute('title', '1234567890abcdef');
    expect(screen.queryByText('1234567890abcdef')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /src\/git\.ts/ }));
    await act(async () => {
      await import('../../../src/features/workspace/DiffViewer');
    });
    const diff = await screen.findByRole('region', { name: 'View diff for src/git.ts' });
    expect(diff).toBeVisible();
    // The diff names the commit with the same seven characters the list did.
    expect(await within(diff).findByText('1234567')).toHaveAttribute('title', '1234567890abcdef');
  });

  it('goes back to the commit list from a commit that failed to load', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.historyPages = [
      {
        commits: [
          {
            hash: '1234567890abcdef',
            shortHash: '1234567',
            subject: 'Ship repository navigation',
            author: 'Mango Maintainer',
            authoredAt: '2026-07-21T12:00:00.000Z',
            refs: [],
            changedFiles: 1,
            additions: 4,
            deletions: 2,
          },
        ],
      },
    ];
    // What a failed request leaves behind: no details, and no longer loading.
    hooks.commitDetails = undefined;

    render(<Panel />);
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('button', { name: /Ship repository navigation/ }));
    expect(screen.getByText('Commit history could not be loaded.')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Back to history' }));
    expect(screen.getByRole('button', { name: /Ship repository navigation/ })).toBeVisible();
  });

  it('sizes a commit on one grouped, signed line instead of three spelled-out clauses', async () => {
    const user = userEvent.setup();
    const base = {
      shortHash: '1234567',
      author: 'Mango Maintainer',
      authoredAt: '2026-07-21T12:00:00.000Z',
      refs: [],
    };
    hooks.data = repoState();
    hooks.historyPages = [
      {
        commits: [
          {
            ...base,
            hash: '1111111111111111',
            subject: 'Tiny fix',
            changedFiles: 1,
            additions: 1,
            deletions: 1,
          },
          {
            ...base,
            hash: '2222222222222222',
            subject: 'Huge refactor',
            changedFiles: 352,
            additions: 10826,
            deletions: 10006,
          },
        ],
      },
    ];

    render(<Panel />);
    await user.click(screen.getByRole('tab', { name: 'History' }));

    // One file is "1 file changed", not "1 files changed".
    expect(screen.getByText('1 file changed')).toBeVisible();
    expect(screen.getByText('352 files changed')).toBeVisible();
    // Grouped by the locale, and a real minus rather than a hyphen.
    expect(screen.getByText('+10,826')).toBeVisible();
    expect(screen.getByText('\u221210,006')).toBeVisible();
    // The words stay for assistive tech, so the colour is never the only signal.
    expect(screen.getByText('Additions: 10,826')).toHaveClass('sr-only');
    expect(screen.getByText('Deletions: 10,006')).toHaveClass('sr-only');
  });

  it('puts the file name first in a commit and calls a binary change binary', async () => {
    const user = userEvent.setup();
    const commit = {
      hash: '1234567890abcdef',
      shortHash: '1234567',
      subject: 'Add the logo',
      author: 'Mango Maintainer',
      authoredAt: '2026-07-21T12:00:00.000Z',
      refs: [],
      changedFiles: 2,
      additions: 12345,
      deletions: 7,
    };
    hooks.data = repoState();
    hooks.historyPages = [{ commits: [commit] }];
    hooks.commitDetails = {
      commit,
      files: [
        {
          path: 'apps/frontend/src/features/workspace/RepositoryHistory.tsx',
          status: 'modified',
          additions: 12000,
          deletions: 0,
        },
        {
          path: 'apps/frontend/public/logo.png',
          status: 'added',
          additions: null,
          deletions: null,
        },
      ],
    };

    render(<Panel />);
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('button', { name: /Add the logo/ }));

    // The counts at the row's edge leave a side-by-side directory a few
    // characters, so in a commit's file list the name is one line and the
    // directory the line under it: neither is squeezed by the other.
    const source = within(
      screen.getByTitle('apps/frontend/src/features/workspace/RepositoryHistory.tsx')
    );
    const name = source.getByText('RepositoryHistory.tsx');
    const directory = source.getByText('apps/frontend/src/features/workspace');
    expect(name.parentElement).toHaveClass('flex-col');
    expect(name).toHaveClass('truncate');
    expect(directory).toHaveClass('truncate');
    expect(name.compareDocumentPosition(directory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('+12,000')).toBeVisible();
    expect(screen.getByText('\u22120')).toBeVisible();
    // No "+— -—": a binary file has no lines to count.
    expect(screen.getByText('Binary')).toBeVisible();
    expect(screen.queryByText('+—')).not.toBeInTheDocument();
  });

  it('commits staged changes from the split button and reports the short hash', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship Git writes' });
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship Git writes');
    await user.type(
      screen.getByRole('textbox', { name: 'Description (optional)' }),
      'Includes UI actions.'
    );
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));

    expect(hooks.commit).toHaveBeenCalledWith({
      title: 'Ship Git writes',
      body: 'Includes UI actions.',
    });
    expect(await screen.findByText('Committed abcdef1')).toBeInTheDocument();
    expect(hooks.gitPush).not.toHaveBeenCalled();
  });

  // The counter sits on the title field's trailing edge and only near the
  // limit; a row of its own under an empty field cost the file list 20px.
  it('shows the title length only once it nears the limit', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    const title = screen.getByRole('textbox', { name: 'Summary' });

    await user.type(title, 'Short');
    expect(screen.queryByText('5/72')).not.toBeInTheDocument();

    await user.clear(title);
    await user.type(title, 'x'.repeat(50));
    expect(screen.getByText('50/72')).toBeInTheDocument();
  });

  it('commits with Ctrl+Enter from the message inputs', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship Git writes' });
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    const titleInput = screen.getByRole('textbox', { name: 'Summary' });
    await user.type(titleInput, 'Ship Git writes');
    fireEvent.keyDown(titleInput, { key: 'Enter', ctrlKey: true, isComposing: true });
    expect(hooks.commit, 'Ctrl+Enter while an IME is composing').not.toHaveBeenCalled();
    await user.keyboard('{Control>}{Enter}{/Control}');

    expect(hooks.commit).toHaveBeenCalledWith({
      title: 'Ship Git writes',
      body: '',
    });
  });

  it('stages everything before committing when the menu asks for it', async () => {
    const user = userEvent.setup();
    hooks.stage.mockResolvedValue(undefined);
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship' });
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    await openCommitMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Stage all and commit' }));

    expect(hooks.stage).toHaveBeenCalledWith({ all: true });
    expect(await screen.findByText('Committed abcdef1')).toBeInTheDocument();
    expect(hooks.gitPush, 'expected no push after "Stage all and commit"').not.toHaveBeenCalled();
  });

  it('does not offer to stage everything while a file is conflicted', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/other.ts', status: 'modified' }],
        untracked: [],
        conflicted: [{ path: 'src/panel.tsx', status: 'conflicted' }],
        clean: false,
      },
    });

    render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    expect(screen.queryByText(/^Nothing is staged/)).not.toBeInTheDocument();
    await openCommitMenu(user);
    expect(screen.getByRole('menuitem', { name: 'Stage all and commit' })).toBeDisabled();
  });

  it('says why Commit changes is unavailable when only unstaged work exists', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    const hint = 'Nothing is staged. Stage files, or choose "Stage all and commit" in the menu.';

    render(<Panel />);

    // An empty title already explains the dead button, so the hint waits for one.
    expect(screen.queryByText(hint)).not.toBeInTheDocument();

    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');

    expect(screen.getByRole('button', { name: 'Commit changes' })).toBeDisabled();
    expect(screen.getByText(hint)).toBeVisible();
  });

  it('drops the staging hint once something is staged, the author amends, or nothing is left to stage', async () => {
    const user = userEvent.setup();
    hooks.headMessage = { hash: 'abcdef1234567890', title: 'previous', body: '' };
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    const hint = 'Nothing is staged. Stage files, or choose "Stage all and commit" in the menu.';

    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [{ path: 'src/other.ts', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    const staged = render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    staged.unmount();

    // Nothing at all to stage: a clean tree draws no commit form, so no hint either.
    hooks.data = repoState();
    const clean = render(<Panel />);
    expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    clean.unmount();

    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
    render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    expect(screen.getByText(hint)).toBeVisible();

    // Amending commits with nothing staged, so the explanation no longer applies.
    await openCommitMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit' }));
    expect(await screen.findByRole('button', { name: 'Leave amend mode' })).toBeVisible();
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('keeps the row actions out of the layout until the row is hovered or focused', () => {
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    const stage = screen.getByRole('button', { name: 'Stage src/panel.tsx' });
    const discard = screen.getByRole('button', {
      name: 'Discard worktree changes in src/panel.tsx',
    });
    // One wrapper for both: while it is `hidden` the file name has the whole row,
    // and `group-focus-within` is what keeps the buttons reachable by keyboard.
    expect(discard.parentElement).toBe(stage.parentElement);
    expect(stage.parentElement).toHaveClass(
      'hidden',
      'group-hover:flex',
      'group-focus-within:flex',
      'pointer-coarse:flex'
    );
    expect(stage.closest('li')).toHaveClass('group');
  });

  it('pushes after a successful commit and stops when the commit fails', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Ship' });
    hooks.data = repoState({
      status: {
        branch: { name: 'main', upstream: 'origin/main', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    const { rerender } = render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    await openCommitMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Commit and push' }));

    await waitFor(() => expect(hooks.gitPush).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Committed and pushed abcdef1')).toBeInTheDocument();

    hooks.commit.mockRejectedValue(new Error('hook rejected the commit'));
    hooks.gitPush.mockClear();
    rerender(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Second');
    await openCommitMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Commit and push' }));

    // A failed commit has nothing to publish, so the chain must stop there.
    await waitFor(() => expect(hooks.commit).toHaveBeenCalledTimes(2));
    expect(hooks.gitPush).not.toHaveBeenCalled();
  });

  it('generates an editable commit message and reports diff truncation', async () => {
    const user = userEvent.setup();
    hooks.generate.mockResolvedValue({
      title: 'feat(git): generate commit messages',
      body: 'Build the message from worktree context.',
      truncated: true,
    });
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [{ path: 'src/panel.tsx', status: 'modified' }],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'Generate message' }));

    expect(hooks.generate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Summary' })).toHaveValue(
      'feat(git): generate commit messages'
    );
    expect(screen.getByRole('textbox', { name: 'Description (optional)' })).toHaveValue(
      'Build the message from worktree context.'
    );
    expect(
      screen.getByText('The diff was large and was truncated before generation.')
    ).toBeVisible();
  });

  it('confirms before replacing a message the user already entered', async () => {
    const user = userEvent.setup();
    hooks.generate.mockResolvedValue({
      title: 'generated title',
      body: 'generated body',
      truncated: false,
    });
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [{ path: 'src/panel.tsx', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);
    const titleInput = screen.getByRole('textbox', { name: 'Summary' });
    await user.type(titleInput, 'manual title');
    await user.click(screen.getByRole('button', { name: 'Generate message' }));

    expect(screen.getByRole('dialog', { name: 'Replace the current message?' })).toBeVisible();
    expect(titleInput).toHaveValue('manual title');
    await user.click(screen.getByRole('button', { name: 'Use suggestion' }));
    expect(titleInput).toHaveValue('generated title');
    expect(screen.getByRole('textbox', { name: 'Description (optional)' })).toHaveValue(
      'generated body'
    );
  });

  it('draws no commit form on a clean tree, only the clean state', () => {
    hooks.data = repoState();

    render(<Panel />);

    expect(screen.getByText('Working tree clean')).toBeVisible();
    // Nothing can be committed, so none of the commit controls are drawn.
    expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: 'Description (optional)' })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commit changes' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate message' })).not.toBeInTheDocument();
  });

  it('offers the commit that finishes a merge which left no file to list', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Merge topic' });
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
        mergePending: true,
      },
    });

    render(<Panel />);

    expect(screen.queryByText('Working tree clean')).not.toBeInTheDocument();
    expect(screen.getByText('Merge not finished')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Merge topic');
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));

    await waitFor(() =>
      expect(hooks.commit).toHaveBeenCalledWith({ title: 'Merge topic', body: '' })
    );
  });

  it('offers the merge commit beside changes that are not part of it', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'Merge topic' });
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
        mergePending: true,
      },
    });

    render(<Panel />);

    expect(screen.getByText('Merge not finished')).toBeInTheDocument();
    expect(screen.getByTitle('notes.txt')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Merge topic');
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));

    await waitFor(() =>
      expect(hooks.commit).toHaveBeenCalledWith({ title: 'Merge topic', body: '' })
    );
    expect(hooks.stage).not.toHaveBeenCalled();
  });

  it('asks before it stages conflicted files that still have markers', async () => {
    const user = userEvent.setup();
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [
          { path: 'fixed.ts', status: 'conflicted' },
          { path: 'open.ts', status: 'conflicted' },
        ],
        clean: false,
      },
    });
    hooks.stage
      .mockRejectedValueOnce(
        new ApiError({
          error: 'Markers.',
          code: 'CONFLICT_MARKERS',
          details: { paths: 'open.ts' },
        })
      )
      .mockResolvedValueOnce(undefined);

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'Stage all Conflicts' }));

    const dialog = await screen.findByRole('dialog', { name: 'Conflict markers are still there' });
    expect(dialog).toHaveTextContent('open.ts');
    expect(dialog).not.toHaveTextContent('fixed.ts');
    await user.click(within(dialog).getByRole('button', { name: 'Stage anyway' }));

    await waitFor(() =>
      expect(hooks.stage).toHaveBeenLastCalledWith({
        paths: ['fixed.ts', 'open.ts'],
        withConflictMarkers: true,
      })
    );
  });

  it('says which unfinished operation a stash would have dropped', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.stashSave.mockRejectedValue(
      new ApiError({
        error: 'Nothing was stashed.',
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'cherry-pick' },
      })
    );

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    await user.click(screen.getByRole('button', { name: 'Save stash' }));

    expect(
      await screen.findByText(/a cherry-pick is not finished, .*"git cherry-pick --abort"/)
    ).toBeInTheDocument();
  });

  it('confirms amend once per session, then prefills the HEAD message', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'previous title' });
    hooks.headMessage = {
      hash: 'abcdef1234567890',
      title: 'previous title',
      body: 'previous body',
    };
    hooks.data = repoState();

    render(<Panel />);

    // A clean tree has no commit form, so amend is entered from the panel menu.
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));
    expect(screen.getByRole('dialog', { name: 'Amend rewrites history' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Confirm amend' }));
    expect(sessionStorage.getItem('mangostudio.git.amend-confirmed')).toBe('true');

    // The mode is visible, and the form shows exactly what would be replaced.
    expect(await screen.findByRole('textbox', { name: 'Summary' })).toHaveValue('previous title');
    expect(screen.getByRole('textbox', { name: 'Description (optional)' })).toHaveValue(
      'previous body'
    );
    expect(screen.getByRole('button', { name: 'Leave amend mode' })).toBeVisible();

    // Amending commits with nothing staged, which a plain commit refuses.
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));
    expect(hooks.commit).toHaveBeenCalledWith({
      title: 'previous title',
      body: 'previous body',
      amend: 'abcdef1234567890',
    });
  });

  it('leaves amend mode, keeping the text, when the latest commit changed', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    hooks.commit.mockRejectedValue(
      new ApiError({ error: 'The latest commit is another one.', code: 'HEAD_CHANGED' })
    );
    hooks.headMessage = { hash: 'abcdef1234567890', title: 'previous title', body: '' };
    hooks.data = repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'a.txt', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));
    await user.type(await screen.findByRole('textbox', { name: 'Summary' }), ' reworded');
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));

    expect(await screen.findByText(en.git.commit.amendTargetChanged)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Leave amend mode' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Summary' })).toHaveValue('previous title reworded');
  });

  it('brings the amend form into view when amend is chosen from History', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    hooks.headMessage = { hash: 'abcdef1234567890', title: 'previous title', body: '' };
    hooks.data = repoState();

    render(<Panel />);
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));

    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('textbox', { name: 'Summary' })).toHaveValue('previous title');

    // Leaving the mode on a clean tree takes the form away again.
    await user.click(screen.getByRole('button', { name: 'Leave amend mode' }));
    expect(screen.queryByRole('textbox', { name: 'Summary' })).not.toBeInTheDocument();
    expect(screen.getByText('Working tree clean')).toBeVisible();
  });

  it('leaves amend mode when the HEAD message cannot be read', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    hooks.headMessageError = new ApiError({
      error: 'There is no commit to amend.',
      code: 'AMEND_WITHOUT_HEAD',
    });
    hooks.data = repoState();

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));

    expect(await screen.findByText('There is no commit to amend.')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Leave amend mode' })).not.toBeInTheDocument()
    );
  });

  it('opens the stash sheet from the panel overflow menu and applies an entry', async () => {
    const user = userEvent.setup();
    hooks.stashes = [
      { hash: STASH_HASH, index: 2, message: 'Agent draft', branch: 'feat/git-panel' },
    ];
    hooks.data = repoState({
      status: {
        branch: { name: 'feat/git-panel', ahead: 0, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [{ path: 'notes.txt', status: 'untracked' }],
        conflicted: [],
        clean: false,
      },
    });

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    const sheet = screen.getByRole('dialog', { name: 'Stashes' });
    expect(sheet).toBeVisible();

    await user.type(screen.getByRole('textbox', { name: 'Stash message' }), 'Agent draft');
    await user.click(screen.getByRole('checkbox', { name: 'Include untracked files' }));
    await user.click(screen.getByRole('button', { name: 'Save stash' }));
    expect(hooks.stashSave).toHaveBeenCalledWith({
      message: 'Agent draft',
      includeUntracked: true,
    });

    await user.click(
      screen.getByRole('button', { name: 'Apply the stash Agent draft and keep it on the stack' })
    );
    expect(hooks.stashApply).toHaveBeenCalledWith({ hash: STASH_HASH });

    await user.click(screen.getByRole('button', { name: 'Pop the stash Agent draft' }));
    expect(hooks.stashPop).toHaveBeenCalledWith({ hash: STASH_HASH });
  });

  it('says that nothing was stashed, and names the option that would stash new files', async () => {
    const user = userEvent.setup();
    hooks.stashSave.mockRejectedValue(
      new ApiError({ error: 'Nothing was stashed.', code: 'NOTHING_TO_STASH' })
    );
    hooks.data = repoState();

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    await user.type(screen.getByRole('textbox', { name: 'Stash message' }), 'New files');
    await user.click(screen.getByRole('button', { name: 'Save stash' }));

    expect(
      await screen.findByText(
        'Nothing was stashed: tracked files have no changes. To stash new files, turn on "Include untracked files".'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Stash message' })).toHaveValue('New files');

    await user.click(screen.getByRole('checkbox', { name: 'Include untracked files' }));
    await user.click(screen.getByRole('button', { name: 'Save stash' }));
    expect(await screen.findByText(en.git.stash.nothingSaved)).toBeInTheDocument();
  });

  it('switches anyway when the changes that blocked it are gone', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [
        { name: 'main', current: true, ahead: 0, behind: 0 },
        { name: 'feat/history', current: false, ahead: 0, behind: 0 },
      ],
      remotes: [],
    };
    hooks.branchSwitch
      .mockRejectedValueOnce(
        new ApiError({ error: 'Local changes would be overwritten.', code: 'CHECKOUT_BLOCKED' })
      )
      .mockResolvedValueOnce(undefined);
    hooks.stashSave.mockRejectedValue(
      new ApiError({ error: 'Nothing was stashed.', code: 'NOTHING_TO_STASH' })
    );

    render(<Panel />);
    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'Switch to feat/history' }));
    await user.click(screen.getByRole('button', { name: 'Stash and switch' }));

    expect(await screen.findByText('Switched to feat/history.')).toBeInTheDocument();
    expect(hooks.branchSwitch).toHaveBeenCalledTimes(2);
  });

  it('drops a stash only after confirming', async () => {
    const user = userEvent.setup();
    hooks.stashDrop.mockResolvedValue({ stashes: [] });
    hooks.stashes = [{ hash: STASH_HASH, index: 0, message: 'Agent draft', branch: 'main' }];
    hooks.data = repoState();

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    await user.click(screen.getByRole('button', { name: 'Drop the stash Agent draft' }));

    expect(screen.getByRole('dialog', { name: 'Drop this stash?' })).toBeVisible();
    expect(hooks.stashDrop).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Drop stash' }));
    expect(hooks.stashDrop).toHaveBeenCalledWith({ hash: STASH_HASH });
  });

  it('closes the drop dialog and explains when the entry is gone', async () => {
    const user = userEvent.setup();
    hooks.stashDrop.mockRejectedValue(
      new ApiError({ error: 'Stash is no longer in the stash list.', code: 'STASH_CHANGED' })
    );
    hooks.stashes = [{ hash: STASH_HASH, index: 0, message: 'Agent draft', branch: 'main' }];
    hooks.data = repoState();

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    await user.click(screen.getByRole('button', { name: 'Drop the stash Agent draft' }));
    await user.click(screen.getByRole('button', { name: 'Drop stash' }));

    expect(await screen.findByText(en.git.stash.changedError)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Drop this stash?' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Stashes' })).toBeVisible();
  });

  it('persists the prune preference from the overflow menu', async () => {
    const user = userEvent.setup();
    hooks.gitFetch.mockResolvedValue(undefined);
    hooks.data = repoState();

    render(<Panel />);

    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    const prune = screen.getByRole('menuitemcheckbox', { name: 'Prune deleted branches on fetch' });
    expect(prune).toBeChecked();

    await user.click(prune);
    expect(localStorage.getItem('mangostudio:git-panel-prefs')).toBe('{"pruneOnFetch":false}');

    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Fetch' }));
    expect(hooks.gitFetch).toHaveBeenCalledWith({ prune: false });
  });

  it('offers a leased force push only after a push is rejected as diverged', async () => {
    const user = userEvent.setup();
    hooks.gitPush
      .mockRejectedValueOnce(
        new ApiError({
          error: 'The remote history has diverged.',
          code: 'HISTORY_DIVERGED',
          details: { tip: REMOTE_TIP },
        })
      )
      .mockResolvedValueOnce(undefined);
    hooks.data = repoState({
      status: {
        branch: { name: 'main', upstream: 'origin/main', ahead: 1, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });

    render(<Panel />);
    expect(
      screen.queryByRole('button', { name: 'Force push (with lease)' })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Push 1 commit' }));

    const force = await screen.findByRole('button', { name: 'Force push (with lease)' });
    await user.click(force);
    expect(screen.getByRole('dialog', { name: 'Force pushing rewrites the remote' })).toBeVisible();
    expect(screen.getByText('ddddddd')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Force push' }));
    expect(hooks.gitPush).toHaveBeenLastCalledWith({ force: REMOTE_TIP });
  });

  it('takes the force push away when the remote has moved', async () => {
    const user = userEvent.setup();
    hooks.gitPush
      .mockRejectedValueOnce(
        new ApiError({
          error: 'The remote history has diverged.',
          code: 'HISTORY_DIVERGED',
          details: { tip: REMOTE_TIP },
        })
      )
      .mockRejectedValueOnce(new ApiError({ error: 'It moved.', code: 'REMOTE_CHANGED' }));
    hooks.data = repoState({
      status: {
        branch: { name: 'main', upstream: 'origin/main', ahead: 1, behind: 0 },
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: true,
      },
    });

    render(<Panel />);
    expect(
      screen.queryByRole('button', { name: 'Force push (with lease)' })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Push 1 commit' }));

    const force = await screen.findByRole('button', { name: 'Force push (with lease)' });
    await user.click(force);
    expect(screen.getByRole('dialog', { name: 'Force pushing rewrites the remote' })).toBeVisible();
    expect(screen.getByText('ddddddd')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Force push' }));
    expect(hooks.gitPush).toHaveBeenLastCalledWith({ force: REMOTE_TIP });

    expect(await screen.findByText(en.git.remote.remoteChanged)).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Force push (with lease)' })).toBeNull();
  });

  it('checks out a remote-tracking branch from the branch menu', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [{ name: 'main', current: true, ahead: 0, behind: 0 }],
      remotes: [{ name: 'feat/remote', remote: 'origin', ref: 'origin/feat/remote' }],
    };

    render(<Panel />);

    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'Check out origin/feat/remote' }));
    expect(hooks.checkoutRemote).toHaveBeenCalledWith({ remoteRef: 'origin/feat/remote' });
  });
});

/** The commit form unmounts with the History tab, the rail and the chat; its text must not. */
describe('GitPanel: an unsent commit message', () => {
  const dirty = () =>
    repoState({
      status: {
        branch: { name: 'main', ahead: 0, behind: 0 },
        staged: [{ path: 'a.txt', status: 'modified' }],
        unstaged: [],
        untracked: [],
        conflicted: [],
        clean: false,
      },
    });
  const summary = () => screen.getByRole('textbox', { name: 'Summary' });
  const description = () => screen.getByRole('textbox', { name: 'Description (optional)' });

  async function typeMessage(user: ReturnType<typeof userEvent.setup>) {
    await user.type(summary(), 'fix: keep it');
    await user.type(description(), 'why it matters');
  }

  it('survives the History tab and the panel unmounting', async () => {
    const user = userEvent.setup();
    hooks.data = dirty();
    const first = render(<Panel />);
    await typeMessage(user);

    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('tab', { name: 'Changes' }));
    expect(summary()).toHaveValue('fix: keep it');

    first.unmount();
    render(<Panel />);
    expect(summary()).toHaveValue('fix: keep it');
    expect(description()).toHaveValue('why it matters');
  });

  it('stays with its chat and repository', async () => {
    const user = userEvent.setup();
    hooks.data = dirty();
    const first = render(<Panel />);
    await typeMessage(user);
    first.unmount();

    const otherChat = render(<Panel chatId="chat-2" />);
    expect(summary()).toHaveValue('');
    otherChat.unmount();

    hooks.data = { ...dirty(), workdir: '/srv/other', root: '/srv/other' } as ReturnType<
      typeof repoState
    >;
    const otherRepository = render(<Panel />);
    expect(summary()).toHaveValue('');
    otherRepository.unmount();

    hooks.data = dirty();
    render(<Panel />);
    expect(summary()).toHaveValue('fix: keep it');
  });

  it('is gone once committed', async () => {
    const user = userEvent.setup();
    hooks.commit.mockResolvedValue({ hash: 'abcdef1234567890', subject: 'fix: keep it' });
    hooks.data = dirty();
    const first = render(<Panel />);
    await typeMessage(user);
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));
    await waitFor(() => expect(summary()).toHaveValue(''));

    first.unmount();
    render(<Panel />);
    expect(summary()).toHaveValue('');
    expect(description()).toHaveValue('');
  });

  it('does not keep the untouched HEAD message once amend mode is gone', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    hooks.headMessage = { hash: 'abcdef1234567890', title: 'previous title', body: '' };
    hooks.data = dirty();
    const first = render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));
    await waitFor(() => expect(summary()).toHaveValue('previous title'));

    // Unmounting loses amend mode, as collapsing the rail does.
    first.unmount();
    render(<Panel />);
    expect(summary()).toHaveValue('');
  });

  it('keeps an edited amend message over a visit to History without asking again', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('mangostudio.git.amend-confirmed', 'true');
    hooks.headMessage = { hash: 'abcdef1234567890', title: 'previous title', body: '' };
    hooks.data = dirty();
    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Amend latest commit…' }));
    await user.type(summary(), ' reworded');

    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.click(screen.getByRole('tab', { name: 'Changes' }));

    expect(summary()).toHaveValue('previous title reworded');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
