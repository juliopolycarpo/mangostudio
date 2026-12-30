import { describe, expect, it } from 'bun:test';

import type { Message } from '@mangostudio/shared/chat';
import type { TurnCheckpointPart } from '@mangostudio/shared/turn-recovery';

import { findInterruptedTurn } from '@/features/chat/lib/interrupted-turn';

const CHECKPOINT: TurnCheckpointPart = {
  type: 'turn_checkpoint',
  version: 1,
  turnId: 'turn-1',
  status: 'interrupted',
  reasonCode: 'server_restart',
  sequence: 3,
  startedAt: 1,
  checkpointedAt: 2,
  provider: 'openai',
  modelName: 'gpt-test',
  agentId: 'default',
  lastAssistantText: 'partial response',
  todoSnapshot: [],
  completedCalls: [],
  incompleteCalls: [],
};

function message(index: number, overrides: Partial<Message> = {}): Message {
  const role = index % 2 === 0 ? 'user' : 'ai';
  return {
    id: `message-${index}`,
    chatId: 'chat-1',
    role,
    text: `text ${index}`,
    timestamp: index,
    parts: [{ type: 'text', text: `text ${index}` }],
    ...overrides,
  };
}

/** A user/ai transcript of `length` messages, ai on the odd indices. */
function transcript(length: number): Message[] {
  return Array.from({ length }, (_, index) => message(index));
}

describe('findInterruptedTurn', () => {
  it('returns null across a long transcript with no interrupted turn', () => {
    expect(findInterruptedTurn(transcript(500))).toBeNull();
  });

  it('returns the interrupted checkpoint of the newest reply', () => {
    const messages = transcript(10);
    messages[5] = message(5, { parts: [{ ...CHECKPOINT, turnId: 'older' }] });
    messages[9] = message(9, { parts: [{ ...CHECKPOINT, turnId: 'newest' }] });

    const found = findInterruptedTurn(messages);

    expect(found?.messageId).toBe('message-9');
    expect(found?.checkpoint.turnId).toBe('newest');
  });

  // The notice stayed above the composer for good, and Resume restarted the old turn.
  it('leaves an interrupted turn behind once a later turn has answered', () => {
    const messages = transcript(10);
    messages[7] = message(7, { parts: [CHECKPOINT] });

    const found = findInterruptedTurn(messages);
    expect(
      found,
      `expected no interrupted turn: the newest reply is message-9 | received: ${found?.messageId}`
    ).toBeNull();
  });

  it('still offers the turn when the message after it has no reply yet', () => {
    const messages = transcript(10);
    messages[9] = message(9, { parts: [CHECKPOINT] });

    expect(findInterruptedTurn([...messages, message(10)])?.messageId).toBe('message-9');
  });

  it('ignores checkpoints that are resumed or dismissed', () => {
    const messages = transcript(10);
    messages[9] = message(9, {
      role: 'ai',
      parts: [{ ...CHECKPOINT, status: 'resumed' }],
    });

    expect(findInterruptedTurn(messages)).toBeNull();
  });

  it('rejects a part that claims interruption but fails schema validation', () => {
    const messages = transcript(10);
    messages[9] = message(9, {
      role: 'ai',
      parts: [{ type: 'turn_checkpoint', status: 'interrupted' } as never],
    });

    expect(findInterruptedTurn(messages)).toBeNull();
  });

  it('detects a checkpoint landing on the existing tail message mid-stream', () => {
    const messages = transcript(500);
    expect(findInterruptedTurn(messages)).toBeNull();

    const tail = messages[499] as Message;
    const interrupted = [...messages.slice(0, 499), { ...tail, parts: [CHECKPOINT] }];

    expect(findInterruptedTurn(interrupted)?.messageId).toBe(tail.id);
  });
});
