import type { ExternalThreadUsage } from '@mangostudio/shared/external-agents';
import { useCallback, useRef, useState } from 'react';

import type { ContextInfo, FallbackNotice } from '@/features/generation/types';

interface UseChatStreamOptions {
  currentChatId: string | null;
}

/** Manages SSE stream lifecycle: abort controller, generating state, context tracking. */
export function useChatStream({ currentChatId }: UseChatStreamOptions) {
  const [isGenerating, setIsGenerating] = useState(false);
  // Names its chat: a turn keeps streaming after the user opens another one.
  const [fallback, setFallback] = useState<{
    readonly chatId: string;
    readonly notice: FallbackNotice;
  } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  // The chat whose reply this page is reading as it is written. The ref is for
  // handlers that must see the value of this moment, not of their render.
  const [streamingChatId, setStreamingChatId] = useState<string | null>(null);
  const streamingChatIdRef = useRef<string | null>(null);

  // Per-chat context info cache — survives chat switches
  const contextCacheRef = useRef<Map<string, ContextInfo>>(new Map());
  // Per-chat vendor thread usage — cumulative totals survive chat switches
  const threadUsageCacheRef = useRef<Map<string, ExternalThreadUsage>>(new Map());
  // Version counter makes both caches reactive
  const [_cacheVersion, setCacheVersion] = useState(0);
  void _cacheVersion;

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const beginStream = useCallback((chatId: string, controller: AbortController) => {
    abortControllerRef.current = controller;
    streamingChatIdRef.current = chatId;
    setStreamingChatId(chatId);
  }, []);

  const endStream = useCallback(() => {
    abortControllerRef.current = null;
    streamingChatIdRef.current = null;
    setStreamingChatId(null);
  }, []);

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

  const clearFallbackNotice = useCallback(() => setFallback(null), []);

  return {
    isGenerating,
    setIsGenerating,
    contextInfo: currentChatId ? (contextCacheRef.current.get(currentChatId) ?? null) : null,
    threadUsage: currentChatId ? (threadUsageCacheRef.current.get(currentChatId) ?? null) : null,
    fallbackNotice: fallback !== null && fallback.chatId === currentChatId ? fallback.notice : null,
    setFallbackNotice,
    clearFallbackNotice,
    handleStop,
    abortControllerRef,
    streamingChatId,
    streamingChatIdRef,
    beginStream,
    endStream,
    seedContextInfo,
    updateThreadUsage,
    contextCache: contextCacheRef.current,
  };
}
