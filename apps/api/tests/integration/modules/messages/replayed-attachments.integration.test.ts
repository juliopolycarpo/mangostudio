/**
 * A turn that replays the stored history does not send earlier files again. The
 * model must still read that they existed, whichever provider the chat moved to,
 * and so must the model that writes a compaction summary.
 */

import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import {
  insertChatAttachment,
  linkAttachmentsToMessage,
} from '../../../../src/modules/attachments/infrastructure/attachment-repository';
import { compactChatUseCase } from '../../../../src/modules/chats/application/context-compaction';
import {
  loadHistory,
  loadRichHistory,
} from '../../../../src/modules/messages/infrastructure/message-repository';
import { CHATGPT_RESPONSES_POLICY } from '../../../../src/services/providers/chatgpt/index';
import {
  buildAnthropicReplay,
  buildChatCompletionsReplay,
  buildGeminiInteractionsReplay,
  buildOpenAIResponsesReplay,
} from '../../../../src/services/providers/core/replay-builder';
import { buildResponsesAgentTurnInput } from '../../../../src/services/providers/core/responses-protocol/request-builder';
import type { ChatTurnContext } from '../../../../src/services/providers/types';
import {
  insertTestChat,
  insertTestConnector,
  insertTestMessage,
  insertTestUser,
} from '../../../support/factories';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const NAMED_CONTRACT =
  '[The user attached "contract.pdf" (application/pdf, 2048 bytes) to this message. The file is not included here.]';

async function seedChatWithContract(text: string): Promise<{ userId: string; chatId: string }> {
  const db = getDb();
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  const messageId = await insertTestMessage(chat.id, { text, timestamp: Date.now() - 2000 });
  const attachmentId = `contract-${chat.id}`;
  await insertChatAttachment(
    {
      id: attachmentId,
      userId: user.id,
      chatId: chat.id,
      originalName: 'contract.pdf',
      storedName: `${attachmentId}.pdf`,
      relativePath: `${chat.id}/${attachmentId}.pdf`,
      url: `/uploads/${chat.id}/${attachmentId}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 2048,
      kind: 'pdf',
      createdAt: Date.now() - 3000,
    },
    db
  );
  await linkAttachmentsToMessage(
    {
      attachmentIds: [attachmentId],
      userId: user.id,
      chatId: chat.id,
      messageId,
      updatedAt: Date.now(),
    },
    db
  );
  await insertTestMessage(chat.id, {
    role: 'ai',
    text: 'It has nine clauses.',
    timestamp: Date.now() - 1000,
  });
  return { userId: user.id, chatId: chat.id };
}

const REPLAYS: ReadonlyArray<{
  provider: string;
  build: (history: ChatTurnContext[]) => unknown;
}> = [
  { provider: 'OpenAI', build: buildOpenAIResponsesReplay },
  { provider: 'Gemini', build: buildGeminiInteractionsReplay },
  { provider: 'Chat Completions', build: buildChatCompletionsReplay },
  {
    provider: 'Anthropic',
    build: (history) => buildAnthropicReplay(history, { includeToolCalls: true }),
  },
  {
    provider: 'ChatGPT',
    build: (history) =>
      buildResponsesAgentTurnInput({
        req: { userId: 'u1', modelName: 'gpt-5.5', history, prompt: 'What does clause 4 say?' },
        policy: CHATGPT_RESPONSES_POLICY,
      }),
  },
];

const installProvider = useProviderOverride();

describe('an attachment of an earlier message', () => {
  it.each(REPLAYS)('is named in the history replayed to $provider', async ({ build }) => {
    const { chatId } = await seedChatWithContract('Review this');

    const replay = JSON.stringify(build(await loadRichHistory(chatId, {}, getDb())));

    expect(replay).toContain(JSON.stringify(`Review this\n\n${NAMED_CONTRACT}`));
  });

  it('is named in the text history, alone when the message had no text', async () => {
    const { chatId } = await seedChatWithContract('');

    const history = await loadHistory(chatId, {}, getDb());

    expect(history.map((turn) => turn.text)).toEqual([NAMED_CONTRACT, 'It has nine clauses.']);
  });

  it('is named to the model that summarizes the chat', async () => {
    const { userId, chatId } = await seedChatWithContract('Review this');
    const modelId = `summary-attachment-${chatId}`;
    await insertTestConnector(userId, { enabledModels: [modelId] });
    const prompts: string[] = [];
    installProvider({
      providerType: 'openai-compatible',
      generateText: (request) => {
        prompts.push(request.prompt);
        return Promise.resolve({ text: 'Summary.' });
      },
      listModels: () => Promise.resolve([]),
      generateAgentTurnStream: refuseAgentTurn,
      healthcheck: () => Promise.resolve(),
    });

    await compactChatUseCase({ chatId, userId, model: modelId }, getDb());

    expect(prompts).toEqual([
      `User: Review this\n\n${NAMED_CONTRACT}\n\nAssistant: It has nine clauses.`,
    ]);
  });
});
