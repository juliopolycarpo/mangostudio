import { beforeEach, describe, expect, it } from 'bun:test';

import { generateShortText } from '../../../../src/modules/generation/application/generate-short-text';
import {
  resetReplyShutdownForTest,
  stopRunningReplies,
} from '../../../../src/modules/generation/application/reply-shutdown';
import { SHORT_TEXT_GENERATION_TIMEOUT_MS } from '../../../../src/services/providers/core/generation-deadline';
import { getProvider } from '../../../../src/services/providers/core/provider-registry';
import type { TextGenerationRequest } from '../../../../src/services/providers/types';
import { insertTestConnector, insertTestUser } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';

describe('generateShortText', () => {
  const installProvider = useProviderOverride();
  let events: string[];
  let requests: TextGenerationRequest[];

  beforeEach(() => {
    events = [];
    requests = [];
    installProvider({
      ...getProvider('openai-compatible'),
      warmup: (request) => {
        events.push(`warm ${request?.modelName}`);
        return Promise.resolve();
      },
      generateText: (request) => {
        events.push(`generate ${request.modelName}`);
        requests.push(request);
        return Promise.resolve({ text: 'Weekly notes' });
      },
    });
  });

  it('warms the provider of the requested model, then asks it without history or thinking', async () => {
    const user = await insertTestUser();
    await insertTestConnector(user.id, {
      provider: 'openai-compatible',
      enabledModels: ['short-model'],
    });
    const caller = new AbortController();

    const result = await generateShortText({
      userId: user.id,
      requestedModel: 'short-model',
      prompt: 'Name this chat',
      systemPrompt: 'Reply with a title',
      signal: caller.signal,
      maxOutputTokens: 32,
    });

    expect(result).toEqual({ text: 'Weekly notes', modelId: 'short-model' });
    expect(events).toEqual(['warm short-model', 'generate short-model']);
    expect(requests[0]).toMatchObject({
      userId: user.id,
      history: [],
      prompt: 'Name this chat',
      systemPrompt: 'Reply with a title',
      timeoutMs: SHORT_TEXT_GENERATION_TIMEOUT_MS,
      generationConfig: { thinkingEnabled: false, reasoningEffort: 'low', maxOutputTokens: 32 },
    });
    caller.abort('caller gone');
    expect(requests[0]?.signal?.reason).toBe('caller gone');
  });

  it('ends when the hub stops', async () => {
    const user = await insertTestUser();
    await insertTestConnector(user.id, {
      provider: 'openai-compatible',
      enabledModels: ['short-model'],
    });
    installProvider({
      ...getProvider('openai-compatible'),
      warmup: () => Promise.resolve(),
      generateText: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error(String(signal.reason))));
          void stopRunningReplies({ graceMs: 1 });
        }),
    });

    try {
      await expect(
        generateShortText({
          userId: user.id,
          requestedModel: 'short-model',
          prompt: 'Name this chat',
          maxOutputTokens: 32,
        })
      ).rejects.toThrow('server_restart');
    } finally {
      resetReplyShutdownForTest();
    }
  });
});
