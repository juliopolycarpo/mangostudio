import { describe, expect, it } from 'bun:test';

import Value from 'typebox/value';

import { MessageSchema } from '../../../src/chat/message';
import { ChatSchema } from '../../../src/chat/schemas';
import { createMockChat, createMockMessage, MOCK_MODELS } from '../../../src/test-utils/mock-data';

describe('mock-data test utils', () => {
  it('keeps default factory values valid against their shared schemas', () => {
    expect(Value.Check(ChatSchema, createMockChat())).toBe(true);
    expect(Value.Check(MessageSchema, createMockMessage())).toBe(true);
  });

  it('preserves Unicode, long text and unusual paths through related overrides', () => {
    const text = '雪 café 🥭\n../folder\\name '.repeat(200);
    const chat = createMockChat({ title: text });
    const message = createMockMessage({ chatId: chat.id, text });

    expect(chat.title).toBe(text);
    expect(message.text).toBe(text);
    expect(chat.updatedAt).toBeGreaterThanOrEqual(chat.createdAt);
  });

  it('createMockChat produces a valid chat shape with defaults', () => {
    const chat = createMockChat();

    expect(typeof chat.id).toBe('string');
    expect(chat.id.length).toBeGreaterThan(0);
    expect(typeof chat.title).toBe('string');
    expect(chat.title.length).toBeGreaterThan(0);
    expect(chat.textModel).toBe(MOCK_MODELS.text.id);
    expect(chat.imageModel).toBe(MOCK_MODELS.image.id);
    expect(typeof chat.createdAt).toBe('number');
    expect(typeof chat.updatedAt).toBe('number');
    expect(chat.updatedAt).toBeGreaterThanOrEqual(chat.createdAt);
  });

  it('createMockChat respects overrides', () => {
    const chat = createMockChat({ id: 'chat-123', title: 'My Chat' });

    expect(chat.id).toBe('chat-123');
    expect(chat.title).toBe('My Chat');
    expect(chat.textModel).toBe(MOCK_MODELS.text.id);
  });

  it('createMockMessage produces a valid message shape with defaults', () => {
    const message = createMockMessage();

    expect(typeof message.id).toBe('string');
    expect(typeof message.chatId).toBe('string');
    expect(message.role).toBe('user');
    expect(typeof message.text).toBe('string');
    expect(message.text.length).toBeGreaterThan(0);
    expect(message.interactionMode).toBe('chat');
    expect(typeof message.timestamp).toBe('number');
  });

  it('createMockMessage respects overrides', () => {
    const ts = Date.now();
    const message = createMockMessage({ id: 'msg-123', chatId: 'chat-1', timestamp: ts });

    expect(message.id).toBe('msg-123');
    expect(message.chatId).toBe('chat-1');
    expect(message.timestamp).toBe(ts);
  });
});
