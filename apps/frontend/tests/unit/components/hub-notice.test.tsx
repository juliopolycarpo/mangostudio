import { afterEach, describe, expect, it, jest } from 'bun:test';

import { en } from '@mangostudio/shared/i18n';
import { CHATS_TOPIC } from '@mangostudio/shared/realtime';

import { HubNotice } from '@/components/layout/HubNotice';
import { getRealtimeClient, resetRealtimeClient } from '@/lib/realtime/realtime-client';

import { act, render, screen, waitFor } from '../../support/harness/render';

/** Stands in for the browser's socket to a hub the test can stop and start. */
class FakeHubSocket {
  static isHubUp = true;
  static latest: FakeHubSocket;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor() {
    FakeHubSocket.latest = this;
    queueMicrotask(() => {
      if (FakeHubSocket.isHubUp) this.onmessage?.({ data: '{"type":"ready"}' });
      else this.onclose?.({ code: 1006 });
    });
  }
  send(): void {}
  close(): void {}
}

const browserWebSocket = globalThis.WebSocket;

describe('HubNotice', () => {
  afterEach(() => {
    globalThis.WebSocket = browserWebSocket;
    FakeHubSocket.isHubUp = true;
    resetRealtimeClient();
  });

  it('says that the hub does not answer until it does again', async () => {
    globalThis.WebSocket = FakeHubSocket as unknown as typeof WebSocket;
    resetRealtimeClient();
    const release = getRealtimeClient().subscribe(CHATS_TOPIC, jest.fn());
    render(<HubNotice />);
    await act(() => Promise.resolve());
    expect(screen.queryByTestId('hub-notice')).not.toBeInTheDocument();

    FakeHubSocket.isHubUp = false;
    act(() => FakeHubSocket.latest.onclose?.({ code: 1006 }));

    expect(await screen.findByTestId('hub-notice', {}, { timeout: 3_000 })).toHaveTextContent(
      en.errors.connectionLost
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    FakeHubSocket.isHubUp = true;
    // The retry delay is random, up to 2 s.
    await waitFor(() => expect(screen.queryByTestId('hub-notice')).not.toBeInTheDocument(), {
      timeout: 5_000,
    });
    release();
  });
});
