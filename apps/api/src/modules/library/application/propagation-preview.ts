/**
 * Read-only half of library propagation: force a rescan on every machine in
 * scope, classify what writing each candidate winner into each destination would
 * do, and hand back a token plus a state hash that bind a later apply to exactly
 * this observation.
 *
 * Modeled on `mcp-portability-service.ts` on purpose. A second, differently
 * shaped safety protocol for the same "preview, decide, apply" problem would be
 * a maintenance hazard, so the token, the state hash, and the explicit per-entry
 * decisions all keep that module's mechanics.
 *
 * A destination is a machine *and* a location. Divergence across machines reads
 * exactly like divergence across locations — no canonical copy, the user picks
 * the winner — which is the peer model applied one dimension out. A machine that
 * cannot be reached still appears, with every destination on it blocked and a
 * reason: a picker that silently omits a machine looks like one that does not
 * have it.
 */

import {
  type AdapterStrategy,
  DEFAULT_DIRECTORY_HASH_DOMAIN_VERSION,
  type LibraryInstance,
  type LibraryLocationId,
  type LibraryLocationStatus,
  type LibraryResource,
  type LibraryResourceRef,
  type PropagationBlockedReason,
  type PropagationDestination,
  type PropagationOutcome,
  type PropagationPreview,
  type PropagationPreviewEntry,
  type PropagationPreviewRequest,
  type PropagationSourceGroup,
  type ResourceFormat,
  type ResourceKind,
} from '@mangostudio/shared/library';
import {
  DIRECTORY_HASHED_RESOURCE_KINDS,
  getLibraryLocation,
  type LocationDefinition,
} from '@mangostudio/shared/library/host';
import type { RuntimeLibrarySharing } from '@mangostudio/shared/runtime-contract';

import { getDb } from '../../../db/database';
import { compareText } from '../../../lib/compare-text';
import { getRuntimeClient } from '../../../services/runtime-client';
import { hashJson } from '../../../utils/hash';
import { LibraryRequestError } from '../domain/library-request-error';
import { isAgentStrategyAvailable } from './adapters/agent-strategy';
import {
  type AdapterCatalog,
  defaultAdapterRegistry,
  rankAdapterStrategies,
} from './adapters/registry';
import {
  type AcknowledgedKeysOptions,
  acknowledgedResourceKeys,
  findUnverifiedLibraryCopy,
} from './conflict-resolution';
import { comparableHashAt, groupByVersion } from './divergence';
import {
  type EnvironmentLibraryScan,
  environmentLibraryService,
} from './environment-library-service';
import {
  enabledHomeLocationIds,
  parseRequestedEnvironments,
  parseRequestedLocations,
  parseRequestedResources,
  requireActiveProfileId,
  stateSlicesFor,
} from './preview-request';
import { hashLibraryState } from './preview-state';
import { copiesReachedBy } from './shared-copies';

/**
 * Everything one machine contributes: what it holds, and what its locations look
 * like right now. A machine that could not be scanned carries a blocked reason
 * instead — it has no instances to offer and no destination that can be
 * classified, but it is still part of the answer.
 */
export interface EnvironmentSnapshot {
  readonly environmentId: string;
  /** Set when nothing on this machine can be written; every destination inherits it. */
  readonly blockedReason?: PropagationBlockedReason;
  /** Empty when the machine could not be scanned at all. */
  readonly resources: readonly LibraryResource[];
  /** Locations this scan could not list. Their missing rows do not prove absence. */
  readonly failedLocationIds?: ReadonlySet<LibraryLocationId>;
  readonly statuses: ReadonlyMap<LibraryLocationId, LibraryLocationStatus>;
  /**
   * Directory-hash domain this machine's runtime computes. Absent-on-the-wire
   * peers resolve to 2 — the domain that shipped before the advertisement.
   * File-backed resources ignore it — only the directory domain moved.
   */
  readonly directoryHashDomain: number;
  /** What the runtime says about copies that share a file. Absent from an older runtime. */
  readonly sharing?: RuntimeLibrarySharing;
}

