import { CHATS_TOPIC } from '@mangostudio/shared/realtime';
import { infiniteQueryOptions, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
import { invalidateForSignal, isReadAfterSubscribe } from '@/lib/realtime/read-after-subscribe';
import { useRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { unwrapApi } from '@/lib/utils';

export const galleryKeys = {
  all: ['gallery'] as const,
  lists: () => [...galleryKeys.all, 'list'] as const,
};

export const galleryListQueryOptions = () =>
  infiniteQueryOptions({
    queryKey: galleryKeys.lists(),
    queryFn: async ({ pageParam }: { pageParam: string | null }) => {
      const query = pageParam ? { cursor: pageParam, limit: 20 } : { limit: 20 };
      return unwrapApi(client.api.messages.images.get({ query }));
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });

export function useGalleryQuery() {
  return useInfiniteQuery(galleryListQueryOptions());
}

/**
 * Keeps the gallery current with images made or deleted, here or in another tab.
 * A turn that made images and a chat deleted with its images both publish on the
 * `chats` topic. Mounted by the shell, because most of that happens while no
 * gallery is on screen.
 *
 * Every chat change publishes there, so only a gallery on screen is read again.
 * One that is not is dropped, and its next visit reads the newest page instead
 * of every page it had scrolled through.
 */
export function useGalleryFreshness(): void {
  const queryClient = useQueryClient();
  useRealtimeInvalidation(CHATS_TOPIC, 'gallery', async (signal) => {
    queryClient.removeQueries({
      queryKey: galleryKeys.all,
      type: 'inactive',
      predicate: (query) =>
        signal.type !== 'subscribed' ||
        !isReadAfterSubscribe(query.state.dataUpdatedAt, signal.requestedAt),
    });
    // A first read under way may predate this change, and invalidating would only join it.
    if (signal.type !== 'subscribed') {
      await queryClient.cancelQueries({ queryKey: galleryKeys.all });
    }
    await invalidateForSignal(queryClient, signal, { queryKey: galleryKeys.all });
  });
}
