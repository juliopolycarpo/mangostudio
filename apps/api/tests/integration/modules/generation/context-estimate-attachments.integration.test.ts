/**
 * Many OpenAI-compatible servers report no token usage. The estimate that takes
 * its place must not count an attached image by its base64 characters: a chat
 * shown as full is compacted or left by the automatic actions.
 */

import { expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { handleTurnCompleted } from '../../../../src/modules/generation/application/stream-text-turn-helpers';
import { insertTestChat, insertTestUser } from '../../../support/factories';

it.each([
  {
    provider: 'openai-compatible' as const,
    file: { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(800_000)}` } },
  },
  {
    provider: 'anthropic' as const,
    file: {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(800_000) },
    },
  },
])('an attached file does not fill the context estimate of $provider', async (sent) => {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  const loopMessages = [
    { role: 'user', content: [{ type: 'text', text: 'word '.repeat(400) }, sent.file] },
  ];

  const events = await Array.fromAsync(
    handleTurnCompleted({
      db: getDb(),
      userId: chat.userId,
      providerType: sent.provider,
      modelId: 'local-vision-model',
      chatId: chat.id,
      prompt: '',
      richHistory: [],
      effectiveSystemPrompt: undefined,
      toolDefs: [],
      rawProviderState: JSON.stringify({
        schemaVersion: 1,
        provider: sent.provider,
        mode: 'stateless-loop',
        modelName: 'local-vision-model',
        systemPromptHash: 'x',
        toolsetHash: 'y',
        loopMessages,
      }),
      degradedThisTurn: false,
      executionState: { durableProviderState: null, turnLocalState: null },
    })
  );

  const info = events.find((event) => event.type === 'context_info');
  const estimated = info?.type === 'context_info' ? info.estimatedInputTokens : 0;
  // The 2,000 characters of text are still counted.
  expect(estimated).toBeGreaterThan(500);
  expect(estimated, 'expected the text only | received the base64 counted as text').toBeLessThan(
    1000
  );
});
