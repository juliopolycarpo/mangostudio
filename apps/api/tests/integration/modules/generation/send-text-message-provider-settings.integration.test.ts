import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { sendTextMessage } from '../../../../src/modules/generation/application/send-text-message';
import { upsertProviderSettings } from '../../../../src/modules/provider-settings/infrastructure/provider-settings-repository';
import {
  getProvider,
  registerProvider,
} from '../../../../src/services/providers/core/provider-registry';
import type { AIProvider } from '../../../../src/services/providers/types';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../../support/factories';
import { createFakeLongTextProvider } from '../../../support/providers/fake-long-text-provider';

describe('sendTextMessage provider settings', () => {
  let realGeminiProvider: AIProvider;

  beforeEach(() => {
    realGeminiProvider = getProvider('gemini');
  });

  afterEach(() => {
    registerProvider(realGeminiProvider);
  });

  it("sends the user's output limit and thinking settings to the provider", async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const modelId = `respond-settings-model-${chat.id}`;
    await insertTestConnector(user.id, { provider: 'gemini', enabledModels: [modelId] });
    await upsertProviderSettings(getDb(), user.id, 'gemini', {
      provider: 'gemini',
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxOutputTokens: 900,
      maxToolIterations: 5,
      providerCompactionEnabled: true,
    });
    const fake = createFakeLongTextProvider({ chunks: ['Hi'], chunkIntervalMs: 0 });
    registerProvider({ ...fake.provider, providerType: 'gemini' });

    await sendTextMessage(
      { chatId: chat.id, userId: user.id, prompt: 'Hello', model: modelId },
      getDb()
    );

    expect(fake.generateTextStreamRequests).toHaveLength(1);
    expect(fake.generateTextStreamRequests[0]?.generationConfig).toEqual({
      thinkingEnabled: true,
      reasoningEffort: 'high',
      maxOutputTokens: 900,
      enableProviderCompaction: true,
    });
  });
});
