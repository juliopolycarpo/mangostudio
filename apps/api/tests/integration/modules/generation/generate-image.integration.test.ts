import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { ChatNotFoundError } from '../../../../src/modules/chats/domain/chat-ownership';
import { createChat } from '../../../../src/modules/chats/infrastructure/chat-repository';
import {
  generateImage,
  ImageProviderNotSupportedError,
} from '../../../../src/modules/generation/application/generate-image';
import type { ImageGenerationRequest } from '../../../../src/services/providers/types';
import { ensureTestUsers, insertTestConnector } from '../../../support/factories';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';
import { useProviderOverride } from '../../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../../support/providers/refuse-agent-turn';

const TEST_USER = {
  id: 'test-user-generate-image',
  name: 'Generate Image User',
  email: 'generate-image@mangostudio.test',
};

beforeAll(() => ensureTestUsers(TEST_USER));

const installProvider = useProviderOverride();

function registerImageProvider(
  capturedRequests: ImageGenerationRequest[],
  responseImageUrl: string
): void {
  installProvider({
    providerType: 'openai-compatible',
    generateText: () => Promise.resolve({ text: '' }),
    generateImage: (request) => {
      capturedRequests.push(request);
      return Promise.resolve({ imageUrl: responseImageUrl });
    },
    listModels: () => Promise.resolve([]),
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck: () => Promise.resolve(),
  });
}

function registerNoImageProvider(): void {
  installProvider({
    providerType: 'openai-compatible',
    generateText: () => Promise.resolve({ text: '' }),
    // generateImage is undefined
    listModels: () => Promise.resolve([]),
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck: () => Promise.resolve(),
  });
}

describe('generateImage', () => {
  it('throws ChatNotFoundError if chat does not exist', async () => {
    const db = getDb();
    let caughtError: unknown;
    try {
      await generateImage(
        {
          chatId: 'non-existent-chat',
          userId: TEST_USER.id,
          prompt: 'A cute cat',
          model: 'test-image-model',
        },
        db
      );
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(ChatNotFoundError);
  });

  it('throws ImageProviderNotSupportedError if provider does not support image generation', async () => {
    const db = getDb();
    registerNoImageProvider();

    const now = Date.now();
    const modelId = `no-support-model-${now}`;
    await insertTestConnector(TEST_USER.id, { enabledModels: [modelId] });

    const chat = await createChat({ title: 'Generate Image Chat', userId: TEST_USER.id }, db);
    const chatId = chat.id;

    let caughtError: unknown;
    try {
      await generateImage(
        {
          chatId,
          userId: TEST_USER.id,
          prompt: 'A cute cat',
          model: modelId,
        },
        db
      );
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(ImageProviderNotSupportedError);
  });

  it('generates and persists an image successfully', async () => {
    const db = getDb();
    const capturedRequests: ImageGenerationRequest[] = [];
    registerImageProvider(capturedRequests, 'https://example.com/cat.png');

    const now = Date.now();
    const modelId = `success-model-${now}`;
    await insertTestConnector(TEST_USER.id, { enabledModels: [modelId] });

    const chat = await createChat(
      { title: 'Generate Image Chat Success', userId: TEST_USER.id },
      db
    );
    const chatId = chat.id;

    const result = await generateImage(
      {
        chatId,
        userId: TEST_USER.id,
        prompt: 'A cute cat',
        model: modelId,
        imageQuality: 'HD',
        systemPrompt: 'You are an artist.',
        referenceImageUrl: 'https://example.com/ref.png',
      },
      db
    );

    // Verify result object
    expect(result.userMessage.text).toBe('A cute cat');
    expect(result.userMessage.referenceImage).toBe('https://example.com/ref.png');
    expect(result.aiMessage.imageUrl).toBe('https://example.com/cat.png');
    expect(result.aiMessage.modelName).toBe(modelId);
    expect(result.aiMessage.generatedImages).toHaveLength(1);
    expect(result.aiMessage.generatedImages[0].imageUrl).toBe('https://example.com/cat.png');

    // Verify provider call
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].prompt).toBe('A cute cat');
    expect(capturedRequests[0].systemPrompt).toBe('You are an artist.');
    expect(capturedRequests[0].imageSize).toBe('HD');
    expect(capturedRequests[0].referenceImageUrl).toBe('https://example.com/ref.png');

    // Verify persistence
    const messages = await db
      .selectFrom('messages')
      .selectAll()
      .where('chatId', '=', chatId)
      .orderBy('timestamp', 'asc')
      .execute();

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[0].text).toBe('A cute cat');

    expect(messages[1].role).toBe('ai');
    expect(messages[1].text).toBe('');

    const generatedImages = await db
      .selectFrom('generated_images')
      .selectAll()
      .where('messageId', '=', messages[1].id)
      .execute();

    expect(generatedImages).toHaveLength(1);
    expect(generatedImages[0].imageUrl).toBe('https://example.com/cat.png');
    expect(generatedImages[0].modelName).toBe(modelId);
  });
});

describe('generateImage realtime invalidation', () => {
  afterEach(() => {
    restoreRealtimeBus();
  });

  it('publishes exactly one activity invalidation for the acting user', async () => {
    const db = getDb();
    registerImageProvider([], 'https://example.com/realtime.png');

    const now = Date.now();
    const modelId = `realtime-model-${now}`;
    await insertTestConnector(TEST_USER.id, { enabledModels: [modelId] });

    const chat = await createChat(
      { title: 'Generate Image Realtime Chat', userId: TEST_USER.id },
      db
    );
    const bus = installRecordingRealtimeBus();

    await generateImage(
      { chatId: chat.id, userId: TEST_USER.id, prompt: 'A calm lake at sunrise.', model: modelId },
      db
    );

    expect(bus.chatListFramesFor(TEST_USER.id)).toHaveLength(1);
    expect(bus.activityFramesFor(TEST_USER.id)).toHaveLength(0);
  });
});
