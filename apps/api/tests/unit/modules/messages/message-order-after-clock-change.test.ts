/**
 * A clock set back (dual boot, dead battery, restored VM) must not file a new turn
 * above the messages already stored: it would be off the newest page, and the model
 * would read the history out of order.
 */

import { describe, expect, it } from 'bun:test';

import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import {
  persistAiResponse,
  persistImageTurn,
  persistTextTurnStart,
  persistUserMessage,
} from '../../../../src/modules/generation/infrastructure/conversation-persistence';
import { createMessageUseCase } from '../../../../src/modules/messages/application/create-message';
import {
  insertMessage,
  listByChatId,
  loadHistory,
} from '../../../../src/modules/messages/infrastructure/message-repository';
import { generateId } from '../../../../src/utils/id';
import { insertTestChat, insertTestMessage, insertTestUser } from '../../../support/factories';

/** The newest message stored before the clock was set back. */
const BEFORE_CORRECTION = 2_000_000_000_000;
/** What the corrected clock reads afterwards. */
const AFTER_CORRECTION = 1_700_000_000_000;

async function chatWithOlderMessage(): Promise<{ userId: string; chatId: string }> {
  const user = await insertTestUser();
  const chat = await insertTestChat(user.id);
  await insertTestMessage(chat.id, { text: 'before', timestamp: BEFORE_CORRECTION });
  return { userId: user.id, chatId: chat.id };
}

async function newestPage(chatId: string): Promise<Array<[string, number]>> {
  const { messages } = await listByChatId(chatId, { order: 'desc', limit: 2 }, getDb());
  return messages.map((message) => [message.text, message.timestamp]);
}

describe('message order after the clock is set back', () => {
  it('files a streamed turn after what the chat holds, the reply after its prompt', async () => {
    const { userId, chatId } = await chatWithOlderMessage();

    await persistTextTurnStart(
      {
        userId,
        chatId,
        userMessageId: generateId(),
        assistantMessageId: generateId(),
        displayPrompt: 'question',
        timestamp: AFTER_CORRECTION,
        interactionMode: 'agent',
        modelName: 'test-model',
        assistantParts: [],
      },
      getDb()
    );

    expect(await newestPage(chatId)).toEqual([
      ['question', BEFORE_CORRECTION + 1],
      ['', BEFORE_CORRECTION + 2],
    ]);
    const history = await loadHistory(chatId, {}, getDb());
    expect(history.map((turn) => turn.text)).toEqual(['before', 'question', '']);
  });

  it('files a prompt and the reply stored later in order', async () => {
    const { userId, chatId } = await chatWithOlderMessage();

    const asked = await persistUserMessage(
      { id: generateId(), userId, chatId, text: 'question', timestamp: AFTER_CORRECTION },
      getDb()
    );
    const answered = await persistAiResponse(
      {
        id: generateId(),
        chatId,
        text: 'answer',
        timestamp: AFTER_CORRECTION + 500,
        generationTime: '0.5s',
        modelName: 'test-model',
      },
      getDb()
    );

    expect([asked.timestamp, answered]).toEqual([BEFORE_CORRECTION + 1, BEFORE_CORRECTION + 2]);
    expect(await newestPage(chatId)).toEqual([
      ['question', BEFORE_CORRECTION + 1],
      ['answer', BEFORE_CORRECTION + 2],
    ]);
  });

  it('files an image turn after what the chat holds', async () => {
    const { userId, chatId } = await chatWithOlderMessage();

    const stored = await persistImageTurn(
      {
        userId,
        chatId,
        userMsgId: generateId(),
        aiMsgId: generateId(),
        prompt: 'a lake',
        generatedImages: [],
        userTimestamp: AFTER_CORRECTION,
        aiTimestamp: AFTER_CORRECTION + 500,
      },
      getDb()
    );

    expect(stored).toEqual({
      userTimestamp: BEFORE_CORRECTION + 1,
      aiTimestamp: BEFORE_CORRECTION + 2,
    });
  });

  it('keeps the given time on a clock that runs forward, and in other chats', async () => {
    const { chatId } = await chatWithOlderMessage();
    const user = await insertTestUser();
    const other = await insertTestChat(user.id);
    const message = {
      role: 'user' as const,
      text: 'question',
      isGenerating: false,
      interactionMode: 'chat' as const,
    };

    const elsewhere = await insertMessage(
      { ...message, id: generateId(), chatId: other.id, timestamp: AFTER_CORRECTION },
      getDb()
    );
    const later = await insertMessage(
      { ...message, id: generateId(), chatId, timestamp: BEFORE_CORRECTION + 60_000 },
      getDb()
    );

    expect([elsewhere, later]).toEqual([AFTER_CORRECTION, BEFORE_CORRECTION + 60_000]);
  });

  it('stores the time as given when the row belongs at that place', async () => {
    const { chatId } = await chatWithOlderMessage();

    const stored = await persistAiResponse(
      {
        id: generateId(),
        chatId,
        text: 'summary',
        timestamp: BEFORE_CORRECTION,
        generationTime: '0.0s',
        modelName: 'test-model',
      },
      getDb(),
      { keepTimestamp: true }
    );

    expect(stored).toBe(BEFORE_CORRECTION);
  });

  it('keeps the time a caller of the messages API gives, in whatever order they arrive', async () => {
    const { userId, chatId } = await chatWithOlderMessage();

    await createMessageUseCase(
      {
        id: generateId(),
        chatId,
        userId,
        role: 'user',
        text: 'imported',
        timestamp: AFTER_CORRECTION,
        interactionMode: 'chat',
      },
      getDb()
    );

    expect(await newestPage(chatId)).toEqual([
      ['imported', AFTER_CORRECTION],
      ['before', BEFORE_CORRECTION],
    ]);
  });

  it('reads the newest timestamp of the chat with one index seek', async () => {
    const plan = await sql<{ detail: string }>`
      explain query plan select max("timestamp") from "messages" where "chatId" = ${'chat'}
    `.execute(getDb());

    expect(plan.rows.map((row) => row.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_messages_chat_id_timestamp'
    );
  });
});
