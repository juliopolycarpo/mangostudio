/**
 * The rail warms a lazy panel body when the pointer reaches its dock button.
 *
 * Its own file because each lazy binding is module-level and keeps its first
 * result: this case needs the Git panel to load and the GitHub panel module to
 * be untouched, while `workspace-rail-lazy-panel.test.tsx` needs the first Git
 * import to fail. In one file, only one order of the two passes.
 */

import { afterEach, beforeEach, expect, it, mock } from 'bun:test';

import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import userEvent from '@testing-library/user-event';

import { render, screen, waitFor } from '../../support/harness/render';
import { FakeIdleScheduler } from '../../support/mocks/fake-idle-scheduler';

const chunkState = { githubEvaluations: 0 };

void mock.module('../../../src/features/chat/hooks/use-chat-todos', () => ({
  useChatTodos: () => ({ data: { todos: [], updatedAt: 0 } }),
}));

function GitPanelStub({ chatId }: { chatId: string }) {
  return <div data-testid="git-panel-content">{chatId}</div>;
}

void mock.module('../../../src/features/workspace/GitPanel', () => ({ GitPanel: GitPanelStub }));

function GithubPanelStub({ chatId }: { chatId: string }) {
  return <div data-testid="github-panel-content">{chatId}</div>;
}

// Evaluating the module is the stand-in for the browser fetching the chunk.
void mock.module('../../../src/features/github/components/GithubPanel', () => {
  chunkState.githubEvaluations += 1;
  return { GithubPanel: GithubPanelStub };
});

const { WorkspaceRail } = await import('../../../src/features/workspace/rail/WorkspaceRail');

// happy-dom has no requestIdleCallback; without this the idle warm-up falls
// back to a 2 s real timer that this case would race.
const idle = new FakeIdleScheduler();
beforeEach(() => {
  idle.install();
});
afterEach(() => {
  idle.restore();
});

it('starts a panel chunk when the pointer reaches its dock button, before the click', async () => {
  const user = userEvent.setup();
  render(
    <WorkspaceRail
      chatId="chat-1"
      workdir="/srv/projects/mango"
      settings={DEFAULT_WORKSPACE_SETTINGS.sidePanel}
    />
  );
  await screen.findByTestId('git-panel-content');
  expect(chunkState.githubEvaluations).toBe(0);

  // The idle warm-up has not run yet, so the hover is what starts the chunk.
  expect(idle.pending).toBe(1);
  await user.hover(screen.getByRole('button', { name: 'Show GitHub panel' }));

  await waitFor(() => expect(chunkState.githubEvaluations).toBe(1));
  expect(screen.queryByTestId('github-panel-content')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Show GitHub panel' }));
  expect(await screen.findByTestId('github-panel-content')).toBeInTheDocument();
  expect(chunkState.githubEvaluations).toBe(1);
});