export interface PropagationPreviewDeps {
  /** Always a forced rescan: a preview of stale state is worse than no preview. */
  snapshot(
    userId: string,
    environmentId: string,
    kinds: readonly ResourceKind[]
  ): Promise<EnvironmentSnapshot>;
  adapters: AdapterCatalog;
  /** Model-backed adapters disappear from the catalog when no connector is ready. */
  agentAvailable(userId: string): Promise<boolean>;
  /** Resources whose current divergence the user has already accepted. */
  acknowledgedKeys(
    userId: string,
    resources: readonly LibraryResource[],
    options?: AcknowledgedKeysOptions
  ): Promise<ReadonlySet<string>>;
  /** The same set the scanner honours, so a destination is never written blind. */
  enabledLocationIds(userId: string): Promise<ReadonlySet<LibraryLocationId>>;
}

/**
 * Reads one machine, turning every way it can fail to answer into a stable code.
 *
 * Failure is per machine and never fatal to the request: a two-machine
 * propagation whose second machine is asleep is still a perfectly good one-
 * machine propagation, and refusing the whole preview would make an unrelated
 * outage look like the feature is broken.
 */
export async function readEnvironmentSnapshot(
  userId: string,
  environmentId: string,
  kinds: readonly ResourceKind[]
): Promise<EnvironmentSnapshot> {
  const empty = new Map<LibraryLocationId, LibraryLocationStatus>();
  let client: Awaited<ReturnType<typeof getRuntimeClient>>;
  try {
    client = await getRuntimeClient(userId, environmentId);
  } catch {
    return {
      environmentId,
      blockedReason: 'environment-offline',
      resources: [],
      statuses: empty,
      directoryHashDomain: DEFAULT_DIRECTORY_HASH_DOMAIN_VERSION,
    };
  }
  if (!client.manifest.features.library) {
    return {
      environmentId,
      blockedReason: 'environment-unsupported',
      resources: [],
      statuses: empty,
      directoryHashDomain: client.directoryHashDomain,
    };
  }

  const scope = { userId, environmentId };
  const db = getDb();
  let scan: EnvironmentLibraryScan;
  let locations: LibraryLocationStatus[];
  try {
    [scan, locations] = await Promise.all([
      // Same connection that supplied `directoryHashDomain` below. Discovering
      // through a second resolve can hash on a reconnected peer while this
      // snapshot still records the previous domain.
      environmentLibraryService.discover(db, scope, { force: true, kinds, client, sharing: true }),
      environmentLibraryService.listLocations(scope),
    ]);
  } catch {
    return {
      environmentId,
      blockedReason: 'environment-offline',
      resources: [],
      statuses: empty,
      directoryHashDomain: client.directoryHashDomain,
    };
  }

  return {
    environmentId,
    // A readonly machine is still a perfectly good *source*: it is scanned, its
    // copies compete to be the winner, and only writing to it is refused. 019
    // would refuse `library.apply` there anyway; saying so while reviewing turns
    // a mid-apply refusal into a policy the user can see before deciding.
    ...(client.manifest.features.fsWrite === false && {
      blockedReason: 'environment-readonly' as const,
    }),
    resources: scan.resources,
    ...(scan.locationDiagnostics?.length && {
      failedLocationIds: new Set(scan.locationDiagnostics.map(({ locationId }) => locationId)),
    }),
    statuses: new Map(locations.map((status) => [status.id, status])),
    directoryHashDomain: client.directoryHashDomain,
    ...(scan.sharing !== undefined && { sharing: scan.sharing }),
  };
}

const defaultPropagationPreviewDeps: PropagationPreviewDeps = {
  snapshot: readEnvironmentSnapshot,
  adapters: defaultAdapterRegistry,
  agentAvailable: isAgentStrategyAvailable,
  acknowledgedKeys: (userId, resources, options) =>
    acknowledgedResourceKeys(userId, resources, {}, options),
  enabledLocationIds: enabledHomeLocationIds,
};

