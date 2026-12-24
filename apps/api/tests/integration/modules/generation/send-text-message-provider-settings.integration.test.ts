import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { sendTextMessage } from '../../../../src/modules/generation/application/send-text-message';
import { upsertProviderSettings } from '../../../../src/modules/provider-settings/infrastructure/provider-settings-repository';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { createFakeLongTextProvider } from '../../../support/providers/fake-long-text-provider';

describe('sendTextMessage provider settings', () => {
  const installProvider = useProviderOverride();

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
    installProvider({ ...fake.provider, providerType: 'gemini' });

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
