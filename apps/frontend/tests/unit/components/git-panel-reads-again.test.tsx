import { beforeEach, describe, expect, it, mock } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import type * as ApiClient from '@/lib/api-client';

import { render, screen, waitFor } from '../../support/harness/render';
import { createFakeGitApi } from '../../support/mocks/fake-git-api';

let api = createFakeGitApi();
let queryClient = createAppLikeQueryClient();

/** Reads stay fresh for 30 s, as in the app: only an explicit reread asks again. */
function createAppLikeQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
}

void mock.module('@/lib/api-client', () => ({
  client: {
    get api() {
      return api.client.api;
    },
  } as unknown as typeof ApiClient,
}));

const { GitPanel } = await import('@/features/workspace/GitPanel');
const { RailPanel } = await import('@/features/workspace/rail/RailPanel');
const { AppContext } = await import('@/lib/app-context');

/** The rail: the Repository panel, or another one in its place. */
function Rail({ shown }: { readonly shown: boolean }) {
  const app = {
    runner: { kind: 'mangostudio' },
    currentChatId: 'chat-1',
    currentEnvironmentId: null,
    isGenerating: false,
    handleReviewChanges: () => Promise.resolve(),
  };
  return (
    <QueryClientProvider client={queryClient}>
      <AppContext value={app as never}>
        <RailPanel title="Repository" closeMode="collapse" closeLabel="Collapse" onClose={() => {}}>
          {shown ? <GitPanel chatId="chat-1" /> : null}
        </RailPanel>
      </AppContext>
    </QueryClientProvider>
  );
}

const currentBranch = (name: string) => screen.findByRole('region', { name });
const refresh = () => screen.getByRole('button', { name: 'Refresh repository state' });

describe('Repository panel after Git work outside it', () => {
  beforeEach(() => {
    api = createFakeGitApi();
    queryClient = createAppLikeQueryClient();
  });

  it('reads the state again each time it is opened, and only once the first time', async () => {
    const view = render(<Rail shown />);
    await currentBranch('main');
    expect(api.reads.state, 'state reads for the first opening, expected 1').toBe(1);

    view.rerender(<Rail shown={false} />);
    api.repository.branch = 'feature';
    view.rerender(<Rail shown />);

    await currentBranch('feature');
    expect(api.reads.state, 'state reads after the second opening, expected 2').toBe(2);
  });

  // Editing in another window takes less than the stale time, and nothing announces it.
  it('reads the state again when the window is returned to, however fresh it is', async () => {
    render(<Rail shown />);
    await currentBranch('main');

    api.repository.branch = 'feature';
    window.dispatchEvent(new window.Event('visibilitychange'));

    await currentBranch('feature');
  });

  it('reads an earlier history again after the panel was closed', async () => {
    const user = userEvent.setup();
    const view = render(<Rail shown />);
    await currentBranch('main');
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await screen.findByText('initial');

    view.rerender(<Rail shown={false} />);
    api.repository.commits = ['made in a terminal', 'initial'];
    view.rerender(<Rail shown />);
    await currentBranch('main');
    await user.click(screen.getByRole('tab', { name: 'History' }));

    await screen.findByText('made in a terminal');
  });

  it('refreshes an open history and the branch list with the header button', async () => {
    const user = userEvent.setup();
    render(<Rail shown />);
    await currentBranch('main');
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await screen.findByText('initial');

    api.repository.commits = ['made in a terminal', 'initial'];
    api.repository.branches = ['main', 'f2'];
    await user.click(refresh());

    await screen.findByText('made in a terminal');
    await screen.findByRole('button', { name: 'Switch to f2', hidden: true });
  });

  it('refreshes an open diff with the header button', async () => {
    const user = userEvent.setup();
    render(<Rail shown />);
    await currentBranch('main');
    await user.click(screen.getByRole('button', { name: 'View diff for app.txt' }));
    await screen.findByText('first edit');

    api.repository.diffLine = 'second edit';
    await user.click(refresh());

    await screen.findByText('second edit');
  });

  it('reads the branches when their menu opens', async () => {
    const user = userEvent.setup();
    render(<Rail shown />);
    await currentBranch('main');
    await waitFor(() => expect(api.reads.branches).toBe(1));

    api.repository.branches = ['main', 'f2'];
    await user.click(screen.getByLabelText('Change branch'));

    await screen.findByRole('button', { name: 'Switch to f2' });
  });
});
