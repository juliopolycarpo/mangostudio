import { describe, expect, it } from 'bun:test';

import {
  abortChatTurns,
  ActiveTurnConflictError,
  cancelActiveTurn,
  findActiveTurnByChat,
  isActiveTurn,
  registerActiveTurn,
} from '../../../../src/modules/generation/application/active-turn-registry';

/** A turn that records the reason codes it was aborted with. */
function recordingTurn(chatId: string) {
  const aborts: string[] = [];
  return {
    aborts,
    turn: {
      userId: 'user-1',
      chatId,
      abort: (reasonCode: string) => {
        aborts.push(reasonCode);
      },
    },
  };
}

describe('registerActiveTurn', () => {
  it('refuses a second registration for a message and keeps the first one cancellable', () => {
    const messageId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const winner = recordingTurn(chatId);
    const loser = recordingTurn(chatId);
    const releaseWinner = registerActiveTurn(messageId, winner.turn);

    expect(() => registerActiveTurn(messageId, loser.turn)).toThrow(ActiveTurnConflictError);

    expect(cancelActiveTurn(messageId, 'user-1', chatId, 'user_cancelled')).toBe(true);
    expect({ winner: winner.aborts, loser: loser.aborts }).toEqual({
      winner: ['user_cancelled'],
      loser: [],
    });
    releaseWinner();
  });

  it('releases only its own registration', () => {
    const messageId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const first = recordingTurn(chatId);
    const releaseFirst = registerActiveTurn(messageId, first.turn);
    releaseFirst();
    const second = recordingTurn(chatId);
    const releaseSecond = registerActiveTurn(messageId, second.turn);

    // The first request's late cleanup must not drop the second's registration.
    releaseFirst();

    expect(isActiveTurn(messageId)).toBe(true);
    expect(findActiveTurnByChat(chatId)?.messageId).toBe(messageId);
    releaseSecond();
    expect(isActiveTurn(messageId)).toBe(false);
  });
});

describe('abortChatTurns', () => {
  it('aborts the internal turns of that chat and user, and nothing else', () => {
    const chatId = crypto.randomUUID();
    const own = recordingTurn(chatId);
    const otherChat = recordingTurn(crypto.randomUUID());
    const otherUser = recordingTurn(chatId);
    const external = recordingTurn(chatId);
    const releases = [
      registerActiveTurn(crypto.randomUUID(), own.turn),
      registerActiveTurn(crypto.randomUUID(), otherChat.turn),
      registerActiveTurn(crypto.randomUUID(), { ...otherUser.turn, userId: 'user-2' }),
      registerActiveTurn(crypto.randomUUID(), {
        ...external.turn,
        external: { sessionId: 's', targetId: 'claude', environmentId: 'local' },
      }),
    ];

    const aborted = abortChatTurns(chatId, 'user-1', 'user_cancelled');
    for (const release of releases) release();

    expect(aborted).toBe(1);
    expect({
      own: own.aborts,
      otherChat: otherChat.aborts,
      otherUser: otherUser.aborts,
      external: external.aborts,
    }).toEqual({ own: ['user_cancelled'], otherChat: [], otherUser: [], external: [] });
  });
});
