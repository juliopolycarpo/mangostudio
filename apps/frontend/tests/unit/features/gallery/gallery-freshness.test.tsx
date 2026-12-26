/**
 * The gallery hears of new and deleted images through the `chats` topic: a
 * gallery on screen is read again, and one that is not is read anew on its next
 * visit.
 */

import { beforeEach, describe, expect, it, mock } from 'bun:test';

import { CHATS_TOPIC } from '@mangostudio/shared/realtime';
import { useQueryClient } from '@tanstack/react-query';

import { act, renderHook, waitFor } from '../../../support/harness/render';
import { installFetchScenario } from '../../../support/mocks/create-fetch-scenario';
import { FakeRealtimeClient } from '../../../support/mocks/fake-realtime-client';
import { setTestSession } from '../../../support/setup/auth-client-stub';

let realtime = new FakeRealtimeClient();

void mock.module('@/lib/realtime/realtime-client', () => ({
  bindRealtimeClientToUser: () => undefined,
  getRealtimeClient: () => realtime,
}));

const { galleryKeys, useGalleryFreshness, useGalleryQuery } =
  await import('../../../../src/features/gallery/queries');

const scenario = installFetchScenario();

function hubHolds(...ids: string[]) {
  scenario.respondWithJson('GET', '/api/messages/images?limit=20', {
    body: { items: ids.map((id) => ({ id })), nextCursor: null },
  });
}

/** The shell, which is always mounted, and a gallery page that comes and goes. */
function renderShell() {
  return renderHook(() => {
    useGalleryFreshness();
    return useQueryClient();
  });
}

const turnEnded = () => realtime.invalidate({ type: 'invalidate', topic: CHATS_TOPIC });

beforeEach(() => {
  realtime = new FakeRealtimeClient();
  setTestSession({ user: { id: 'user-1' } });
});

describe('useGalleryFreshness', () => {
  it('reads a gallery on screen again when a chat changes', async () => {
    hubHolds('image-a');
    const { result } = renderHook(() => {
      useGalleryFreshness();
      return useGalleryQuery().data?.pages.flatMap((page) => page.items.map((item) => item.id));
    });
    await waitFor(() => expect(result.current).toEqual(['image-a']));

    hubHolds('image-b', 'image-a');
    await act(turnEnded);
    await waitFor(() => expect(result.current).toEqual(['image-b', 'image-a']));

    // The chat that made them was deleted.
    hubHolds();
    await act(turnEnded);
    await waitFor(() => expect(result.current).toEqual([]));
  });

  it('drops a gallery that is not on screen, without reading it', async () => {
    const shell = renderShell();
    const queryClient = shell.result.current;
    queryClient.setQueryData(galleryKeys.lists(), {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [null],
    });

    await act(turnEnded);

    const kept = queryClient.getQueryData(galleryKeys.lists());
    expect(kept, `expected no cached gallery | received: ${JSON.stringify(kept)}`).toBeUndefined();
    expect(scenario.fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a gallery read after the subscription began, and drops an older one', async () => {
    const shell = renderShell();
    const queryClient = shell.result.current;
    const empty = { pages: [{ items: [], nextCursor: null }], pageParams: [null] };
    queryClient.setQueryData(galleryKeys.lists(), empty, { updatedAt: 2_000 });

    await act(() => realtime.acknowledge(CHATS_TOPIC, 1_000));
    expect(queryClient.getQueryData(galleryKeys.lists())).toBeDefined();

    await act(() => realtime.acknowledge(CHATS_TOPIC, 3_000));
    expect(queryClient.getQueryData(galleryKeys.lists())).toBeUndefined();
  });
});
