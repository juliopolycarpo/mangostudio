import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateShortText } from '../../../../src/modules/generation/application/generate-short-text';
import { SHORT_TEXT_GENERATION_TIMEOUT_MS } from '../../../../src/services/providers/core/generation-deadline';
import {
  getProvider,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type { AIProvider, TextGenerationRequest } from '../../../../src/services/providers/types';
import { insertTestConnector, insertTestUser } from '../../../support/factories';

describe('generateShortText', () => {
  let realProvider: AIProvider;
  let events: string[];
  let requests: TextGenerationRequest[];

  beforeEach(() => {
    realProvider = getProvider('openai-compatible');
    events = [];
    requests = [];
    registerProvider({
      ...realProvider,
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

  afterEach(() => {
    registerProvider(realProvider);
  });

  it('warms the provider of the requested model, then asks it without history or thinking', async () => {
    const user = await insertTestUser();
    await insertTestConnector(user.id, {
      provider: 'openai-compatible',
      enabledModels: ['short-model'],
    });
    const { signal } = new AbortController();

    const result = await generateShortText({
      userId: user.id,
      chatId: 'chat-1',
      environmentId: 'local',
      requestedModel: 'short-model',
      prompt: 'Name this chat',
      systemPrompt: 'Reply with a title',
      signal,
      maxOutputTokens: 32,
    });

    expect(result).toEqual({ text: 'Weekly notes', modelId: 'short-model' });
    expect(events).toEqual(['warm short-model', 'generate short-model']);
    expect(requests[0]).toMatchObject({
      userId: user.id,
      chatId: 'chat-1',
      environmentId: 'local',
      history: [],
      prompt: 'Name this chat',
      systemPrompt: 'Reply with a title',
      timeoutMs: SHORT_TEXT_GENERATION_TIMEOUT_MS,
      generationConfig: { thinkingEnabled: false, reasoningEffort: 'low', maxOutputTokens: 32 },
    });
    expect(requests[0]?.signal).toBe(signal);
  });
});
