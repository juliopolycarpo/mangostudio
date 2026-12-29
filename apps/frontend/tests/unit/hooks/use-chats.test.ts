import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

import type { Chat, UpdateChatBody } from '@mangostudio/shared/chat';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { createMockChat } from '@mangostudio/shared/test-utils';

import { NO_MORE_CHATS } from '../../../src/features/chat/chat-list-pages';
import type { ChatSearchResult } from '../../../src/features/chat/queries';
import { claimTabForAccount, resetTabAccountForTest } from '../../../src/lib/tab-account';
import { ApiError } from '../../../src/lib/utils';
import { act, renderHook } from '../../support/harness/render';
import { useFakeTimers } from '../../support/harness/timers';

const CHAT_A: Chat = createMockChat({
  id: 'chat-a',
  title: 'Alpha',
  createdAt: 1,
  updatedAt: 1,
});
const CHAT_B: Chat = createMockChat({
  id: 'chat-b',
  title: 'Beta',
  createdAt: 2,
  updatedAt: 2,
});

type ChatsQueryResult = {
  data: Chat[] | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: ReturnType<typeof jest.fn>;
  hasNextPage?: boolean;
  isFetchingNextPage?: boolean;
  isFetching?: boolean;
  isFetchNextPageError?: boolean;
  fetchNextPage?: () => Promise<unknown>;
};

const { mockCreateChat, mockUpdateChat, mockDeleteChat, mockLoadChats, mockChatsQueryResult } = {
  mockCreateChat: jest.fn(),
  mockUpdateChat: jest.fn(),
  mockDeleteChat: jest.fn(),
  mockLoadChats: jest.fn(),
  mockChatsQueryResult: jest.fn((): ChatsQueryResult => ({
    data: [] as Chat[],
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  })),
};

const NO_SEARCH_RESULTS: ChatSearchResult = {
  chats: [],
  paging: NO_MORE_CHATS,
  isPending: false,
  isError: false,
};

const mockChatDetailQuery = jest.fn(
  (_chatId: string | null, _enabled: boolean): { data: Chat | undefined; error?: Error } => ({
    data: undefined,
  })
);
const mockChatSearch = jest.fn((_text: string): ChatSearchResult => NO_SEARCH_RESULTS);

/** What the delete mutation says of its latest call. */
let deletion: { variables?: string; isError?: boolean } = {};
/** Every chat a delete was sent for. */
let deletedIds: string[] = [];

void mock.module('../../../src/features/chat/queries', () => ({
  useChatsQuery: () => mockChatsQueryResult(),
  useChatDetailQuery: (chatId: string | null, enabled: boolean) =>
    mockChatDetailQuery(chatId, enabled),
  useChatSearch: (text: string) => mockChatSearch(text),
  useCreateChatMutation: () => ({ mutateAsync: mockCreateChat }),
  useUpdateChatMutation: () => ({ mutateAsync: mockUpdateChat }),
  useDeleteChatMutation: () => ({ mutateAsync: mockDeleteChat, ...deletion }),
  deletedChatIds: () => deletedIds,
}));

// Static imports are evaluated before any statement above runs, so the hook
// has to come in afterwards or it binds the real chat queries.
const { useChats } = await import('../../../src/features/chat/hooks/use-chats');

