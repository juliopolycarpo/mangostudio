import { useState } from 'react';

import { Skeleton } from '@/components/ui/Skeleton';
import { hubFileUrl } from '@/lib/api-base-url';
import { cn } from '@/lib/utils';

const RESERVED_ASPECT_RATIO = '1 / 1';

interface ReservedAspectImageProps {
  readonly src: string;
  readonly alt: string;
  readonly objectFit?: 'contain' | 'cover';
  readonly className?: string;
  readonly onLoadError?: () => void;
}

/**
 * Renders an image inside a container whose aspect ratio is reserved from the
 * moment it mounts. Image load only fades pixels in; it never changes row
 * height, which keeps virtualized chat rows stable.
 *
 * This avoids the asynchronous resize that previously made the chat
 * virtualizer recalculate row positions while scroll-to-bottom was active.
 */
export function ReservedAspectImage({
  src,
  alt,
  objectFit = 'cover',
  className,
  onLoadError,
}: ReservedAspectImageProps) {
  const [isLoaded, setIsLoaded] = useState(false);
  const fitClassName = objectFit === 'contain' ? 'object-contain' : 'object-cover';

  return (
    <div
      className={cn('relative overflow-hidden', className)}
      style={{ aspectRatio: RESERVED_ASPECT_RATIO }}
    >
      <img
        src={hubFileUrl(src)}
        alt={alt}
        className={cn(
          'absolute inset-0 size-full transition-opacity duration-(--duration-slow)',
          fitClassName,
          isLoaded ? 'opacity-100' : 'opacity-0'
        )}
        decoding="async"
        onLoad={() => setIsLoaded(true)}
        onError={onLoadError}
      />
      {!isLoaded && <Skeleton className="absolute inset-0 rounded-none" />}
    </div>
  );
}