export async function previewLibraryPropagation(
  userId: string,
  request: PropagationPreviewRequest,
  overrides: Partial<PropagationPreviewDeps> = {}
): Promise<PropagationPreview> {
  const deps = { ...defaultPropagationPreviewDeps, ...overrides };
  const profileId = requireActiveProfileId(userId, request.profileId);
  const refs = parseRequestedResources(request.resourceKeys);
  const locations = parseRequestedLocations(request.targetLocationIds);
  const environmentIds = parseRequestedEnvironments(request.environmentIds);

  // A location the scanner skips has no instances in the snapshots, so every
  // destination there would classify as `create` and an apply would overwrite
  // whatever is really on disk. Such a destination is reported as blocked
  // (`location-disabled`) instead: the rest of the request still previews, and
  // the apply refuses it because it re-previews and sees the same block.
  const enabled = await deps.enabledLocationIds(userId);

  const kinds = [...new Set([...refs.values()].map((ref) => ref.kind))];
  const snapshots = await Promise.all(
    environmentIds.map((environmentId) => deps.snapshot(userId, environmentId, kinds))
  );

  // A resource has to exist *somewhere* in scope. Requiring it on every machine
  // would make "copy this skill to the box that does not have it yet" — the
  // whole point of the feature — a 404.
  assertResourcesObserved(refs, snapshots);
  const requested = [...refs.keys()];

  const [acknowledged, agentAvailable] = await Promise.all([
    // Every machine's copies, merged by key: an acknowledgement covers the
    // versions across all of them. A machine that is offline contributes none,
    // so nothing is honoured or pruned on an answer that is missing it.
    deps.acknowledgedKeys(
      userId,
      snapshots.flatMap((snapshot) => [...snapshot.resources]),
      { complete: snapshots.every(wasScanned) }
    ),
    deps.agentAvailable(userId),
  ]);

  const entries = requested.map((key) =>
    buildPreviewEntry(
      key,
      refs.get(key) as LibraryResourceRef,
      snapshots,
      locations,
      enabled,
      deps.adapters,
      acknowledged.has(key),
      agentAvailable
    )
  );
  const stateHash = hashLibraryState(stateSlicesFor(snapshots, locations));

  return {
    previewToken: hashJson({
      profileId,
      resourceKeys: [...requested].sort(compareText),
      targetLocationIds: locations.map((location) => location.id).sort(compareText),
      environmentIds: [...environmentIds].sort(compareText),
      stateHash,
      entries,
    }),
    stateHash,
    entries,
  };
}

/**
 * An offline machine or a failed location can hide copies from this scan.
 * An unsupported machine has no library and counts as scanned.
 */
function wasScanned(snapshot: EnvironmentSnapshot): boolean {
  return snapshot.blockedReason !== 'environment-offline' && !snapshot.failedLocationIds?.size;
}

function hasFailedLocationForKind(snapshot: EnvironmentSnapshot, kind: ResourceKind): boolean {
  return (
    snapshot.failedLocationIds !== undefined &&
    [...snapshot.failedLocationIds].some((id) => getLibraryLocation(id)?.kind === kind)
  );
}

/**
 * Requires an observed copy before previewing a mutation. A failed scan of
 * that kind leaves existence unverified, so a client can retry the preview.
 *
 * @example
 * assertResourcesObserved(requestedRefs, environmentSnapshots);
 */
export function assertResourcesObserved(
  refs: ReadonlyMap<string, LibraryResourceRef>,
  snapshots: readonly EnvironmentSnapshot[]
): void {
  const found = new Set(
    snapshots.flatMap((snapshot) => snapshot.resources.map((resource) => resource.key))
  );
  for (const [key, { kind }] of refs) {
    if (found.has(key)) continue;
    if (snapshots.some((snapshot) => hasFailedLocationForKind(snapshot, kind))) {
      throw new LibraryRequestError(
        409,
        `Cannot confirm whether library resource "${key}" exists while a source location could not be scanned. Preview again once it is readable.`
      );
    }
    throw new LibraryRequestError(404, `Library resource "${key}" was not found.`);
  }
}

