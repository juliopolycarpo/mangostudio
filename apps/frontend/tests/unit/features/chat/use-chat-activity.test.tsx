/**
 * The sidebar's source for which chats answer or wait: read once, then again on
 * each frame of the `chat-activity` topic and on nothing else.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

import { CHAT_ACTIVITY_TOPIC } from '@mangostudio/shared/realtime';

import { act, renderHook, waitFor } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { FakeRealtimeClient } from '../../../support/mocks/fake-realtime-client';
import { setTestSession } from '../../../support/setup/auth-client-stub';

let realtime = new FakeRealtimeClient();

void mock.module('@/lib/realtime/realtime-client', () => ({
  bindRealtimeClientToUser: () => undefined,
  getRealtimeClient: () => realtime,
}));

const { useChatActivity } = await import('../../../../src/features/chat/queries');

const scenario = installFetchScenario();

function hubLists(items: { chatId: string; state: 'answering' | 'waiting' }[]) {
  scenario.respondWithJson('GET', '/api/chats/activity', { body: { items } });
}

beforeEach(() => {
  realtime = new FakeRealtimeClient();
  setTestSession({ user: { id: 'user-1' } });
});

describe('useChatActivity', () => {
  it('answers by chat id and follows the frames of its own topic', async () => {
    hubLists([{ chatId: 'chat-a', state: 'answering' }]);
    const { result } = renderHook(() => useChatActivity());
    await waitFor(() => expect(result.current?.get('chat-a')).toBe('answering'));

    hubLists([{ chatId: 'chat-a', state: 'waiting' }]);
    await act(() => realtime.invalidate({ type: 'invalidate', topic: CHAT_ACTIVITY_TOPIC }));
    await waitFor(() => expect(result.current?.get('chat-a')).toBe('waiting'));

    hubLists([]);
    await act(() => realtime.invalidate({ type: 'invalidate', topic: CHAT_ACTIVITY_TOPIC }));
    await waitFor(() => expect(result.current?.size).toBe(0));
  });

  it('reads again when the socket comes back, as after a hub restart', async () => {
    hubLists([{ chatId: 'chat-a', state: 'answering' }]);
    const { result } = renderHook(() => useChatActivity());
    await waitFor(() => expect(result.current?.get('chat-a')).toBe('answering'));

    hubLists([]);
    await act(() => realtime.acknowledge(CHAT_ACTIVITY_TOPIC, Date.now() + 1_000));
    await waitFor(() => expect(result.current?.size).toBe(0));
  });

  it('does not keep a first read that a turn ending overtook', async () => {
    const stale = Promise.withResolvers<Response>();
    const answerFromRegistry = scenario.fetchMock.getMockImplementation();
    let held = false;
    scenario.fetchMock.mockImplementation((input, init) => {
      if (!held) {
        held = true;
        return stale.promise;
      }
      return answerFromRegistry?.(input, init) ?? stale.promise;
    });
    hubLists([]);
    const { result } = renderHook(() => useChatActivity());
    await waitFor(() => expect(held).toBe(true));

    let invalidated: Promise<void> = Promise.resolve();
    act(() => {
      invalidated = realtime.invalidate({ type: 'invalidate', topic: CHAT_ACTIVITY_TOPIC });
    });
    // The first read answers only now, with what was true before the turn ended.
    stale.resolve(Response.json({ items: [{ chatId: 'chat-a', state: 'answering' }] }));
    await act(() => invalidated);
    await waitFor(() => expect(result.current?.size).toBe(0));
  });
});
