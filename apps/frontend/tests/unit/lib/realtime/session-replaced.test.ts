/**
 * A password change ends the session this tab's socket was opened with and gives the
 * browser another. Components stay mounted, so their topics have to move to the new
 * socket by themselves. Runs over the real client; the seam is the WebSocket global.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';

import { REALTIME_CLOSE_CODES } from '@mangostudio/shared/realtime';

import { setAuthNavigate } from '../../../../src/lib/auth-navigate';
import { resetRealtimeClient } from '../../../../src/lib/realtime/realtime-client';
import {
  resetRealtimeInvalidations,
  useRealtimeInvalidation,
} from '../../../../src/lib/realtime/use-realtime-invalidation';
import { act, renderHook } from '../../../support/harness/render';
import { advanceTimersByTimeAsync, useFakeTimers } from '../../../support/harness/timers';
import { setTestSession } from '../../../support/setup/auth-client-stub';

/** The hub's end of the socket: answers `ready`, records frames, closes on demand. */
class FakeHubSocket {
  static instances: FakeHubSocket[] = [];
  readonly sent: Array<{ type: string; topics?: string[] }> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor() {
    FakeHubSocket.instances.push(this);
  }
  send(frame: string): void {
    this.sent.push(JSON.parse(frame) as { type: string; topics?: string[] });
  }
  close(): void {}
  ready(): void {
    this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
  }
}

const socketAt = (index: number): FakeHubSocket => {
  const socket = FakeHubSocket.instances[index];
  if (!socket) {
    throw new Error(
      `expected socket ${index} | received: ${FakeHubSocket.instances.length} sockets opened`
    );
  }
  return socket;
};

describe('a tab whose session was replaced', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeHubSocket.instances = [];
    resetRealtimeClient();
    resetRealtimeInvalidations();
    globalThis.WebSocket = FakeHubSocket as unknown as typeof WebSocket;
    setTestSession({ user: { id: 'user-test' } });
    useFakeTimers();
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    resetRealtimeClient();
    resetRealtimeInvalidations();
  });

  it('subscribes every mounted topic on a new socket and keeps the user on the page', async () => {
    const navigate = jest.fn();
    setAuthNavigate(navigate, () => Promise.resolve(true));
    const onSettings = jest.fn();
    const settings = renderHook(() => useRealtimeInvalidation('settings', 'test', onSettings));
    const activity = renderHook(() => useRealtimeInvalidation('activity', 'test', jest.fn()));
    socketAt(0).ready();

    act(() => socketAt(0).onclose?.({ code: REALTIME_CLOSE_CODES.UNAUTHORIZED }));
    await advanceTimersByTimeAsync(100);
    socketAt(1).ready();
    await advanceTimersByTimeAsync(0);

    expect(navigate).not.toHaveBeenCalled();
    expect(socketAt(1).sent).toEqual([{ type: 'subscribe', topics: ['settings', 'activity'] }]);
    socketAt(1).onmessage?.({
      data: JSON.stringify({ type: 'subscribed', topics: ['settings'] }),
    });
    expect(onSettings).toHaveBeenCalledTimes(1);
    settings.unmount();
    activity.unmount();
  });
});
