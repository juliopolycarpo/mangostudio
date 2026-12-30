/**
 * Presents what a machine's runtime says about copies that share a file: a link
 * to another copy, or two locations that are one folder. The runtime decides it,
 * over every location it knows; see `shared_copies.rs`.
 */

import {
  type LibraryInstance,
  type LibraryLocationId,
  type LibraryLocationStatus,
  type LibraryReachedCopy,
  resourceKey,
  type ResourceKind,
} from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';
import type {
  RuntimeLibrarySharedCopy,
  RuntimeLibrarySharing,
} from '@mangostudio/shared/runtime-contract';

/** The part of a machine's snapshot that answers here. */
interface SharingSnapshot {
  readonly statuses: ReadonlyMap<LibraryLocationId, LibraryLocationStatus>;
  readonly sharing?: RuntimeLibrarySharing;
}

/**
 * The other copies that removing or writing one copy reaches. Without an
 * instance, the copy is one that a write would create.
 *
 * @example
 * // ~/.codex/AGENTS.md -> ../.claude/CLAUDE.md
 * copiesReachedBy('removes', snapshot, 'claude-instructions', 'global', instance);
 * // [{ locationId: 'codex-instructions', resourceKey: 'instruction:global', path: ... }]
 */
export function copiesReachedBy(
  effect: 'removes' | 'changes',
  snapshot: SharingSnapshot,
  locationId: LibraryLocationId,
  slug: string,
  instance: LibraryInstance | undefined
): LibraryReachedCopy[] {
  const reached = instance
    ? findSharedCopy(snapshot, locationId, slug)?.[effect]
    : snapshot.sharing?.folders
        .find((folder) => folder.includes(locationId))
        ?.filter((id) => id !== locationId)
        .map((id) => ({ locationId: id, slug }));
  return (reached ?? []).flatMap((copy) => {
    const kind = getLibraryLocation(copy.locationId)?.kind;
    if (!kind) return [];
    return [
      {
        resourceKey: resourceKey(kind, copy.slug),
        locationId: copy.locationId,
        path: pathOf(snapshot, copy.locationId),
      },
    ];
  });
}

/**
 * Paths that could not be read where copies of `kind` live. A link to any of
 * those copies may be in there.
 */
export function unreadablePaths(snapshot: SharingSnapshot, kind: ResourceKind): string[] {
  return (snapshot.sharing?.unreadable ?? [])
    .filter((id) => getLibraryLocation(id)?.kind === kind)
    .map((id) => pathOf(snapshot, id));
}

function pathOf(snapshot: SharingSnapshot, locationId: LibraryLocationId): string {
  return snapshot.statuses.get(locationId)?.path ?? locationId;
}

/** Whether the copy is itself a link, so removing it loses no content. */
export function isLinkCopy(
  snapshot: SharingSnapshot,
  locationId: LibraryLocationId,
  slug: string
): boolean {
  return findSharedCopy(snapshot, locationId, slug)?.link === true;
}

function findSharedCopy(
  snapshot: SharingSnapshot,
  locationId: LibraryLocationId,
  slug: string
): RuntimeLibrarySharedCopy | undefined {
  return snapshot.sharing?.copies.find((row) => row.locationId === locationId && row.slug === slug);
}
