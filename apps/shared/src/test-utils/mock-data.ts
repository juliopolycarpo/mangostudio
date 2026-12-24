import type { Chat, Message, SecretMetadataRow } from '../types';
import { fixtures } from './fixtures';

/** The user a session reports, as the auth client returns it. */
interface AuthUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string;
}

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

/** Creates a user fixture. Example: createMockUser({ name: 'Test User' }). */
export function createMockUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: fixtures.uuid(),
    name: fixtures.name(),
    email: fixtures.email(),
    emailVerified: false,
    ...overrides,
  };
}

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

/** Creates connector metadata. Example: createMockSecretMetadataRow({ provider: 'gemini' }). */
export function createMockSecretMetadataRow(
  overrides: Partial<SecretMetadataRow> = {}
): SecretMetadataRow {
  const now = Date.now();
  return {
    id: fixtures.uuid(),
    name: fixtures.companyName(),
    provider: 'gemini',
    configured: 1,
    source: 'bun-secrets',
    maskedSuffix: fixtures.suffix(),
    updatedAt: now,
    lastValidatedAt: now - 60_000,
    lastValidationError: null,
    enabledModels: JSON.stringify(['gemini-pro', 'gemini-flash']),
    userId: null,
    baseUrl: null,
    ...overrides,
  };
}

export const mockChats: Chat[] = [
  createMockChat({ id: 'chat-1', title: 'First Chat' }),
  createMockChat({ id: 'chat-2', title: 'Second Chat' }),
];
