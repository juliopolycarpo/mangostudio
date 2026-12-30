import { createTimestampChatTitle, type UpdateChatBody } from '@mangostudio/shared/chat';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  deletedChatIds,
  useChatDetailQuery,
  useChatSearch,
  useChatsQuery,
  useCreateChatMutation,
  useDeleteChatMutation,
  useUpdateChatMutation,
} from '@/features/chat/queries';
import { ApiError } from '@/lib/utils';

import { chatPagingOf } from '../chat-list-pages';
import { readOpenChat, storeOpenChat } from '../lib/open-chat-store';

export function useChats() {
  const queryClient = useQueryClient();
  // A reload starts on the chat this tab had open. One deleted since falls
  // through to the newest, as one deleted elsewhere does below.
  const [currentChatId, setCurrentChatId] = useState(readOpenChat);
  // What the sidebar's search box holds, searched on the hub rather than over
  // the pages that happen to be loaded; blank asks for nothing.
  const [chatSearchText, setChatSearchText] = useState('');
  const chatSearch = useChatSearch(chatSearchText);

  const {
    data: chatsData,
    isLoading,
    error: queryError,
    refetch,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useChatsQuery();
  // Only `mutateAsync` is stable; the mutation object around it is new each render.
  const { mutateAsync: requestCreate } = useCreateChatMutation();
  const { mutateAsync: requestUpdate } = useUpdateChatMutation();
  const {
    mutateAsync: requestDelete,
    variables: deletedChatId,
    isError: deleteFailed,
  } = useDeleteChatMutation();

  const chats = useMemo(() => chatsData || [], [chatsData]);
  const error = queryError ? queryError.message : null;

  const chatPaging = chatPagingOf({
    hasNextPage: hasNextPage === true,
    isFetching: isFetching === true,
    isFetchingNextPage: isFetchingNextPage === true,
    isFetchNextPageError: isFetchNextPageError === true,
    fetchNextPage: fetchNextPage ?? (() => Promise.resolve()),
  });

  // With no explicit selection the newest chat opens, and stays open while it is
  // listed: the list reorders whenever a turn lands anywhere on the account, and
  // following its head would move the user to another chat mid-sentence.
  const [autoSelectedChatId, setAutoSelectedChatId] = useState<string | null>(null);
  if (currentChatId === null && !chats.some((chat) => chat.id === autoSelectedChatId)) {
    const newestChatId = chats.length > 0 ? chats[0].id : null;
    if (newestChatId !== autoSelectedChatId) setAutoSelectedChatId(newestChatId);
  }
  const effectiveChatId = currentChatId ?? autoSelectedChatId;
  useEffect(() => storeOpenChat(effectiveChatId), [effectiveChatId]);

  const loadChats = useCallback(async () => {
    await refetch();
  }, [refetch]);

  const createChat = useCallback(
    async (title?: string) => {
      const chat = await requestCreate({ title: title || createTimestampChatTitle() });
      setCurrentChatId(chat.id);
      return chat;
    },
    [requestCreate]
  );

  /**
   * Writes any of a chat's own fields.
   *
   * Fields that only make sense together go in one call. Machine and runner, or
   * machine and folder, as two writes would leave the chat briefly holding a
   * remote vendor on the local machine, or a folder of the machine it is about
   * to leave: a pairing nothing validates, and the state a turn submitted in
   * that window would dispatch on.
   *
   * @example
   * await updateChat(chat.id, { runner, environmentId });
   */
  const updateChat = useCallback(
    async (chatId: string, updates: UpdateChatBody) => {
      await requestUpdate({ id: chatId, updates });
    },
    [requestUpdate]
  );

  /**
   * The selection is compared inside the updater, not against the
   * `currentChatId` this closure captured.
   *
   * A caller can hold a `deleteChat` from before the chat it is deleting even
   * existed — `handleNewChatWithRunner` creates a chat, binds its runner, and
   * deletes it again when the bind fails, all through the one `useChats` object
   * it captured at the start. The captured `currentChatId` is then whatever was
   * selected before creation, so the comparison misses, the doomed chat's id
   * stays selected, and `currentChat` resolves to null on a surface with chats
   * in the sidebar.
   */
  const deleteChat = useCallback(
    async (chatId: string) => {
      await requestDelete(chatId);
      setCurrentChatId((selected) => {
        if (selected !== chatId) return selected;
        // `chats` is from before the request: another delete may have ended since.
        const deleted = [chatId, ...deletedChatIds(queryClient)];
        return chats.find((c) => !deleted.includes(c.id))?.id ?? null;
      });
    },
    [requestDelete, chats, queryClient]
  );

  const selectChat = useCallback((chatId: string) => {
    setCurrentChatId(chatId);
  }, []);

  // The list is a window onto the history, so the chat being worked in can be
  // outside it: a search result, a link, a chat older than the pages read.
  // Navigation must not depend on the window, so that chat is read by id —
  // but only once the list has settled, because the list may be about to
  // hold it. Once a later page does, the list's own row takes over. A chat
  // deleted here leaves the list a moment before the selection moves.
  const listedChat = chats.find((c) => c.id === effectiveChatId) ?? null;
  const { data: unlistedChat, error: unlistedChatError } = useChatDetailQuery(
    effectiveChatId,
    !isLoading && listedChat === null && (deletedChatId !== effectiveChatId || deleteFailed)
  );
  // Another device can delete the selected chat. Leaving the list does not say
  // so, since the list is only a window; the hub answering that it has no such
  // chat does. Moves on as deleting it here would.
  if (
    currentChatId !== null &&
    listedChat === null &&
    unlistedChatError instanceof ApiError &&
    unlistedChatError.code === ERROR_CODES.NOT_FOUND
  ) {
    setCurrentChatId(chats.length > 0 ? chats[0].id : null);
  }
  const currentChat = listedChat ?? unlistedChat ?? null;
  // The sidebar shows it pinned, so the open chat is never missing from the
  // list it is highlighted in.
  const pinnedChat = listedChat === null ? (unlistedChat ?? null) : null;

  return {
    chats,
    chatPaging,
    chatSearch,
    setChatSearchText,
    pinnedChat,
    currentChatId: effectiveChatId,
    currentChat,
    isLoading,
    error,
    loadChats,
    createChat,
    updateChat,
    deleteChat,
    selectChat,
    setCurrentChatId,
  };
}
