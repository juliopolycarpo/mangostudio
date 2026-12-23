/**
 * Library discovery on the machine that holds the agent homes.
 *
 * One call scans every enabled location and hashes every instance. Generic
 * remote filesystem ops would turn that into thousands of round-trips; this
 * method exists so a remote scan is one RPC.
 */

import type { LibraryLocationSettings } from '../../app-settings';
import type { PathEnv } from '../../runtime-env';
import { LIBRARY_LOCATION_DEFINITIONS } from '../host';
import {
  enabledLibraryLocations,
  LIBRARY_SCOPES,
  type LibraryLocationId,
  type ResourceKind,
} from '../index';
import type { LibraryCache } from './cache';
import { readLocationInstances, type ReadLocationInstancesResult } from './instance-reader';

export interface LibraryScanOptions {
  readonly locationSettings: LibraryLocationSettings;
  readonly pathEnv: PathEnv;
  readonly force?: boolean;
  readonly cache: LibraryCache;
  readonly locationPathOverrides?: Partial<Record<LibraryLocationId, string>>;
  /**
   * Restricts the scan to these kinds. Scanning hashes every byte under every
   * enabled location, so a caller that only consumes one kind (the skill
   * adapter, on the turn hot path) must not pay for the other four.
   */
  readonly kinds?: readonly ResourceKind[];
}

export interface LibraryScanTarget {
  readonly locationId: LibraryLocationId;
  readonly scope: (typeof LIBRARY_LOCATION_DEFINITIONS)[number]['scope'];
  readonly path: string;
}

/** Resolves which absolute paths a settings snapshot would scan. */
export function resolveLibraryScanTargets(
  locationSettings: LibraryLocationSettings,
  pathEnv: PathEnv,
  options: {
    readonly kinds?: readonly ResourceKind[];
    readonly locationPathOverrides?: Partial<Record<LibraryLocationId, string>>;
  } = {}
): LibraryScanTarget[] {
  const enabledByScope = new Map(
    LIBRARY_SCOPES.map((scope) => [scope, enabledLibraryLocations(locationSettings, scope)])
  );
  const kinds = options.kinds ? new Set(options.kinds) : null;
  return LIBRARY_LOCATION_DEFINITIONS.flatMap((location) => {
    if (!enabledByScope.get(location.scope)?.has(location.id)) return [];
    if (kinds && !kinds.has(location.kind)) return [];
    const path = options.locationPathOverrides?.[location.id] ?? location.resolvePath(pathEnv);
    return path ? [{ locationId: location.id, scope: location.scope, path }] : [];
  });
}

/**
 * Reads every enabled location and returns the flat instance list. Grouping,
 * coverage, and divergence are hub decisions over this result — they do not
 * need the filesystem.
 *
 * Only the per-instance hashes are memoized here. The hub memoizes the grouped
 * `LibraryResource[]` itself, with `LibraryCache.getOrComputeScan`.
 */
export async function scanLibraryInstances(
  options: LibraryScanOptions
): Promise<ReadLocationInstancesResult> {
  const targets = resolveLibraryScanTargets(options.locationSettings, options.pathEnv, {
    kinds: options.kinds,
    locationPathOverrides: options.locationPathOverrides,
  });
  const force = options.force ?? false;
  const locationById = new Map(
    LIBRARY_LOCATION_DEFINITIONS.map((location) => [location.id, location])
  );

  const scanned = await Promise.all(
    targets.map((target): Promise<ReadLocationInstancesResult> => {
      const location = locationById.get(target.locationId);
      if (!location) return Promise.resolve({ instances: [], unreadableEntries: [] });
      return readLocationInstances(location, target.path, { cache: options.cache, force });
    })
  );
  return {
    instances: scanned.flatMap((result) => result.instances),
    unreadableEntries: scanned.flatMap((result) => result.unreadableEntries),
    locationDiagnostics: scanned.flatMap((result) => result.locationDiagnostics ?? []),
  };
}
