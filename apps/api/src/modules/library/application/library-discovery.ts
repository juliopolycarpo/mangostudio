import { readFile } from 'node:fs/promises';

import type { AppSettings } from '@mangostudio/shared/app-settings';
import { libraryLocationsFor } from '@mangostudio/shared/app-settings';
import {
  type LibraryLocationDiagnostic,
  type LibraryLocationId,
  type LibraryResource,
  type LibraryScanResult,
  resourceKey,
  type ResourceKind,
} from '@mangostudio/shared/library';
import {
  type LibraryCache,
  type ReadLibraryInstance,
  resolveLibraryScanTargets,
  scanLibraryInstances,
} from '@mangostudio/shared/library/machine';
import type { PathEnv } from '@mangostudio/shared/runtime-env';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import { hubLibraryDiscoveryCache } from '../infrastructure/library-cache';
import { createLibraryPathEnv } from '../infrastructure/location-probe';
import { type ComparableHashes, readComparableHashes } from './comparable-content';
import { resolveLibraryCoverage } from './coverage-resolver';
import { describeDivergence, type InstanceComparison } from './divergence';

export interface LibraryDiscoveryOptions {
  readonly force?: boolean;
  readonly now?: () => number;
  readonly pathEnv?: PathEnv;
  readonly cache?: LibraryCache;
  readonly settings?: AppSettings;
  readonly locationPathOverrides?: Partial<Record<LibraryLocationId, string>>;
  /**
   * Restricts the scan to these kinds. Scanning hashes every byte under every
   * enabled location, so a caller that only consumes one kind (the skill
   * adapter, on the turn hot path) must not pay for the other four.
   */
  readonly kinds?: readonly ResourceKind[];
}

export async function discoverLibraryResources(
  db: Kysely<Database>,
  userId: string,
  options: LibraryDiscoveryOptions = {}
): Promise<LibraryScanResult> {
  const settings = options.settings ?? (await getAppSettings(db, userId));
  return discoverLibraryResourcesFromSettings(settings, options);
}

/**
 * Discover library resources without a database when settings are already known
 * (CLI, tests). Scanning runs through the runtime engine; coverage and
 * divergence stay here as pure decisions over the scan result.
 */
export function discoverLibraryResourcesFromSettings(
  settings: AppSettings,
  options: Omit<LibraryDiscoveryOptions, 'settings'> = {}
): Promise<LibraryScanResult> {
  const pathEnv = options.pathEnv ?? createLibraryPathEnv();
  const cache = options.cache ?? hubLibraryDiscoveryCache;
  const force = options.force ?? false;
  const locationSettings = libraryLocationsFor(settings);
  const targets = resolveLibraryScanTargets(locationSettings, pathEnv, {
    kinds: options.kinds,
    locationPathOverrides: options.locationPathOverrides,
  });
  // Scope joins the key alongside the resolved path, which is what carries the
  // root: the same location under two workspace roots is two absolute paths and
  // therefore two entries. Scope is redundant with that today and is in the key
  // anyway, so a location that ever resolves to the same path at two scopes
  // cannot silently share one memo entry.
  const signature = `grouped:\n${targets
    .map((target) => `${target.scope}\0${target.locationId}\0${target.path}`)
    .sort()
    .join('\n')}`;

  return cache.getOrComputeScan(
    signature,
    (options.now ?? Date.now)(),
    force,
    async (): Promise<LibraryScanResult> => {
      const scanned = await scanLibraryInstances({
        locationSettings,
        pathEnv,
        force,
        cache,
        kinds: options.kinds,
        locationPathOverrides: options.locationPathOverrides,
      });
      const comparable = await readComparableHashes(scanned.instances, ({ path }) =>
        readFile(path, 'utf8')
      );
      const locationDiagnostics = [...(scanned.locationDiagnostics ?? []), ...comparable.failed];
      // A file where a directory was expected cannot hide a preferred copy.
      // Other failures leave precedence unresolved for Hub-local skill selection.
      const uncertainLocations = locationDiagnostics.filter(
        ({ reason }) => reason !== 'not-directory'
      );
      return {
        resources: groupResources(scanned.instances, uncertainLocations, comparable.hashes),
        unreadableEntries: [...scanned.unreadableEntries],
        locationDiagnostics,
      };
    }
  );
}

function groupResources(
  scanned: readonly ReadLibraryInstance[],
  diagnostics?: readonly LibraryLocationDiagnostic[],
  comparableHashes?: ComparableHashes
): LibraryResource[] {
  const failedLocations = diagnostics?.length
    ? new Set(diagnostics.map(({ locationId }) => locationId))
    : undefined;
  const byKey = new Map<string, InstanceComparison[]>();
  const refByKey = new Map<string, LibraryResource['ref']>();

  for (const entry of scanned) {
    const key = resourceKey(entry.ref.kind, entry.ref.slug);
    const instances = byKey.get(key) ?? [];
    instances.push({
      instance: entry.instance,
      whitespaceHash: entry.whitespaceHash,
      comparableHash: comparableHashes?.get(entry.instance),
    });
    byKey.set(key, instances);
    refByKey.set(key, entry.ref);
  }

  return Array.from(byKey, ([key, comparedInstances]) => {
    const ref = refByKey.get(key);
    if (!ref) throw new Error(`Missing resource ref for ${key}.`);
    comparedInstances.sort((left, right) =>
      left.instance.locationId.localeCompare(right.instance.locationId)
    );
    const instances = comparedInstances.map(({ instance }) => instance);
    return {
      ref,
      key,
      instances,
      coverage: resolveLibraryCoverage(ref, instances, failedLocations),
      ...describeDivergence(ref.kind, comparedInstances),
    };
  }).sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * Groups a runtime scan and carries failed locations into target coverage.
 *
 * @example
 * groupLibraryScanEntries(entries, locationDiagnostics);
 */
export function groupLibraryScanEntries(
  scanned: readonly ReadLibraryInstance[],
  diagnostics?: readonly LibraryLocationDiagnostic[],
  comparableHashes?: ComparableHashes
): LibraryResource[] {
  return groupResources(scanned, diagnostics, comparableHashes);
}

export function resetLibraryDiscoveryCache(): void {
  hubLibraryDiscoveryCache.clear();
}