describe('useChats', () => {
  beforeEach(() => {
    useFakeTimers();
    jest.setSystemTime(new Date(2026, 4, 9, 7, 5));
    mockChatsQueryResult.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
      refetch: mockLoadChats,
    });
    // `clearAllMocks` below keeps return values, so the two mocks single cases
    // override are set back here.
    mockChatDetailQuery.mockReturnValue({ data: undefined });
    mockChatSearch.mockReturnValue(NO_SEARCH_RESULTS);
    mockCreateChat.mockResolvedValue({
      ...CHAT_A,
      id: 'chat-new',
      title: 'New Chat [2026-05-09 07:05]',
    });
    mockUpdateChat.mockResolvedValue({ success: true });
    mockDeleteChat.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('initial state', () => {
    it('exposes empty chats and null selection when query returns no data', () => {
      const { result } = renderHook(() => useChats());

      expect(result.current.chats).toEqual([]);
      expect(result.current.currentChatId).toBeNull();
      expect(result.current.currentChat).toBeNull();
      expect(result.current.isLoading).toBe(false);
      expect(result.current.error).toBeNull();
    });

    it('exposes isLoading=true while query is loading', () => {
      mockChatsQueryResult.mockReturnValue({
        data: undefined,
        isLoading: true,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      expect(result.current.isLoading).toBe(true);
      expect(result.current.chats).toEqual([]);
    });

    it('propagates the query error message as a string', () => {
      mockChatsQueryResult.mockReturnValue({
        data: undefined,
        isLoading: false,
        error: new Error('Network failure'),
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      expect(result.current.error).toBe('Network failure');
    });
  });

  describe('chat selection', () => {
    it('auto-selects the first chat when no explicit selection is made', () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      expect(result.current.currentChatId).toBe(CHAT_A.id);
      expect(result.current.currentChat).toEqual(CHAT_A);
    });

    it('keeps the auto-selected chat open when another chat moves to the top', () => {
      const listing = (data: Chat[]) =>
        mockChatsQueryResult.mockReturnValue({
          data,
          isLoading: false,
          error: null,
          refetch: mockLoadChats,
        });
      listing([CHAT_A, CHAT_B]);
      const { result, rerender } = renderHook(() => useChats());

      listing([CHAT_B, CHAT_A]);
      rerender();

      expect(result.current.currentChatId).toBe(CHAT_A.id);
      expect(result.current.currentChat).toEqual(CHAT_A);
    });

    it('auto-selects the next chat when the auto-selected one leaves the list', () => {
      const listing = (data: Chat[]) =>
        mockChatsQueryResult.mockReturnValue({
          data,
          isLoading: false,
          error: null,
          refetch: mockLoadChats,
        });
      listing([CHAT_A, CHAT_B]);
      const { result, rerender } = renderHook(() => useChats());

      listing([CHAT_B]);
      rerender();

      expect(result.current.currentChatId).toBe(CHAT_B.id);
    });

    it('selectChat changes the active chat', () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      act(() => {
        result.current.selectChat(CHAT_B.id);
      });

      expect(result.current.currentChatId).toBe(CHAT_B.id);
      expect(result.current.currentChat).toEqual(CHAT_B);
    });

    it('explicit selection takes precedence over auto-select', () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      act(() => {
        result.current.selectChat(CHAT_B.id);
      });

      expect(result.current.currentChatId).toBe(CHAT_B.id);
    });
  });

  describe('createChat', () => {
    it('creates an untitled chat with a timestamp fallback title', async () => {
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.createChat();
      });

      expect(mockCreateChat).toHaveBeenCalledWith({ title: 'New Chat [2026-05-09 07:05]' });
      expect(result.current.currentChatId).toBe('chat-new');
    });

    it('creates a chat with an explicit title when provided', async () => {
      mockCreateChat.mockResolvedValue({ ...CHAT_A, id: 'chat-explicit', title: 'My Chat' });

      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.createChat('My Chat');
      });

      expect(mockCreateChat).toHaveBeenCalledWith({ title: 'My Chat' });
      expect(result.current.currentChatId).toBe('chat-explicit');
    });
  });

  describe('updateChat', () => {
    it('sends the fields it is given to the update mutation', async () => {
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.updateChat(CHAT_A.id, { title: 'Renamed' });
        await result.current.updateChat(CHAT_A.id, { workdir: null });
      });

      expect(mockUpdateChat).toHaveBeenNthCalledWith(1, {
        id: CHAT_A.id,
        updates: { title: 'Renamed' },
      });
      expect(mockUpdateChat).toHaveBeenNthCalledWith(2, {
        id: CHAT_A.id,
        updates: { workdir: null },
      });
    });

    it.each([
      { runner: { kind: 'external', targetId: 'codex' }, environmentId: 'env-remote' },
      { workdir: '/srv/projects/mango', environmentId: 'env-remote' },
    ] satisfies UpdateChatBody[])('writes %j in one request', async (updates) => {
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.updateChat(CHAT_A.id, updates);
      });

      expect(mockUpdateChat).toHaveBeenCalledTimes(1);
      expect(mockUpdateChat).toHaveBeenCalledWith({ id: CHAT_A.id, updates });
    });

    it('is the same function on every render', () => {
      const { result, rerender } = renderHook(() => useChats());
      const { updateChat, createChat } = result.current;

      rerender();

      expect(result.current.updateChat).toBe(updateChat);
      expect(result.current.createChat).toBe(createChat);
    });
  });

  describe('deleteChat', () => {
    it('does not move to a chat that is being deleted too', async () => {
      const chatC = createMockChat({ id: 'chat-c', title: 'C' });
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B, chatC],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });
      const { result } = renderHook(() => useChats());
      act(() => result.current.selectChat(CHAT_A.id));
      deletedIds = [CHAT_B.id];

      await act(async () => {
        await result.current.deleteChat(CHAT_A.id);
      });

      expect(result.current.currentChatId).toBe('chat-c');
      deletedIds = [];
    });

    it('calls the delete mutation', async () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.deleteChat(CHAT_B.id);
      });

      expect(mockDeleteChat).toHaveBeenCalledWith(CHAT_B.id);
    });

    it('auto-selects the next remaining chat when the current chat is deleted', async () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      act(() => {
        result.current.selectChat(CHAT_A.id);
      });

      await act(async () => {
        await result.current.deleteChat(CHAT_A.id);
      });

      expect(result.current.currentChatId).toBe(CHAT_B.id);
    });

    it('sets currentChatId to null when the last chat is deleted', async () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result, rerender } = renderHook(() => useChats());

      act(() => {
        result.current.selectChat(CHAT_A.id);
      });

      await act(async () => {
        await result.current.deleteChat(CHAT_A.id);
      });

      // Simulate TanStack Query cache update: the deleted chat is removed.
      // Without this, auto-select would re-pick CHAT_A from the stale mock list.
      mockChatsQueryResult.mockReturnValue({
        data: [],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });
      rerender();

      expect(result.current.currentChatId).toBeNull();
    });

    it('clears a selection made after the callback was captured', async () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      // What the rollback in `handleNewChatWithRunner` does: it holds one
      // `useChats` object across creation and deletion, so the `deleteChat` it
      // calls predates the selection `createChat` made.
      const staleDeleteChat = result.current.deleteChat;
      act(() => {
        result.current.selectChat(CHAT_B.id);
      });

      await act(async () => {
        await staleDeleteChat(CHAT_B.id);
      });

      expect(result.current.currentChatId).toBe(CHAT_A.id);
    });

    it('does not change selection when a non-current chat is deleted', async () => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      const { result } = renderHook(() => useChats());

      act(() => {
        result.current.selectChat(CHAT_A.id);
      });

      await act(async () => {
        await result.current.deleteChat(CHAT_B.id);
      });

      expect(result.current.currentChatId).toBe(CHAT_A.id);
    });
  });

  describe('loadChats', () => {
    it('calls refetch', async () => {
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.loadChats();
      });

      expect(mockLoadChats).toHaveBeenCalledTimes(1);
    });
  });

  describe('chatPaging', () => {
    const fetchNextPage = jest.fn(() => Promise.resolve());

    function pagedQuery(paging: Partial<ChatsQueryResult>) {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
        hasNextPage: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        fetchNextPage,
        ...paging,
      });
    }

    it('reports what the query reports about the pages behind the loaded ones', () => {
      pagedQuery({ isFetching: true, isFetchingNextPage: true, isFetchNextPageError: true });

      const { result } = renderHook(() => useChats());

      expect(result.current.chatPaging).toMatchObject({
        hasMore: true,
        canLoadMore: false,
        isLoadingMore: true,
        loadFailed: true,
      });
    });

    it('reads the next page when one remains', async () => {
      pagedQuery({});
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.chatPaging.loadMore();
      });

      expect(fetchNextPage).toHaveBeenCalledTimes(1);
    });

    it('does not restart a page already loading, which fetchNextPage would cancel', async () => {
      pagedQuery({ isFetching: true, isFetchingNextPage: true });
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.chatPaging.loadMore();
      });

      expect(fetchNextPage).not.toHaveBeenCalled();
    });

    it('asks for nothing when the last page is loaded', async () => {
      pagedQuery({ hasNextPage: false });
      const { result } = renderHook(() => useChats());

      await act(async () => {
        await result.current.chatPaging.loadMore();
      });

      expect(result.current.chatPaging.hasMore).toBe(false);
      expect(fetchNextPage).not.toHaveBeenCalled();
    });
  });

  describe('a selected chat outside the loaded pages', () => {
    const DEEP_CHAT: Chat = createMockChat({ id: 'chat-deep', title: 'Deep', updatedAt: 0 });

    /** The `[chatId, enabled]` each render asked the by-id read with. */
    function lastDetailRequest() {
      const calls = mockChatDetailQuery.mock.calls;
      return calls[calls.length - 1];
    }

    beforeEach(() => {
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });
      mockChatDetailQuery.mockClear();
      mockChatDetailQuery.mockReturnValue({ data: undefined });
    });

    it('does not read by id the chat being deleted, unless the delete failed', () => {
      const { result, rerender } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-deep'));
      expect(lastDetailRequest()).toEqual(['chat-deep', true]);

      deletion = { variables: 'chat-deep', isError: false };
      rerender();
      expect(lastDetailRequest()).toEqual(['chat-deep', false]);

      deletion = { variables: 'chat-deep', isError: true };
      rerender();
      expect(lastDetailRequest()).toEqual(['chat-deep', true]);
      deletion = {};
    });

    it('does not read by id a chat the loaded pages hold', () => {
      const { result } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-b'));

      expect(lastDetailRequest()).toEqual(['chat-b', false]);
      expect(result.current.currentChat).toMatchObject({ id: 'chat-b' });
      expect(result.current.pinnedChat).toBeNull();
    });

    it('reads the selected chat by id when the pages do not hold it, and pins what returns', () => {
      mockChatDetailQuery.mockReturnValue({ data: DEEP_CHAT });
      const { result } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-deep'));

      expect(lastDetailRequest()).toEqual(['chat-deep', true]);
      expect(result.current.currentChat).toEqual(DEEP_CHAT);
      expect(result.current.pinnedChat).toEqual(DEEP_CHAT);
    });

    it('has no current chat yet while the by-id read is in flight', () => {
      const { result } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-deep'));

      expect(result.current.currentChat).toBeNull();
      expect(result.current.pinnedChat).toBeNull();
    });

    it('waits for the list before reading by id, since the list may be about to hold the chat', () => {
      mockChatsQueryResult.mockReturnValue({
        data: undefined,
        isLoading: true,
        error: null,
        refetch: mockLoadChats,
      });
      const { result } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-deep'));

      expect(lastDetailRequest()).toEqual(['chat-deep', false]);
    });

    /** Answers the by-id read of `chatId` with `error`, keeping the copy read before it. */
    function failDetailRead(chatId: string, error: Error) {
      mockChatDetailQuery.mockImplementation((requested) =>
        requested === chatId ? { data: DEEP_CHAT, error } : { data: undefined }
      );
    }

    it('opens the newest chat when the selected one was deleted elsewhere', () => {
      const { result } = renderHook(() => useChats());
      failDetailRead(
        'chat-deep',
        new ApiError({ error: 'Chat not found', code: ERROR_CODES.NOT_FOUND })
      );

      act(() => result.current.selectChat('chat-deep'));

      expect(result.current.currentChatId).toBe(CHAT_A.id);
      expect(result.current.currentChat).toEqual(CHAT_A);
      expect(result.current.pinnedChat).toBeNull();
    });

    it('selects nothing when the deleted chat was the only one', () => {
      mockChatsQueryResult.mockReturnValue({
        data: [],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });
      const { result } = renderHook(() => useChats());
      failDetailRead(
        'chat-deep',
        new ApiError({ error: 'Chat not found', code: ERROR_CODES.NOT_FOUND })
      );

      act(() => result.current.selectChat('chat-deep'));

      expect(result.current.currentChatId).toBeNull();
    });

    it('keeps the selection when the by-id read fails for another reason', () => {
      const { result } = renderHook(() => useChats());
      failDetailRead('chat-deep', new TypeError('Failed to fetch'));

      act(() => result.current.selectChat('chat-deep'));

      expect(result.current.currentChatId).toBe('chat-deep');
    });

    it('stops pinning once a later page brings the chat into the list', () => {
      mockChatDetailQuery.mockReturnValue({ data: DEEP_CHAT });
      const { result, rerender } = renderHook(() => useChats());
      act(() => result.current.selectChat('chat-deep'));
      mockChatsQueryResult.mockReturnValue({
        data: [CHAT_A, CHAT_B, DEEP_CHAT],
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

      rerender();

      expect(result.current.pinnedChat).toBeNull();
      expect(result.current.currentChat).toEqual(DEEP_CHAT);
    });
  });

  describe('chat search', () => {
    it('searches the text the sidebar reports, and reports the result back', () => {
      const searchResult: ChatSearchResult = {
        chats: [CHAT_B],
        paging: NO_MORE_CHATS,
        isPending: false,
        isError: false,
      };
      mockChatSearch.mockReturnValue(searchResult);
      const { result } = renderHook(() => useChats());
      expect(mockChatSearch).toHaveBeenLastCalledWith('');

      act(() => result.current.setChatSearchText('bet'));

      expect(mockChatSearch).toHaveBeenLastCalledWith('bet');
      expect(result.current.chatSearch).toBe(searchResult);
    });
  });

  describe('the open chat across a reload', () => {
    const listing = (data: Chat[]) =>
      mockChatsQueryResult.mockReturnValue({
        data,
        isLoading: false,
        error: null,
        refetch: mockLoadChats,
      });

    /** What a reload keeps is the tab's storage; the hook starts over. */
    const reload = (first: { unmount: () => void }) => {
      first.unmount();
      return renderHook(() => useChats());
    };

    it('opens the chosen chat, not the one that moved to the top', () => {
      listing([CHAT_A, CHAT_B]);
      const first = renderHook(() => useChats());
      act(() => first.result.current.selectChat(CHAT_B.id));
      listing([CHAT_A, CHAT_B]);

      const { result } = reload(first);

      expect(result.current.currentChatId).toBe(CHAT_B.id);
    });

    it('opens the chat that was open without ever being chosen', () => {
      listing([CHAT_A, CHAT_B]);
      const first = renderHook(() => useChats());
      listing([CHAT_B, CHAT_A]);

      const { result } = reload(first);

      expect(result.current.currentChatId).toBe(CHAT_A.id);
    });

    it('reads a chat that is not on the first page by its id', () => {
      listing([CHAT_A, CHAT_B]);
      const first = renderHook(() => useChats());
      act(() => first.result.current.selectChat(CHAT_B.id));
      listing([CHAT_A]);
      mockChatDetailQuery.mockReturnValue({ data: CHAT_B });

      const { result } = reload(first);

      expect(mockChatDetailQuery).toHaveBeenLastCalledWith(CHAT_B.id, true);
      expect(result.current.currentChat).toEqual(CHAT_B);
    });

    it('opens the newest chat when the one that was open is gone', () => {
      listing([CHAT_A, CHAT_B]);
      const first = renderHook(() => useChats());
      act(() => first.result.current.selectChat(CHAT_B.id));
      listing([CHAT_A]);
      mockChatDetailQuery.mockImplementation((chatId) =>
        chatId === CHAT_B.id
          ? {
              data: undefined,
              error: new ApiError({ error: 'Chat not found', code: ERROR_CODES.NOT_FOUND }),
            }
          : { data: undefined }
      );

      const { result } = reload(first);

      expect(result.current.currentChatId).toBe(CHAT_A.id);
      mockChatDetailQuery.mockImplementation(() => ({ data: undefined }));
    });

    it('does not carry the chat over to another account', () => {
      resetTabAccountForTest();
      claimTabForAccount('user-a');
      listing([CHAT_A, CHAT_B]);
      const first = renderHook(() => useChats());
      act(() => first.result.current.selectChat(CHAT_B.id));
      first.unmount();

      // The page load another account's sign-in forces.
      resetTabAccountForTest();
      claimTabForAccount('user-b');
      listing([CHAT_A]);
      renderHook(() => useChats());

      const asked = mockChatDetailQuery.mock.calls.map(([chatId]) => chatId);
      expect(
        asked.at(-1),
        `expected the second account's newest chat | received: ${asked.at(-1)}`
      ).toBe(CHAT_A.id);
      resetTabAccountForTest();
    });
  });
});
