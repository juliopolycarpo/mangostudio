import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CHAT_ACTIVITY_TOPIC } from '@mangostudio/shared/realtime';

import {
  listChatActivity,
  registerActiveTurn,
  setTurnWait,
} from '../../../../src/modules/generation/application/active-turn-registry';
import {
  installRecordingRealtimeBus,
  type RecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';

let bus: RecordingRealtimeBus;
let releases: (() => void)[] = [];
let userId = '';

function startTurn(chatId: string, owner = userId): () => void {
  const release = registerActiveTurn(`message-${crypto.randomUUID()}`, {
    userId: owner,
    chatId,
    abort: () => {},
  });
  releases.push(release);
  return release;
}

const frames = () =>
  bus.published.filter(
    (entry) =>
      entry.userId === userId &&
      entry.message.type === 'invalidate' &&
      entry.message.topic === CHAT_ACTIVITY_TOPIC
  ).length;

beforeEach(() => {
  userId = `user-${crypto.randomUUID()}`;
  bus = installRecordingRealtimeBus();
});

afterEach(() => {
  for (const release of releases) release();
  releases = [];
  restoreRealtimeBus();
});

describe('listChatActivity', () => {
  it('lists each of the account chats with a live turn and nobody else’s', () => {
    startTurn('chat-a');
    startTurn('chat-b');
    startTurn('chat-c', 'someone-else');
    setTurnWait('chat-b', 'approval-1', true);

    expect(listChatActivity(userId)).toEqual([
      { chatId: 'chat-a', state: 'answering' },
      { chatId: 'chat-b', state: 'waiting' },
    ]);
  });

  it('waits until the last request of a turn is answered', () => {
    startTurn('chat-a');
    setTurnWait('chat-a', 'approval-1', true);
    setTurnWait('chat-a', 'approval-2', true);

    setTurnWait('chat-a', 'approval-1', false);
    expect(listChatActivity(userId)).toEqual([{ chatId: 'chat-a', state: 'waiting' }]);

    setTurnWait('chat-a', 'approval-2', false);
    expect(listChatActivity(userId)).toEqual([{ chatId: 'chat-a', state: 'answering' }]);
  });

  it('forgets a wait with its turn, so the next turn does not inherit it', () => {
    const release = startTurn('chat-a');
    setTurnWait('chat-a', 'approval-1', true);
    release();
    startTurn('chat-a');

    expect(listChatActivity(userId)).toEqual([{ chatId: 'chat-a', state: 'answering' }]);
  });

  it('announces a start, a wait, its end and the turn end, and nothing in between', () => {
    const release = startTurn('chat-a');
    expect(frames()).toBe(1);
    setTurnWait('chat-a', 'approval-1', true);
    setTurnWait('chat-a', 'approval-1', true);
    setTurnWait('chat-a', 'approval-2', true);
    expect(frames()).toBe(2);
    setTurnWait('chat-a', 'approval-1', false);
    expect(frames()).toBe(2);
    setTurnWait('chat-a', 'approval-2', false);
    setTurnWait('chat-a', 'approval-2', false);
    expect(frames()).toBe(3);
    release();
    release();
    expect(frames()).toBe(4);
  });

  it('ignores a wait for a chat with no live turn', () => {
    setTurnWait('chat-a', 'approval-1', true);

    expect(listChatActivity(userId)).toEqual([]);
    expect(frames()).toBe(0);
  });
});
