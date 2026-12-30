import { beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import { useQuery } from '@tanstack/react-query';

import type * as ApiClient from '@/lib/api-client';

import { act, renderHook, waitFor } from '../../support/harness/render';

const revertRequest = jest.fn();

void mock.module('@/lib/api-client', () => ({
  client: {
    api: { chats: () => ({ checkpoints: () => ({ revert: { post: revertRequest } }) }) },
  } as unknown as typeof ApiClient,
}));

// Static imports are evaluated before the mock above, so the hook comes in afterwards.
const { useRevertChatFileCheckpoints } =
  await import('@/features/chat/hooks/use-chat-file-checkpoints');

const readGitState = jest.fn(() => Promise.resolve({ state: 'repo' }));
const readDiff = jest.fn(() => Promise.resolve('diff'));

/** The revert beside the two reads an open Git panel holds for the chat. */
function renderRevert() {
  return renderHook(() => ({
    gitState: useQuery({ queryKey: ['git-state', 'chat-1'], queryFn: readGitState }),
    diff: useQuery({ queryKey: ['git-diff', 'chat-1', 'a.txt'], queryFn: readDiff }),
    revert: useRevertChatFileCheckpoints('chat-1'),
  }));
}

beforeEach(() => {
  revertRequest.mockReset();
  readGitState.mockClear();
  readDiff.mockClear();
});

describe('useRevertChatFileCheckpoints', () => {
  it.each([
    ['worked', { data: { revertedFiles: 3, uncheckpointedSources: [] }, error: null }],
    ['was refused', { data: null, error: { status: 409, value: { error: 'changed' } } }],
  ])('reads the Git state and the diffs again after a revert that %s', async (_, response) => {
    revertRequest.mockResolvedValue(response);
    const { result } = renderRevert();
    await waitFor(() => expect(result.current.diff.isSuccess).toBe(true));
    await waitFor(() => expect(result.current.gitState.isSuccess).toBe(true));

    await act(() => result.current.revert.mutateAsync('message-1').catch(() => undefined));

    await waitFor(() =>
      expect({
        gitStateReads: readGitState.mock.calls.length,
        diffReads: readDiff.mock.calls.length,
      }).toEqual({ gitStateReads: 2, diffReads: 2 })
    );
  });
});