function buildPreviewEntry(
  resourceKey: string,
  ref: LibraryResourceRef,
  snapshots: readonly EnvironmentSnapshot[],
  locations: readonly LocationDefinition[],
  enabledLocationIds: ReadonlySet<LibraryLocationId>,
  adapters: AdapterCatalog,
  acknowledgedDivergence: boolean,
  agentAvailable: boolean
): PropagationPreviewEntry {
  const perEnvironment = snapshots.map((snapshot) => ({
    snapshot,
    resource: snapshot.resources.find((candidate) => candidate.key === resourceKey),
  }));
  const sourceGroups = buildSourceGroups(
    perEnvironment.flatMap(({ snapshot, resource }) =>
      (resource?.instances ?? []).map((instance) => ({
        environmentId: snapshot.environmentId,
        instance,
        comparableHash: resource && comparableHashAt(resource, instance),
      }))
    )
  );
  const usesDirectoryHash = DIRECTORY_HASHED_RESOURCE_KINDS.has(ref.kind);
  const sourceDomains = directoryHashDomainsFor(perEnvironment, usesDirectoryHash);
  const mixedDirectoryHashDomains = usesDirectoryHash && sourceDomains.size > 1;
  const sourceScanIncomplete = perEnvironment.some(
    ({ snapshot, resource }) =>
      snapshot.blockedReason === 'environment-offline' ||
      hasFailedLocationForKind(snapshot, ref.kind) ||
      (resource !== undefined && findUnverifiedLibraryCopy(resource))
  );

  return {
    resourceKey,
    ref,
    divergence: describeDivergence(sourceGroups, mixedDirectoryHashDomains),
    sourceGroups,
    // Divergence is a user decision with no system-side tiebreaker (D5): more
    // than one readable version means an apply has to name the winner. Across
    // machines this is the common case rather than the exception — that is what
    // propagating between machines is for. Mixed directory-hash domains are not
    // a version choice: the hashes are not comparable, so there is no winner to
    // pick.
    requiresWinnerSelection: sourceGroups.length > 1 && !mixedDirectoryHashDomains,
    acknowledgedDivergence,
    ...(sourceScanIncomplete && { sourceScanIncomplete: true }),
    destinations: perEnvironment.flatMap(({ snapshot, resource }) => {
      const instanceByLocation = new Map(
        (resource?.instances ?? []).map((instance) => [instance.locationId, instance] as const)
      );
      return (
        locations
          // A location stores exactly one kind, so propagating a skill never even
          // offers the subagent directories as destinations.
          .filter((location) => location.kind === ref.kind)
          .map((location) => {
            const current = instanceByLocation.get(location.id);
            return buildDestination(
              ref,
              snapshot,
              sourceGroups,
              location,
              enabledLocationIds.has(location.id),
              snapshot.statuses.get(location.id),
              current,
              resource && current && comparableHashAt(resource, current),
              adapters,
              agentAvailable,
              sourceDomains,
              usesDirectoryHash
            );
          })
      );
    }),
  };
}

/**
 * The verdict over every machine in scope.
 *
 * Derived here rather than taken from any one machine's `LibraryResource`: that
 * field describes divergence *within* a machine, and reporting it for a
 * cross-machine entry would call a resource uniform while two boxes hold
 * different bytes.
 */
function describeDivergence(
  sourceGroups: readonly PropagationSourceGroup[],
  mixedDirectoryHashDomains: boolean
): PropagationPreviewEntry['divergence'] {
  if (mixedDirectoryHashDomains) return 'incomparable';
  if (sourceGroups.length > 1) return 'divergent';
  if (sourceGroups.length === 0) return 'single';
  return sourceGroups[0].instanceCount > 1 ? 'uniform' : 'single';
}

function directoryHashDomainsFor(
  perEnvironment: readonly {
    readonly snapshot: EnvironmentSnapshot;
    readonly resource: LibraryResource | undefined;
  }[],
  usesDirectoryHash: boolean
): Set<number> {
  const domains = new Set<number>();
  if (!usesDirectoryHash) return domains;
  for (const { snapshot, resource } of perEnvironment) {
    if (resource?.instances.some((instance) => instance.valid)) {
      domains.add(snapshot.directoryHashDomain);
    }
  }
  return domains;
}

interface PlacedInstance {
  readonly environmentId: string;
  readonly instance: LibraryInstance;
}

/**
 * Distinct readable versions across every machine, most-replicated first.
 * Instances the scanner could not read end to end are excluded: an unreadable
 * copy has no content to propagate, and it must never present itself as a
 * candidate winner.
 */
