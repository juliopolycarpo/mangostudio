import type { Message } from '@mangostudio/shared/chat';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import { messageKeys } from '@/features/chat/queries';
import type { MessagesCache } from '@/features/chat/transcript-pages';

import { patchMessageInCache } from '../message-cache-patch';

/**
 * Provides optimistic cache mutations for in-flight message updates.
 *
 * The transcript cache holds its NEWEST page first and each page chronological
 * (see `MessagesCache`), so the live turn — the user's message and the reply
 * being streamed — always belongs to `pages[0]`, appended at its end.
 */
export function useOptimisticMessages() {
  const queryClient = useQueryClient();

  /**
   * Adds the rows of a turn that is about to be sent. True when the transcript was
   * being read at that moment: the caller reads it again once the turn has ended,
   * because what that read would have brought is not on screen.
   */
  const appendOptimisticMessages = useCallback(
    (chatId: string, newMessages: Message[]): boolean => {
      const queryKey = messageKeys.list(chatId);
      const state = queryClient.getQueryState<MessagesCache>(queryKey);
      // Loading an older page adds to whatever the cache holds by then. Any other
      // read began before these rows and would drop them when it lands.
      const isBeingRead =
        state?.fetchStatus === 'fetching' && state.fetchMeta?.fetchMore === undefined;
      // The first read is let through: without it the chat would show only this turn.
      // It keeps these rows when it lands; see `boundedTranscriptRefetch`.
      if (isBeingRead && state.data !== undefined) {
        void queryClient.cancelQueries({ queryKey, exact: true });
      }
      queryClient.setQueryData<MessagesCache>(queryKey, (oldData) => {
        const base: MessagesCache = oldData ?? {
          pages: [{ messages: [], nextCursor: null }],
          pageParams: [null],
        };
        const firstPage = base.pages[0];
        if (!firstPage) return base;
        return {
          ...base,
          pages: [
            { ...firstPage, messages: [...firstPage.messages, ...newMessages] },
            ...base.pages.slice(1),
          ],
        };
      });
      return isBeingRead;
    },
    [queryClient]
  );

  const updateOptimisticMessage = useCallback(
    (chatId: string, msgId: string, updates: Partial<Message>) => {
      queryClient.setQueryData<MessagesCache>(messageKeys.list(chatId), (oldData) =>
        patchMessageInCache(oldData, msgId, updates)
      );
    },
    [queryClient]
  );

  /** Takes back the rows of a turn that was never sent. */
  const removeOptimisticMessages = useCallback(
    (chatId: string, msgIds: readonly string[]) => {
      queryClient.setQueryData<MessagesCache>(
        messageKeys.list(chatId),
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              messages: page.messages.filter((message) => !msgIds.includes(message.id)),
            })),
          }
      );
    },
    [queryClient]
  );

  return { appendOptimisticMessages, updateOptimisticMessage, removeOptimisticMessages };
}
