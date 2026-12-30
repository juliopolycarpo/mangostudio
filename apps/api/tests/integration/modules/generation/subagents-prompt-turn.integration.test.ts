import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { resolveTurnContext } from '../../../../src/modules/generation/application/resolve-turn-context';
import { insertTestChat, insertTestUser } from '../../../support/factories';

describe('a turn that may delegate', () => {
  it('tells the model which subagents it may use, in the stable system prompt', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);

    const context = await resolveTurnContext(
      {
        chatId: chat.id,
        userId: user.id,
        prompt: 'Hello',
        resolvedModel: { modelId: 'subagents-model', providerType: 'openai-compatible' },
      },
      getDb()
    );

    // The continuation hash covers it, so a stateful provider sees a new list.
    expect(context.continuationSystemPrompt).toContain('<available-subagents>');
    expect(context.effectiveSystemPrompt).toContain('\n- explore — ');
  });
});
