import { describe, expect, it } from 'bun:test';

import { renderHook } from '@testing-library/react';

import { selectLastUsedModel } from '@/features/chat/hooks/use-chat-has-turns';
import type { MessagesCache } from '@/features/chat/transcript-pages';
import { useActiveChatModel } from '@/hooks/use-active-chat-model';

const CATALOG = {
  configured: true,
  status: 'ready' as const,
  allModels: [],
  textModels: [
    { modelId: 'first-model', resourceName: 'first', displayName: 'First', supportedActions: [] },
    { modelId: 'agent-model', resourceName: 'agent', displayName: 'Agent', supportedActions: [] },
  ],
  imageModels: [],
  discoveredTextModels: [],
  discoveredImageModels: [],
};

function activeModel(sources: Partial<Parameters<typeof useActiveChatModel>[0]>) {
  return renderHook(() =>
    useActiveChatModel({ catalog: CATALOG, isCatalogResolved: true, hasTurns: false, ...sources })
  ).result.current;
}

describe('useActiveChatModel', () => {
  it('names the agent model when the chat chose none', () => {
    expect(
      activeModel({ agentModel: 'agent-model', lastUsedModel: 'first-model' }).activeModel
    ).toBe('agent-model');
  });

  it('keeps the chat model over the agent model, even when it left the catalog', () => {
    expect(
      activeModel({ currentTextModel: 'gone-model', agentModel: 'agent-model' }).activeModel
    ).toBe('gone-model');
  });

  it('waits for the agent or transcript only when the chat chose no model', () => {
    expect(activeModel({ isChoicePending: true }).isModelResolving).toBe(true);
    expect(
      activeModel({ isChoicePending: true, currentTextModel: 'first-model' }).isModelResolving
    ).toBe(false);
  });
});

describe('the provider lock', () => {
  const providers = ['deepseek', 'openai'] as const;
  const catalog = {
    ...CATALOG,
    textModels: CATALOG.textModels.map((model, index) => ({
      ...model,
      provider: providers[index],
    })),
  };

  it('starts with the first reply, not with the model picked before it', () => {
    const picked = { catalog, currentTextModel: 'first-model' };
    expect(activeModel({ ...picked, hasTurns: false }).lockedProvider).toBeNull();
    expect(activeModel({ ...picked, hasTurns: true }).lockedProvider).toBe('deepseek');
  });
});

describe('selectLastUsedModel', () => {
  it('skips image turns and compaction summaries', () => {
    const base = { chatId: 'chat', role: 'ai', text: '', timestamp: 1 };
    const cache = {
      pages: [
        {
          messages: [
            { ...base, id: '1', modelName: 'used-model', interactionMode: 'agent' },
            { ...base, id: '2', modelName: 'image-model', interactionMode: 'image' },
            {
              ...base,
              id: '3',
              modelName: 'summary-model',
              interactionMode: 'chat',
              parts: [{ type: 'system_event', event: 'chat_compacted' }],
            },
          ],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    } as unknown as MessagesCache;

    expect(selectLastUsedModel(cache)).toBe('used-model');
  });
});
