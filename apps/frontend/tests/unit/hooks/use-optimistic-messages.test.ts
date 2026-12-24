/**
 * Unit tests for useOptimisticMessages — optimistic cache mutation helpers.
 */

import { describe, expect, it } from 'bun:test';

import type { Message, MessagesPage } from '@mangostudio/shared/chat';
import type { InfiniteData } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';

import { messageKeys } from '../../../src/features/chat/queries';
import { useOptimisticMessages } from '../../../src/features/generation/hooks/use-optimistic-messages';
import { act, renderHook } from '../../support/harness/render';

type MessagesCache = InfiniteData<MessagesPage, string | null>;

function makeMessage(id: string, text: string): Message {
  return {
    id,
    chatId: 'test-chat',
    role: 'user',
    text,
    timestamp: Date.now(),
    isGenerating: false,
    interactionMode: 'chat',
  };
}

function makeCache(messages: Message[]): MessagesCache {
  return {
    pages: [{ messages, nextCursor: null }],
    pageParams: [null],
  };
}

/** Renders useOptimisticMessages plus useQueryClient so tests can inspect the cache. */
function renderOptimistic() {
  return renderHook(() => {
    const optimistic = useOptimisticMessages();
    const queryClient = useQueryClient();
    return { ...optimistic, queryClient };
  });
}

describe('appendOptimisticMessages', () => {
  it('seeds an empty cache on first call (cold cache)', () => {
    const { result } = renderOptimistic();

    const msg = makeMessage('m1', 'Hello');
    act(() => {
      result.current.appendOptimisticMessages('test-chat', [msg]);
    });

    const cache = result.current.queryClient.getQueryData<MessagesCache>(
      messageKeys.list('test-chat')
    );
    expect(cache?.pages[0]?.messages).toHaveLength(1);
    expect(cache?.pages[0]?.messages[0]?.id).toBe('m1');
  });

  it('appends messages to an existing cache page', () => {
    const existing = makeMessage('m-existing', 'Existing');
    const { result } = renderOptimistic();

    act(() => {
      result.current.queryClient.setQueryData(messageKeys.list('test-chat'), makeCache([existing]));
    });

    const added = makeMessage('m-added', 'Added');
    act(() => {
      result.current.appendOptimisticMessages('test-chat', [added]);
    });

    const cache = result.current.queryClient.getQueryData<MessagesCache>(
      messageKeys.list('test-chat')
    );
    expect(cache?.pages[0]?.messages).toHaveLength(2);
    expect(cache?.pages[0]?.messages.map((m) => m.id)).toEqual(['m-existing', 'm-added']);
  });
});

describe('removeOptimisticMessages', () => {
  it('takes only the named rows out of the cache', () => {
    const { result } = renderOptimistic();
    const rows = ['m-kept', 'm-user', 'm-ai'].map((id) => makeMessage(id, id));

    act(() => {
      result.current.queryClient.setQueryData(messageKeys.list('test-chat'), makeCache(rows));
      result.current.removeOptimisticMessages('test-chat', ['m-user', 'm-ai']);
    });

    const cache = result.current.queryClient.getQueryData<MessagesCache>(
      messageKeys.list('test-chat')
    );
    expect(cache?.pages[0]?.messages.map((message) => message.id)).toEqual(['m-kept']);
  });

  it('is a no-op when the cache is cold', () => {
    const { result } = renderOptimistic();

    act(() => result.current.removeOptimisticMessages('test-chat', ['m-user']));

    expect(result.current.queryClient.getQueryData(messageKeys.list('test-chat'))).toBeUndefined();
  });
});

describe('updateOptimisticMessage', () => {
  it('applies partial updates to a matching message in the cache', () => {
    const msg = makeMessage('m-upd', 'Original');
    const { result } = renderOptimistic();

    act(() => {
      result.current.queryClient.setQueryData(messageKeys.list('test-chat'), makeCache([msg]));
    });

    act(() => {
      result.current.updateOptimisticMessage('test-chat', 'm-upd', { text: 'Updated' });
    });

    const cache = result.current.queryClient.getQueryData<MessagesCache>(
      messageKeys.list('test-chat')
    );
    expect(cache?.pages[0]?.messages[0]?.text).toBe('Updated');
  });

  it('is a no-op when the cache is cold', () => {
    const { result } = renderOptimistic();

    act(() => {
      result.current.updateOptimisticMessage('test-chat', 'm-missing', { text: 'X' });
    });

    const cache = result.current.queryClient.getQueryData<MessagesCache>(
      messageKeys.list('test-chat')
    );
    expect(cache).toBeUndefined();
  });
});
