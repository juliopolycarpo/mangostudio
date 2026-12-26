import type { GalleryItem } from '@mangostudio/shared/types';
import { LayoutGrid } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import { Spinner } from '@/components/ui/Spinner';
import { useLoadMoreOnVisible } from '@/features/sidebar/hooks/use-load-more-on-visible';
import { useI18n } from '@/hooks/use-i18n';
import { ICON_LG } from '@/lib/icon-sizes';

import { GalleryLightbox } from './components/GalleryLightbox';
import { GalleryTile } from './components/GalleryTile';
import { useGalleryQuery } from './queries';

/**
 * Two columns from the phone up, the density of Studio's recent strip, which
 * draws the same `GalleryTile`: one 358px tile per row made a dozen images a
 * dozen screens. The skeleton and the loaded grid share it so nothing jumps
 * when the first page lands.
 */
const GALLERY_GRID = 'grid grid-cols-2 gap-3 pb-12 sm:gap-6 lg:grid-cols-3 xl:grid-cols-4';

export function GalleryPage() {
  const [selectedImage, setSelectedImage] = useState<GalleryItem | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();

  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    refetch,
    status,
  } = useGalleryQuery();

  const items = data?.pages.flatMap((page) => page.items) || [];

  useLoadMoreOnVisible({
    rootRef: scrollRef,
    sentinelRef: loadMoreRef,
    // A failed page waits for the retry below; asking again by itself would
    // repeat for as long as the end stays in view.
    // A refresh under way is waited for: asking for a page would cancel it, and
    // the image it was started for would stay missing.
    enabled: hasNextPage && !isFetching && !isFetchNextPageError,
    loadedKey: data?.pages.length,
    onVisible: () => void fetchNextPage(),
  });

  const loadError = error ? (
    <Callout
      tone="danger"
      className="col-span-full"
      title={t.gallery.loadError}
      action={
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={isFetching}
          onClick={() => void (isFetchNextPageError ? fetchNextPage() : refetch())}
        >
          {t.common.retry}
        </Button>
      }
    />
  ) : null;

  return (
    <div ref={scrollRef} className="flex h-full flex-col gap-6 overflow-y-auto p-4 sm:gap-8 sm:p-6">
      <h1 className="shrink-0 text-title font-semibold text-fg">{t.gallery.title}</h1>

      {status === 'pending' ? (
        <div className={GALLERY_GRID}>
          {Array.from({ length: 8 }, (_, index) => (
            // static placeholder list
            <Skeleton key={index} className="aspect-square rounded-md" />
          ))}
        </div>
      ) : items.length === 0 ? (
        (loadError ?? (
          <EmptyState
            icon={<LayoutGrid size={ICON_LG} />}
            title={t.gallery.empty}
            className="flex-1 py-20"
          />
        ))
      ) : (
        <div className={GALLERY_GRID}>
          {items.map((item) => (
            <GalleryTile key={item.id} item={item} onView={setSelectedImage} />
          ))}

          {loadError}

          <div ref={loadMoreRef} className="col-span-full flex h-10 items-center justify-center">
            {isFetchingNextPage && <Spinner size="md" label={t.common.loading} />}
          </div>
        </div>
      )}

      <GalleryLightbox item={selectedImage} onClose={() => setSelectedImage(null)} />
    </div>
  );
}
