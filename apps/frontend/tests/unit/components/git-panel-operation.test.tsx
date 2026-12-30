import { beforeEach, describe, expect, it } from 'bun:test';

import type { GitOperation } from '@mangostudio/shared/git';
import userEvent from '@testing-library/user-event';

import { ApiError } from '../../../src/lib/utils';
import { Panel, repoState } from '../../support/harness/git-panel';
import { render, screen } from '../../support/harness/render';
import { gitPanelHooks as hooks, resetGitPanelHooks } from '../../support/mocks/git-panel-hooks';

/** A clean repository, or one with an untracked file, with `operation` in progress. */
function withOperation(operation: GitOperation, untracked: readonly string[] = []) {
  return repoState({
    status: {
      branch: { name: null, detachedAt: 'abcdef1234567890', ahead: 0, behind: 0 },
      staged: [],
      unstaged: [],
      untracked: untracked.map((path) => ({ path, status: 'untracked' })),
      conflicted: [],
      clean: untracked.length === 0,
      operation,
    },
  });
}

const summary = () => screen.queryByRole('textbox', { name: 'Summary' });

describe('GitPanel with a Git operation in progress', () => {
  beforeEach(resetGitPanelHooks);

  it.each<[GitOperation, string, RegExp]>([
    [{ kind: 'cherry-pick' }, 'Cherry-pick not finished', /"git cherry-pick --skip"/],
    [{ kind: 'revert' }, 'Revert not finished', /"git revert --skip".*"git revert --abort"/],
    [
      { kind: 'rebase', replaying: true },
      'Rebase not finished',
      /"git rebase --continue".*"git rebase --abort"/,
    ],
    [{ kind: 'rebase' }, 'Rebase not finished', /"git rebase --continue".*"git rebase --abort"/],
    [
      { kind: 'cherry-pick', betweenCommits: true },
      'Cherry-pick not finished',
      /"git cherry-pick --continue".*"git cherry-pick --abort"/,
    ],
    [{ kind: 'rebase', betweenCommits: true }, 'Rebase not finished', /"git rebase --skip"/],
    [{ kind: 'am', replaying: true }, 'Patches not fully applied', /"git am --continue"/],
  ])('names %j on a clean tree, with its commands', (operation, title, commands) => {
    hooks.data = withOperation(operation);

    render(<Panel />);

    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText(commands)).toBeInTheDocument();
  });

  it('warns before the commit form that a commit can take the picked commit’s author', () => {
    hooks.data = withOperation({ kind: 'cherry-pick' }, ['mine.txt']);

    render(<Panel />);

    const notice = screen.getByText('Cherry-pick not finished');
    expect(screen.getByText(/can take the picked commit’s author/)).toBeInTheDocument();
    expect(
      notice.compareDocumentPosition(summary() as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
      'expected the notice above the commit form'
    ).toBeTruthy();
  });

  it('draws no commit form and no amend while a rebase applies a commit', async () => {
    const user = userEvent.setup();
    hooks.data = withOperation({ kind: 'rebase', replaying: true }, ['notes.txt']);

    render(<Panel />);

    expect(summary()).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    expect(screen.getByRole('menuitem', { name: 'Amend latest commit…' })).toBeDisabled();
  });

  it('keeps the commit form at a rebase stop that applies nothing', () => {
    hooks.data = withOperation({ kind: 'rebase' }, ['notes.txt']);

    render(<Panel />);

    expect(summary()).toBeInTheDocument();
  });

  it('says why a commit was refused when the rebase started after the panel was read', async () => {
    const user = userEvent.setup();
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
    hooks.commit.mockRejectedValue(
      new ApiError({
        error: 'Nothing was committed.',
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'rebase' },
      })
    );

    render(<Panel />);
    await user.type(screen.getByRole('textbox', { name: 'Summary' }), 'Ship');
    await user.click(screen.getByRole('button', { name: 'Commit changes' }));

    expect(await screen.findByText(/"git rebase" is applying a commit/)).toBeInTheDocument();
  });

  it.each([
    ['GIT_OPERATION_UNFINISHED', { operation: 'rebase' }, /"git rebase" is applying a commit/],
    ['GIT_CONFLICTS_UNRESOLVED', undefined, /files are still in conflict/],
  ] as const)('says why a stash was refused with %s', async (code, details, reason) => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.stashSave.mockRejectedValue(
      new ApiError({ error: 'Nothing was stashed.', code, ...(details && { details }) })
    );

    render(<Panel />);
    await user.click(screen.getByRole('button', { name: 'More repository actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Stashes…' }));
    await user.click(screen.getByRole('button', { name: 'Save stash' }));

    expect(await screen.findByText(reason)).toBeInTheDocument();
  });

  it('says which operation keeps the branch from being switched', async () => {
    const user = userEvent.setup();
    hooks.data = repoState();
    hooks.branches = {
      branches: [{ name: 'topic', current: false, ahead: 0, behind: 0 }],
      remotes: [],
    };
    hooks.branchSwitch.mockRejectedValue(
      new ApiError({
        error: 'Refused.',
        code: 'GIT_OPERATION_UNFINISHED',
        details: { operation: 'rebase' },
      })
    );

    render(<Panel />);
    await user.click(screen.getByLabelText('Change branch'));
    await user.click(screen.getByRole('button', { name: 'Switch to topic' }));

    expect(
      await screen.findByText(
        /cannot be switched while "git rebase" is in progress\. .*"git rebase --abort"/
      )
    ).toBeInTheDocument();
  });
});
