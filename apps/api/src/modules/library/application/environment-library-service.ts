/**
 * Library scan and contained reads for a chosen environment.
 *
 * The looking happens on the runtime; what stays here is everything that is a
 * hub decision — which locations the user enabled, how long an answer may be
 * reused, coverage over targets, and who is allowed to ask. Cache entries are
 * keyed by environment *and* by the connection that produced them: a runtime
 * that reconnected is a machine that may have changed underneath, so its
 * entries are dropped rather than carried across the gap.
 */

import { libraryLocationsFor } from '@mangostudio/shared/app-settings';
import type {
  LibraryLocationId,
  LibraryLocationStatus,
  LibraryResource,
  LibraryResourceContent,
  LibraryScanResult,
  ResourceKind,
} from '@mangostudio/shared/library';
import { libraryContentPath, MAX_LIBRARY_CONTENT_BYTES } from '@mangostudio/shared/library/machine';
import type {
  RuntimeLibraryScanEntry,
  RuntimeLibraryScanResult,
} from '@mangostudio/shared/runtime-contract';
import { setBounded } from '@mangostudio/shared/utils/bounded-map';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import type { RuntimeClient } from '../../../services/runtime-client/runtime-client';
import { getRuntimeClient } from '../../../services/runtime-client/runtime-connection-manager';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import {
  type EnvironmentProbingService,
  environmentProbingService,
} from '../../environments/application/probing-service';
import { assertLibrarySupported } from '../domain/library-feature-error';
import { hubLibraryEnvFor } from '../infrastructure/location-probe';
import { readComparableHashes } from './comparable-content';
import { groupLibraryScanEntries } from './library-discovery';
import type { SettingsSourcePayload } from './settings-inspection';

/**
 * Remote scans hash every enabled location; the hub's own deadline sits above
 * the runtime work so a dead link and an over-running scan stay distinguishable.
 */
const LIBRARY_REQUEST_TIMEOUT_MS = 60_000;

export interface LibraryScope {
  readonly userId: string;
  readonly environmentId: string;
}

interface EnvironmentLibraryDiscoverOptions {
  readonly force?: boolean;
  readonly workspaceRoot?: string;
  readonly kinds?: readonly ResourceKind[];
  /** Also asks which copies share a file. Only a preview needs it, and it is slower. */
  readonly sharing?: boolean;
  /**
   * Scan through this connection rather than resolving a new one. Preview
   * already holds the client whose `directoryHashDomain` it will record; a
   * second resolve can land on a reconnected peer that hashed under a
   * different domain.
   */
  readonly client?: RuntimeClient;
}

/** `sharing` stays in the hub: the previews present what follows from it. */
export type EnvironmentLibraryScan = LibraryScanResult & Pick<RuntimeLibraryScanResult, 'sharing'>;

export interface EnvironmentLibraryService {
  discover(
    db: Kysely<Database>,
    scope: LibraryScope,
    options?: EnvironmentLibraryDiscoverOptions
  ): Promise<EnvironmentLibraryScan>;
  /** Home-scoped: no registered location depends on a workspace. */
  listLocations(scope: LibraryScope): Promise<LibraryLocationStatus[]>;
  readContent(
    scope: LibraryScope,
    resource: LibraryResource,
    locationId: LibraryLocationId,
    workspaceRoot?: string
  ): Promise<LibraryResourceContent | null>;
  readSettingsSources(scope: LibraryScope): Promise<SettingsSourcePayload>;
  resetCache(environmentId?: string): void;
}

interface CacheEntry {
  readonly scannedAtMs: number;
  readonly client: RuntimeClient;
  readonly scan: EnvironmentLibraryScan;
  readonly environmentId: string;
}

export interface EnvironmentLibraryServiceOptions {
  readonly resolveClient?: (scope: LibraryScope) => Promise<RuntimeClient>;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly requestTimeoutMs?: number;
  readonly listLocationStatuses?: EnvironmentProbingService['listLocationStatuses'];
  readonly resetLocationCache?: EnvironmentProbingService['resetLocationCache'];
}

/**
 * Nothing expires an entry on its own, and every part of the signature is
 * caller-supplied — user, environment, workspace root, kinds, settings — so an
 * unbounded map would hold one whole `LibraryResource[]` matrix per combination
 * for the life of the process. Insertion order is the eviction order; losing the
 * oldest entry costs one rescan.
 */
