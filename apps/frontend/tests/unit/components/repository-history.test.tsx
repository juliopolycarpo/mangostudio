/** The commit list's paging, over its real query. */

import { describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { RepositoryHistory } from '@/features/workspace/RepositoryHistory';

import { act, render, screen, waitFor } from '../../support/harness/render';
import { installFetchScenario } from '../../support/mocks/create-fetch-scenario';

const scenario = installFetchScenario();

function commit(subject: string) {
  const hash = Bun.hash(subject).toString(16).padStart(40, '0');
  return {
    hash,
    shortHash: hash.slice(-7),
    subject,
    author: 'Alice',
    authoredAt: '2026-08-25T00:00:00Z',
    refs: [],
    changedFiles: 1,
    additions: 1,
    deletions: 0,
  };
}

let queryClient: QueryClient;
function QueryClientProbe() {
  queryClient = useQueryClient();
  return null;
}

describe('RepositoryHistory', () => {
  it('lets a running refresh finish before it reads the next page', async () => {
    let commits = [commit('Old commit')];
    let held: Promise<void> = Promise.resolve();
    scenario.fetchMock.mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input, 'http://localhost');
      const isNextPage = url.searchParams.has('cursor');
      if (!isNextPage) await held;
      return Response.json(
        isNextPage
          ? { commits: [commit('Oldest commit')], nextCursor: undefined }
          : { commits, nextCursor: 'older' }
      );
    });
    render(
      <>
        <QueryClientProbe />
        <RepositoryHistory chatId="chat-1" onOpenDiff={jest.fn()} />
      </>
    );
    const loadMore = await screen.findByRole('button', { name: en.git.history.loadMore });

    const refresh = Promise.withResolvers<void>();
    held = refresh.promise;
    commits = [commit('New commit'), ...commits];
    act(() => void queryClient.invalidateQueries());
    await userEvent.click(loadMore);
    await act(async () => {
      refresh.resolve();
      await refresh.promise;
    });

    expect(await screen.findByText('New commit')).toBeInTheDocument();
    await waitFor(() => expect(loadMore).toBeEnabled());
    await userEvent.click(loadMore);
    expect(await screen.findByText('Oldest commit')).toBeInTheDocument();
  });
});
