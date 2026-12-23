import { infiniteQueryOptions, useInfiniteQuery } from '@tanstack/react-query';

import { client } from '@/lib/api-client';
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