const MAX_CACHE_ENTRIES = 64;

const DEFAULT_CACHE_TTL_MS = 2_000;
const SCOPE_SEP = '\u001f';

export function createEnvironmentLibraryService(
  options: EnvironmentLibraryServiceOptions = {}
): EnvironmentLibraryService {
  const resolveClient =
    options.resolveClient ?? ((scope) => getRuntimeClient(scope.userId, scope.environmentId));
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? LIBRARY_REQUEST_TIMEOUT_MS;
  const listLocationStatuses =
    options.listLocationStatuses ?? environmentProbingService.listLocationStatuses;
  const resetLocationCache =
    options.resetLocationCache ??
    ((environmentId?: string) => environmentProbingService.resetLocationCache(environmentId));
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<EnvironmentLibraryScan>>();

  const scopeKey = (scope: LibraryScope) => `${scope.userId}${SCOPE_SEP}${scope.environmentId}`;
  const pathEnvParams = (scope: LibraryScope, workspaceRoot?: string) => {
    const env = hubLibraryEnvFor(scope.environmentId);
    return {
      ...(env && { env }),
      ...(workspaceRoot !== undefined && { workspaceRoot }),
    };
  };

  const resetCache = (environmentId?: string): void => {
    resetLocationCache(environmentId);
    if (!environmentId) {
      cache.clear();
      inflight.clear();
      return;
    }
    for (const [key, entry] of [...cache.entries()]) {
      if (entry.environmentId === environmentId) cache.delete(key);
    }
    // Signature layout is `userId SEP environmentId SEP …`, so index 1 is the
    // environment.
    for (const key of [...inflight.keys()]) {
      if (key.split(SCOPE_SEP)[1] === environmentId) inflight.delete(key);
    }
  };

  const discover = async (
    db: Kysely<Database>,
    scope: LibraryScope,
    discoverOptions: EnvironmentLibraryDiscoverOptions = {}
  ): Promise<EnvironmentLibraryScan> => {
    const force = discoverOptions.force === true;
    // Every cached answer about this machine goes, not only this signature: the
    // matrix rescans all kinds and then reads one, and location health shares the
    // same reset. Before the first await, so a caller that asks for both at once,
    // like the propagation preview, cannot have its location read start against
    // the state the rescan replaces.
    if (force) resetCache(scope.environmentId);

    const client = discoverOptions.client ?? (await resolveClient(scope));
    assertLibrarySupported(client, scope.environmentId);

    const settings = await getAppSettings(db, scope.userId);
    const locationSettings = libraryLocationsFor(settings);
    const kindsKey = discoverOptions.kinds ? [...discoverOptions.kinds].sort().join(',') : '';
    const signature = [
      scopeKey(scope),
      discoverOptions.workspaceRoot ?? '',
      kindsKey,
      JSON.stringify(locationSettings),
      // The page must not wait for the slower scan a preview started.
      discoverOptions.sharing ? 'sharing' : '',
    ].join(SCOPE_SEP);

    if (!force) {
      const cached = cache.get(signature);
      if (cached?.client === client && now() - cached.scannedAtMs < cacheTtlMs) {
        return cached.scan;
      }
    }

    const pending = inflight.get(signature);
    if (pending && !force) return pending;

    const scanAndCache = async (): Promise<EnvironmentLibraryScan> => {
      const result = await client.library.scan(
        {
          locationSettings,
          force,
          ...(discoverOptions.kinds && { kinds: discoverOptions.kinds }),
          ...(discoverOptions.sharing && { sharing: true }),
          pathEnv: pathEnvParams(scope, discoverOptions.workspaceRoot),
        },
        { timeoutMs: requestTimeoutMs }
      );
      const entries = result.entries as RuntimeLibraryScanEntry[];
      const comparable = await readComparableHashes(entries, async ({ path, locationId }) => {
        const read = await client.library.read(
          {
            path,
            locationId,
            pathEnv: pathEnvParams(scope, discoverOptions.workspaceRoot),
            maxBytes: MAX_LIBRARY_CONTENT_BYTES,
            truncateOversize: true,
          },
          { timeoutMs: requestTimeoutMs }
        );
        return read.denied ? undefined : read.content;
      });
      const locationDiagnostics = comparable.failed.length
        ? [...(result.locationDiagnostics ?? []), ...comparable.failed]
        : result.locationDiagnostics;
      const scan: EnvironmentLibraryScan = {
        resources: groupLibraryScanEntries(entries, locationDiagnostics, comparable.hashes),
        // Additive protocol field. A runtime a release behind still connects —
        // the handshake only pins major/minor — and answers without this key,
        // so spreading it unguarded would turn "no unreadable entries" into a
        // TypeError that takes the whole scan down.
        unreadableEntries: [...(result.unreadableEntries ?? [])],
        ...(locationDiagnostics !== undefined && {
          locationDiagnostics: [...locationDiagnostics],
        }),
        ...(result.sharing !== undefined && { sharing: result.sharing }),
      };
      // A forced scan replaces the in-flight entry and a reset deletes it, so a
      // scan that was overtaken by either no longer finds itself here.
      if (inflight.get(signature) === scanning) {
        setBounded(
          cache,
          signature,
          { scannedAtMs: now(), client, scan, environmentId: scope.environmentId },
          MAX_CACHE_ENTRIES
        );
      }
      return scan;
    };
    const scanning = scanAndCache().finally(() => {
      if (inflight.get(signature) === scanning) inflight.delete(signature);
    });

    inflight.set(signature, scanning);
    return scanning;
  };

  return {
    discover,

    // Location health is resolved entirely on the target machine, so no hub
    // settings read stands between the request and the runtime. The
    // probing service's cache is shared with the agent-CLI probe, which reads
    // these same paths.
    //
    // The manifest guard lives with the RPC rather than here: resolving the
    // connection twice would check one and call the other, so a reconnect
    // between them passes a manifest that did not answer the request.
    async listLocations(scope) {
      return [...(await listLocationStatuses(scope))];
    },

    // The instance already carries the absolute path the scan found, so this
    // reads no hub settings: the caller's `discover` is what applied them.
    async readContent(scope, resource, locationId, workspaceRoot) {
      const instance = resource.instances.find((candidate) => candidate.locationId === locationId);
      if (!instance) return null;

      const client = await resolveClient(scope);
      assertLibrarySupported(client, scope.environmentId);

      // The location is named, not resolved: the runtime turns it into a root
      // against its own layout, so the hub never guesses where another
      // machine's agent homes are.
      const contentPath = libraryContentPath(
        resource.ref.kind,
        instance.path,
        client.manifest.pathStyle
      );
      const result = await client.library.read(
        {
          path: contentPath,
          locationId,
          pathEnv: pathEnvParams(scope, workspaceRoot),
          maxBytes: MAX_LIBRARY_CONTENT_BYTES,
          truncateOversize: true,
        },
        { timeoutMs: requestTimeoutMs }
      );
      if (result.denied) return null;
      return {
        key: resource.key,
        locationId,
        content: result.content,
        truncated: result.truncated,
        sizeBytes: result.sizeBytes,
      };
    },

    // Settings are read fresh every time. The comparison is one small read per
    // location and it is what a user opens *after* editing a settings file, so
    // a cache here would answer with the state they just changed.
    async readSettingsSources(scope) {
      const client = await resolveClient(scope);
      assertLibrarySupported(client, scope.environmentId);
      return client.library.settingsSources(
        { pathEnv: pathEnvParams(scope) },
        { timeoutMs: requestTimeoutMs }
      );
    },

    resetCache,
  };
}

export const environmentLibraryService = createEnvironmentLibraryService();

/**
 * Drops scan and location-health caches for each distinct environment a write
 * just touched. Location listing shares the probing TTL, so a create or delete
 * would otherwise keep reporting the pre-write exists/entryCount until it
 * expires.
 */
export function resetLibraryCachesForEnvironments(
  rows: Iterable<{ readonly environmentId: string }>,
  // An overrides object rather than a positional default, matching the apply
  // and removal modules that hold this function as a dependency: a bare second
  // parameter is one `.forEach` away from being handed an index that
  // type-checks as the reset it is standing in for.
  overrides: { readonly resetCache?: EnvironmentLibraryService['resetCache'] } = {}
): void {
  const resetCache =
    overrides.resetCache ??
    ((environmentId?: string) => environmentLibraryService.resetCache(environmentId));
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.environmentId)) continue;
    seen.add(row.environmentId);
    resetCache(row.environmentId);
  }
}
