import { afterEach, describe, expect, it } from 'bun:test';

import {
  isActiveTurn,
  registerActiveTurn,
} from '../../../../src/modules/generation/application/active-turn-registry';
import {
  HubStoppingError,
  resetReplyShutdownForTest,
  runTrackedReply,
  stopRunningReplies,
  trackRunningReply,
} from '../../../../src/modules/generation/application/reply-shutdown';
import { classifyToolExecutionFailure } from '../../../../src/modules/generation/application/tool-execution-lifecycle';
import { getAbortInterruptionReason } from '../../../../src/modules/generation/application/turn-failure';

afterEach(() => {
  resetReplyShutdownForTest();
});

/** A wait far longer than the test: reaching it fails the test by its own timeout. */
const NEVER_MS = 600_000;

describe('stopRunningReplies', () => {
  it('returns at once when no reply is running', async () => {
    await stopRunningReplies({ graceMs: NEVER_MS, settleMs: NEVER_MS });
  });

  it('does not abort a reply that ends within the grace', async () => {
    const aborts: string[] = [];
    const release = trackRunningReply((reasonCode) => aborts.push(reasonCode));

    const stopped = stopRunningReplies({ graceMs: NEVER_MS, settleMs: NEVER_MS });
    release();
    await stopped;

    expect(aborts).toEqual([]);
  });

  it('aborts what is left with server_restart and waits until it has settled', async () => {
    const order: string[] = [];
    const release = trackRunningReply((reasonCode) => {
      order.push(`aborted ${reasonCode}`);
      setTimeout(() => {
        order.push('stored');
        release();
      }, 10);
    });

    await stopRunningReplies({ graceMs: 1, settleMs: NEVER_MS });
    order.push('stop goes on');

    expect(order).toEqual(['aborted server_restart', 'stored', 'stop goes on']);
  });

  it('goes on when an aborted reply never settles, and when one cannot be aborted', async () => {
    const aborts: string[] = [];
    trackRunningReply(() => {
      throw new Error('fixture abort failed');
    });
    trackRunningReply((reasonCode) => aborts.push(reasonCode));

    await stopRunningReplies({ graceMs: 1, settleMs: 1 });

    expect(aborts).toEqual(['server_restart']);
  });

  it('refuses a reply that asks to start once the stop began', async () => {
    await stopRunningReplies();

    expect(() => trackRunningReply(() => undefined)).toThrow(HubStoppingError);
    expect(() =>
      registerActiveTurn('late-message', {
        userId: 'user-1',
        chatId: 'chat-1',
        abort: () => undefined,
      })
    ).toThrow(HubStoppingError);
    expect(isActiveTurn('late-message')).toBe(false);
  });

  it('aborts an active turn and forgets it when it is released', async () => {
    const aborts: string[] = [];
    const release = registerActiveTurn('running-message', {
      userId: 'user-1',
      chatId: 'chat-1',
      abort: (reasonCode) => {
        aborts.push(reasonCode);
        release();
      },
    });

    await stopRunningReplies({ graceMs: 1, settleMs: NEVER_MS });

    expect(aborts).toEqual(['server_restart']);
  });
});

describe('runTrackedReply', () => {
  const untilAborted = (signal: AbortSignal) =>
    new Promise<string>((resolve) => {
      signal.addEventListener('abort', () => resolve(getAbortInterruptionReason(signal)));
    });

  it('aborts the reply with server_restart when the hub stops', async () => {
    const reply = runTrackedReply(undefined, untilAborted);
    await stopRunningReplies({ graceMs: 1, settleMs: NEVER_MS });
    expect(await reply).toBe('server_restart');
  });

  it("keeps the caller's own abort reason", async () => {
    const caller = new AbortController();
    const reply = runTrackedReply(caller.signal, untilAborted);
    caller.abort('client_disconnect');
    expect(await reply).toBe('client_disconnect');
  });

  it('releases a reply that throws', async () => {
    const failure = runTrackedReply(undefined, () => Promise.reject(new Error('fixture failure')));
    await expect(failure).rejects.toThrow('fixture failure');
    await stopRunningReplies({ graceMs: NEVER_MS, settleMs: NEVER_MS });
  });
});

describe('a tool call the stopping hub cut off', () => {
  it('is not reported as cancelled by the user', () => {
    const signal = AbortSignal.abort('server_restart');
    expect(classifyToolExecutionFailure(new Error('aborted'), signal)).toEqual({
      status: 'cancelled',
      reasonCode: 'turn_aborted',
    });
    expect(
      classifyToolExecutionFailure(new Error('aborted'), AbortSignal.abort('user_cancelled'))
    ).toEqual({ status: 'cancelled', reasonCode: 'user_cancelled' });
  });
});
