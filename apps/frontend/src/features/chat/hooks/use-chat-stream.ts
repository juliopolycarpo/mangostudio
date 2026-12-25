import type { ExternalThreadUsage } from '@mangostudio/shared/external-agents';
import { useCallback, useRef, useState } from 'react';

import type { ContextInfo, FallbackNotice } from '@/features/generation/types';

interface UseChatStreamOptions {
  currentChatId: string | null;
}

/** One turn this page is sending or reading. */
export interface PageTurn {
  /** Null while the chat for a first message is being created. */
  chatId: string | null;
  /** Gives up the chat creation, or tears the stream's reader down. */
  readonly controller: AbortController;
  /** The server's id for the reply, once the stream has named it. */
  messageId: string | null;
  /** A stop has been handed to the server. */
  stopRequested: boolean;
}

/**
 * Manages SSE stream lifecycle: the turns in progress, one per chat, and context tracking.
 * Turns of different chats run side by side, so nothing here is "the" turn of the page.
 */
export function useChatStream({ currentChatId }: UseChatStreamOptions) {
  // The ref is for handlers that must see the value of this moment, not of their
  // render; the version counter below re-renders when a turn comes or goes.
  const turnsRef = useRef(new Map<string | null, PageTurn>());
  const [_turnsVersion, setTurnsVersion] = useState(0);
  void _turnsVersion;
  // Names its chat: a turn keeps streaming after the user opens another one.
  const [fallback, setFallback] = useState<{
    readonly chatId: string;
    readonly notice: FallbackNotice;
  } | null>(null);

  // Per-chat context info cache — survives chat switches
  const contextCacheRef = useRef<Map<string, ContextInfo>>(new Map());
  // Per-chat vendor thread usage — cumulative totals survive chat switches
  const threadUsageCacheRef = useRef<Map<string, ExternalThreadUsage>>(new Map());
  // Version counter makes both caches reactive
  const [_cacheVersion, setCacheVersion] = useState(0);
  void _cacheVersion;

  const turnOf = useCallback((chatId: string | null) => turnsRef.current.get(chatId), []);

  /** Null when the chat already has a turn: a chat answers one message at a time. */
  const beginTurn = useCallback((chatId: string | null): PageTurn | null => {
    if (turnsRef.current.has(chatId)) return null;
    const turn: PageTurn = {
      chatId,
      controller: new AbortController(),
      messageId: null,
      stopRequested: false,
    };
    turnsRef.current.set(chatId, turn);
    setTurnsVersion((v) => v + 1);
    return turn;
  }, []);

  /** Files the turn of a first message under the chat that was created for it. */
  const assignTurn = useCallback((turn: PageTurn, chatId: string) => {
    turnsRef.current.delete(turn.chatId);
    turn.chatId = chatId;
    turnsRef.current.set(chatId, turn);
    setTurnsVersion((v) => v + 1);
  }, []);

  const endTurn = useCallback((turn: PageTurn) => {
    turnsRef.current.delete(turn.chatId);
    setTurnsVersion((v) => v + 1);
  }, []);

  /** The chats whose replies this page is reading as they are written. */
  const streamedChatIds = useCallback(
    () => [...turnsRef.current.keys()].filter((chatId) => chatId !== null),
    []
  );

  const seedContextInfo = useCallback((chatId: string, info: ContextInfo) => {
    contextCacheRef.current.set(chatId, info);
    setCacheVersion((v) => v + 1);
  }, []);

  const updateThreadUsage = useCallback((chatId: string, usage: ExternalThreadUsage) => {
    // Called for every chunk once a turn has reported usage; most carry the same object.
    if (threadUsageCacheRef.current.get(chatId) === usage) return;
    threadUsageCacheRef.current.set(chatId, usage);
    setCacheVersion((v) => v + 1);
  }, []);

  const setFallbackNotice = useCallback((chatId: string, notice: FallbackNotice) => {
    setFallback({ chatId, notice });
  }, []);

  const clearFallbackNotice = useCallback(
    (chatId: string | null) =>
      setFallback((current) => (current?.chatId === chatId ? null : current)),
    []
  );

  return {
    turnOf,
    beginTurn,
    assignTurn,
    endTurn,
    streamedChatIds,
    contextInfo: currentChatId ? (contextCacheRef.current.get(currentChatId) ?? null) : null,
    threadUsage: currentChatId ? (threadUsageCacheRef.current.get(currentChatId) ?? null) : null,
    fallbackNotice: fallback !== null && fallback.chatId === currentChatId ? fallback.notice : null,
    setFallbackNotice,
    clearFallbackNotice,
    seedContextInfo,
    updateThreadUsage,
    contextCache: contextCacheRef.current,
  };
}
