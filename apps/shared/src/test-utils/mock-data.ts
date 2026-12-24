import type { Chat, Message } from '../types';
import { fixtures } from './fixtures';

/**
 * Standard mock models for consistent testing across API and Frontend.
 */
export const MOCK_MODELS = {
  text: {
    id: 'gemini-2.5-flash',
    name: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    description: 'Fast and versatile model for most tasks.',
  },
  image: {
    id: 'gemini-2.0-flash-exp-image',
    name: 'models/gemini-2.0-flash-exp-image',
    displayName: 'Gemini 2.0 Flash (Image)',
    description: 'Specialized for high-quality image generation.',
  },
};

/** Creates a chat fixture with ordered timestamps. Example: createMockChat({ title: 'Test' }). */
export function createMockChat(overrides: Partial<Chat> = {}): Chat {
  const now = Date.now();
  return {
    id: fixtures.uuid(),
    title: fixtures.words(3),
    createdAt: now - 1000,
    updatedAt: now,
    model: null,
    textModel: MOCK_MODELS.text.id,
    imageModel: MOCK_MODELS.image.id,
    runner: { kind: 'mangostudio', agentId: 'default' },
    runnerPermissions: {},
    runnerModelSelection: {},
    workdir: null,
    environmentId: 'local',
    restrictToolsToWorkdir: null,
    ...overrides,
  };
}

/** Creates a message fixture. Example: createMockMessage({ chatId: chat.id }). */
export function createMockMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: fixtures.uuid(),
    chatId: fixtures.uuid(),
    role: 'user',
    text: fixtures.sentence(),
    interactionMode: 'chat',
    timestamp: Date.now(),
    ...overrides,
  };
}

export const mockChats: Chat[] = [
  createMockChat({ id: 'chat-1', title: 'First Chat' }),
  createMockChat({ id: 'chat-2', title: 'Second Chat' }),
];