function buildSourceGroups(
  placed: readonly (PlacedInstance & { readonly comparableHash?: string })[]
): PropagationSourceGroup[] {
  // Deterministic winner-source: sorting by machine then location means two
  // previews of the same disks name the same copy to read the bytes from.
  const ordered = placed
    .flatMap(({ environmentId, instance, comparableHash }) =>
      instance.valid
        ? [{ environmentId, instance, comparableHash, contentHash: instance.contentHash }]
        : []
    )
    .sort(
      (left, right) =>
        compareText(left.environmentId, right.environmentId) ||
        compareText(left.instance.locationId, right.instance.locationId)
    );

  return groupByVersion(ordered)
    .map(({ version, contentHash, members }) => {
      const [source] = members;
      return {
        contentHash,
        ...(version !== contentHash && { comparableHash: version }),
        placements: members
          .map((member) => ({
            environmentId: member.environmentId,
            locationId: member.instance.locationId,
          }))
          .sort(
            (left, right) =>
              compareText(left.environmentId, right.environmentId) ||
              compareText(left.locationId, right.locationId)
          ),
        instanceCount: members.length,
        // Only the formats of the file that is read, which is what gets converted.
        formats: [
          ...new Set(
            members
              .filter((member) => member.contentHash === contentHash)
              .map((member) => member.instance.format)
          ),
        ].sort(compareText),
        newestModifiedAtMs: Math.max(...members.map((member) => member.instance.modifiedAtMs)),
        sizeBytes: source.instance.sizeBytes,
        contentLocationId: source.instance.locationId,
        contentPath: source.instance.path,
        contentEnvironmentId: source.environmentId,
      };
    })
    .sort(
      (left, right) =>
        right.instanceCount - left.instanceCount || compareText(left.contentHash, right.contentHash)
    );
}

function buildDestination(
  ref: LibraryResourceRef,
  snapshot: EnvironmentSnapshot,
  sourceGroups: readonly PropagationSourceGroup[],
  location: LocationDefinition,
  locationEnabled: boolean,
  status: LibraryLocationStatus | undefined,
  current: LibraryInstance | undefined,
  currentComparableHash: string | undefined,
  adapters: AdapterCatalog,
  agentAvailable: boolean,
  sourceDomains: ReadonlySet<number>,
  usesDirectoryHash: boolean
): PropagationDestination {
  const currentContentHash = current?.valid ? current.contentHash : undefined;
  const currentVersion = current && (currentComparableHash ?? currentContentHash);
  const base = {
    environmentId: snapshot.environmentId,
    locationId: location.id,
    targetIds: [...location.readBy],
    toFormat: location.format,
    path: status?.path ?? null,
    ...(currentContentHash !== undefined && { currentContentHash }),
  };

  // The machine's own state comes first: a location cannot be unsupported or
  // unwritable on a box nobody could reach, and reporting the location's
  // problem there would send the user to fix the wrong thing.
  const blockedReason =
    snapshot.blockedReason ??
    destinationBlockedReason(
      ref,
      location,
      locationEnabled,
      status,
      current,
      sourceGroups,
      snapshot,
      sourceDomains,
      usesDirectoryHash
    );
  if (blockedReason) return { ...base, blockedReason, outcomes: [] };

  const alsoChanges = copiesReachedBy('changes', snapshot, location.id, ref.slug, current);
  return {
    ...base,
    ...(alsoChanges.length > 0 && { alsoChanges }),
    outcomes: sourceGroups.map((group) =>
      classifyOutcome(
        ref.kind,
        group,
        location,
        currentContentHash,
        currentVersion,
        adapters,
        agentAvailable
      )
    ),
  };
}

/**
 * Reasons that hold no matter which winner the user picks. Ordered from the
 * most fundamental property of the destination to the most incidental, so the
 * reported code is the one the user would have to fix first.
 */
