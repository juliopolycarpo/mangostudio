import type { LibraryInstance, LibraryLocationId } from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';

/** A valid copy of the `gh` resource at one location, in that location's own format. */
export function makeGhLibraryInstance(
  locationId: LibraryLocationId,
  contentHash: string,
  overrides: Partial<LibraryInstance> = {}
): LibraryInstance {
  return {
    locationId,
    path: `/home/test/${locationId}/gh`,
    modifiedAtMs: 1,
    format: getLibraryLocation(locationId)?.format ?? 'markdown-frontmatter',
    valid: true,
    contentHash,
    sizeBytes: 12,
    ...overrides,
  } as LibraryInstance;
}
