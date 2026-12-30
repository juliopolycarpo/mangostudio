import type { LibraryLocationId, LibraryLocationStatus } from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';

/**
 * The status of a catalogued location that exists and is readable, under `/home/test`.
 * // Usage: libraryLocationStatus('claude-skills', { writable: false })
 */
export function libraryLocationStatus(
  id: LibraryLocationId,
  overrides: Partial<LibraryLocationStatus> = {}
): LibraryLocationStatus {
  const location = getLibraryLocation(id);
  if (!location) throw new Error(`Unknown test location: ${id}`);
  return {
    id,
    kind: location.kind,
    scope: location.scope,
    path: `/home/test/${id}`,
    access: location.access,
    exists: true,
    readable: true,
    writable: location.access === 'read-write',
    targetIds: [...location.readBy],
    ...overrides,
  };
}
