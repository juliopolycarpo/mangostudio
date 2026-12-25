import { afterEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import {
  compactChatUseCase,
  summarizeToNewChatUseCase,
} from '../../../../src/modules/chats/application/context-compaction';
import { loadHistory } from '../../../../src/modules/messages/infrastructure/message-repository';
import {
  insertTestChat,
  insertTestConnector,
  insertTestMessage,
  insertTestUser,
} from '../../../support/factories';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

afterEach(() => {
  restoreRealtimeBus();
});

const installProvider = useProviderOverride();

function registerSummaryProvider(summaryText: string): void {
  installProvider({
    providerType: 'openai-compatible',
    generateText: () => Promise.resolve({ text: summaryText }),
    listModels: () => Promise.resolve([]),
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck: () => Promise.resolve(),
  });
}

/** A chat with one prior message, so `compactChatUseCase` has history to summarize. */
async function seedCompactableChat(modelId: string): Promise<{ userId: string; chatId: string }> {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  await insertTestConnector(user.id, { enabledModels: [modelId] });
  await insertTestMessage(chat.id, {
    text: 'Where did we leave off?',
    timestamp: Date.now() - 1000,
  });

  return { userId: user.id, chatId: chat.id };
}

describe('compactChatUseCase realtime invalidation', () => {
  it('publishes exactly one chats invalidation for the acting user', async () => {
    const db = getDb();
    const modelId = `compaction-model-${Date.now()}`;
    registerSummaryProvider('Summary of the conversation.');
    const { userId, chatId } = await seedCompactableChat(modelId);
    const bus = installRecordingRealtimeBus();

    await compactChatUseCase({ chatId, userId, model: modelId }, db);

    expect(bus.chatListFramesFor(userId)).toHaveLength(1);
    expect(bus.activityFramesFor(userId)).toHaveLength(0);
  });
});

describe('summarizeToNewChatUseCase realtime invalidation', () => {
  it('publishes exactly one chats invalidation for the acting user', async () => {
    const db = getDb();
    const modelId = `handoff-model-${Date.now()}`;
    registerSummaryProvider('Summary for handoff.');
    const { userId, chatId } = await seedCompactableChat(modelId);
    const bus = installRecordingRealtimeBus();

    await summarizeToNewChatUseCase({ chatId, userId, model: modelId }, db);

    expect(bus.chatListFramesFor(userId)).toHaveLength(1);
    expect(bus.activityFramesFor(userId)).toHaveLength(0);
  });
});

describe('compactChatUseCase and messages sent meanwhile', () => {
  it('keeps a message stored while the summary was written in the model history', async () => {
    const db = getDb();
    const modelId = `compaction-meanwhile-${Date.now()}`;
    const summaryRequested = Promise.withResolvers<void>();
    const summary = Promise.withResolvers<{ text: string }>();
    installProvider({
      providerType: 'openai-compatible',
      generateText: () => {
        summaryRequested.resolve();
        return summary.promise;
      },
      listModels: () => Promise.resolve([]),
      generateAgentTurnStream: refuseAgentTurn,
      healthcheck: () => Promise.resolve(),
    });
    const { userId, chatId } = await seedCompactableChat(modelId);

    const compaction = compactChatUseCase({ chatId, userId, model: modelId }, db);
    await summaryRequested.promise;
    await insertTestMessage(chatId, { text: 'sent from another tab' });
    await insertTestMessage(chatId, { role: 'ai', text: 'answered there' });
    summary.resolve({ text: 'Summary.' });
    const { contextInfo } = await compaction;

    const history = (await loadHistory(chatId, {}, db)).map((turn) => turn.text);
    expect(
      history,
      `(history after compaction): expected the summary, then both messages sent meanwhile | received: ${JSON.stringify(history)}`
    ).toEqual(['Summary.', 'sent from another tab', 'answered there']);
    const summaryOnly = Math.ceil('Summary.'.length / 4);
    expect(
      contextInfo?.estimatedInputTokens,
      `expected the estimate to count the messages after the summary, more than ${summaryOnly} tokens`
    ).toBeGreaterThan(summaryOnly);
  });
});

describe('a chat whose turn is still generating', () => {
  it.each([
    { name: 'compactChatUseCase', summarize: compactChatUseCase },
    { name: 'summarizeToNewChatUseCase', summarize: summarizeToNewChatUseCase },
  ])('$name refuses it, whose answer the summary would cut off', async ({ summarize }) => {
    const db = getDb();
    const modelId = `compaction-running-${crypto.randomUUID()}`;
    let summaries = 0;
    installProvider({
      providerType: 'openai-compatible',
      generateText: () => {
        summaries += 1;
        return Promise.resolve({ text: 'Summary.' });
      },
      listModels: () => Promise.resolve([]),
      generateAgentTurnStream: refuseAgentTurn,
      healthcheck: () => Promise.resolve(),
    });
    const { userId, chatId } = await seedCompactableChat(modelId);
    await insertTestMessage(chatId, { role: 'ai', text: 'The answer begins', isGenerating: true });

    const outcome = await summarize({ chatId, userId, model: modelId }, db).then(
      () => 'summarized',
      (error: unknown) => (error instanceof Error ? error.name : String(error))
    );

    expect(
      outcome,
      `(summary during a turn): expected ChatTurnRunningCompactionError | received: ${outcome}`
    ).toBe('ChatTurnRunningCompactionError');
    expect(summaries, 'expected no summary call').toBe(0);
    const chats = await db.selectFrom('chats').select('id').where('userId', '=', userId).execute();
    expect(
      chats.map((chat) => chat.id),
      'expected no new chat'
    ).toEqual([chatId]);
  });
});
