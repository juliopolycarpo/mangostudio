const IMAGE_EXTENSION = /\.(avif|gif|jpe?g|png|webp)(?=$|[?#])/i;

/**
 * Builds a generated image download filename. The hub names a stored image after its type, so the
 * extension is the one in `imageUrl`.
 *
 * Usage: buildGeneratedImageFilename('mangostudio', 'image-1', '/images/generated-1.jpg')
 */
export function buildGeneratedImageFilename(
  prefix: string,
  id: string | number,
  imageUrl: string
): string {
  const safePrefix = sanitizeFilenameSegment(prefix) || 'mangostudio';
  const safeId = sanitizeFilenameSegment(String(id)) || String(Date.now());
  const extension = IMAGE_EXTENSION.exec(imageUrl)?.[1]?.toLowerCase() ?? 'png';
  return `${safePrefix}-art-${safeId}.${extension}`;
}

function sanitizeFilenameSegment(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