function destinationBlockedReason(
  ref: LibraryResourceRef,
  location: LocationDefinition,
  locationEnabled: boolean,
  status: LibraryLocationStatus | undefined,
  current: LibraryInstance | undefined,
  sourceGroups: readonly PropagationSourceGroup[],
  snapshot: EnvironmentSnapshot,
  sourceDomains: ReadonlySet<number>,
  usesDirectoryHash: boolean
): PropagationBlockedReason | undefined {
  // Missing status is unsupported before any path access.
  // eslint-disable-next-line @typescript-eslint/prefer-optional-chain
  if (!status || status.path === null) return 'unsupported-location';
  if (location.access !== 'read-write') return 'read-only-location';
  // A single-file location is one named resource — `~/.claude/CLAUDE.md` is
  // `instruction:global` and nothing else — so any other slug has no home here.
  if (location.layout === 'single-file' && location.resourceSlug !== ref.slug) {
    return 'slug-mismatch';
  }
  // Ordered after the properties the user cannot change: switching the location
  // on would not help while it is unsupported, read-only, or the wrong slug. A
  // disabled location is skipped by the scanner, so `current` and the scan
  // diagnostics below say nothing about it and must not be consulted.
  if (!locationEnabled) return 'location-disabled';
  if (snapshot.failedLocationIds?.has(location.id)) return 'location-scan-failed';
  if (!status.writable) return 'location-unwritable';
  if (current && !current.valid) return 'invalid-destination';
  if (current && !snapshot.sharing) return 'runtime-outdated';
  if (sourceGroups.length === 0) return 'no-source-content';
  if (
    usesDirectoryHash &&
    sourceDomains.size > 0 &&
    (sourceDomains.size > 1 || !sourceDomains.has(snapshot.directoryHashDomain))
  ) {
    return 'hash-domain-mismatch';
  }
  return undefined;
}

function classifyOutcome(
  kind: ResourceKind,
  group: PropagationSourceGroup,
  destination: LocationDefinition,
  currentContentHash: string | undefined,
  currentVersion: string | undefined,
  adapters: AdapterCatalog,
  agentAvailable: boolean
): PropagationOutcome {
  const toFormat = destination.format;
  // Destination already holds the group's text — skip format work.
  if (currentVersion === (group.comparableHash ?? group.contentHash)) {
    return {
      winnerContentHash: group.contentHash,
      operation: 'noop',
    };
  }
  const sameFormat = group.formats.find((format) => format === toFormat);
  if (
    sameFormat &&
    adapters
      .strategiesFor({
        kind,
        from: sameFormat,
        to: toFormat,
        sourceLocationId: group.contentLocationId,
        targetLocationId: destination.id,
        agentAvailable,
      })
      .includes('verbatim')
  ) {
    return {
      winnerContentHash: group.contentHash,
      operation: currentContentHash === undefined ? 'create' : 'overwrite',
    };
  }

  const { fromFormat, available, recommended } = selectAdaptation(
    kind,
    group,
    destination,
    adapters,
    agentAvailable
  );
  const adaptation = {
    fromFormat,
    toFormat,
    availableStrategies: available,
    ...(recommended !== undefined && { recommendedStrategy: recommended }),
  };
  if (available.length === 0) {
    return {
      winnerContentHash: group.contentHash,
      operation: 'blocked',
      blockedReason: 'no-adapter-strategy',
      adaptation,
    };
  }
  return {
    winnerContentHash: group.contentHash,
    operation: currentContentHash === undefined ? 'adapt-create' : 'adapt-overwrite',
    adaptation,
  };
}

/**
 * Picks which of a group's formats to convert from. Groups almost always hold a
 * single format; when identical bytes are stored under two, the one an adapter
 * can actually convert wins over the first alphabetically.
 */
function selectAdaptation(
  kind: ResourceKind,
  group: PropagationSourceGroup,
  destination: LocationDefinition,
  adapters: AdapterCatalog,
  agentAvailable: boolean
): { fromFormat: ResourceFormat; available: AdapterStrategy[]; recommended?: AdapterStrategy } {
  for (const fromFormat of group.formats) {
    const { available, recommended } = rankAdapterStrategies(
      adapters.strategiesFor({
        kind,
        from: fromFormat,
        to: destination.format,
        sourceLocationId: group.contentLocationId,
        targetLocationId: destination.id,
        agentAvailable,
      })
    );
    if (available.length > 0) {
      return { fromFormat, available, ...(recommended !== undefined && { recommended }) };
    }
  }
  return { fromFormat: group.formats[0] ?? destination.format, available: [] };
}
