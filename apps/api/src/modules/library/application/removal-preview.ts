/**
 * Read-only half of library removal: force a rescan, classify what removing
 * each copy would do, and hand back a token plus a state hash that bind a later
 * apply to exactly this observation.
 *
 * It borrows propagation's entire safety protocol and inverts one thing — the
 * verb. Propagation asks which content wins; this asks which copies go. What
 * removal needs of its own is a different default posture, because the failure
 * mode is not symmetric: an overwrite's backup restores a path that still
 * exists, while a removal's backup is the only remaining copy.
 *
 * Machines matter here for one reason above all others: the last-copy guard. A
 * copy surviving on another box is a surviving copy, and a guard that counted
 * only locations would either demand an acknowledgement for a resource that is
 * not disappearing, or — far worse — fail to demand one for a resource that is.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import {
  type LibraryInstance,
  type LibraryLocationId,
  type LibraryReachedCopy,
  type LibraryResourceRef,
  type LibraryStagedRemoval,
  type PropagationBlockedReason,
  type RemovalBlockedReason,
  type RemovalLocation,
  type RemovalPreview,
  type RemovalPreviewEntry,
  type RemovalPreviewRequest,
  resourceKey,
  type ResourceKind,
} from '@mangostudio/shared/library';
import {
  DIRECTORY_HASHED_RESOURCE_KINDS,
  type LocationDefinition,
} from '@mangostudio/shared/library/host';
import { findStagedRemovalsForLocations } from '@mangostudio/shared/library/machine';
import type { PathEnv } from '@mangostudio/shared/runtime-env';

import { compareText } from '../../../lib/compare-text';
import { hashJson } from '../../../utils/hash';
import { createLibraryPathEnv } from '../infrastructure/location-probe';
import { comparableHashAt, groupByVersion } from './divergence';
import {
  enabledHomeLocationIds,
  parseRequestedEnvironments,
  parseRequestedLocations,
  parseRequestedResources,
  requireActiveProfileId,
  stateSlicesFor,
} from './preview-request';
import { hashLibraryState, placementKey } from './preview-state';
import {
  assertResourcesObserved,
  type EnvironmentSnapshot,
  readEnvironmentSnapshot,
} from './propagation-preview';
import { copiesReachedBy, isLinkCopy, unreadablePaths } from './shared-copies';

export interface RemovalPreviewDeps {
  /** Always a forced rescan: previewing a deletion against stale state is worse than not previewing. */
  snapshot(
    userId: string,
    environmentId: string,
    kinds: readonly ResourceKind[]
  ): Promise<EnvironmentSnapshot>;
  /** The same set the scanner honours, so a copy is never removed unseen. */
  enabledLocationIds(userId: string): Promise<ReadonlySet<LibraryLocationId>>;
  pathEnv(environmentId: string): PathEnv;
  /**
   * Interrupted-apply leftovers on one machine.
   *
   * Only Local can be walked from here — the hub shares its filesystem. A remote
   * machine reports none rather than a wrong answer: an empty list understates
   * the leftovers, while listing the hub's own would name paths that do not
   * exist there at all.
   */
  staleStagedRemovals(
    environmentId: string,
    locations: readonly LocationDefinition[],
    env: PathEnv
  ): Promise<readonly LibraryStagedRemoval[]>;
}

const defaultRemovalPreviewDeps: RemovalPreviewDeps = {
  snapshot: readEnvironmentSnapshot,
  enabledLocationIds: enabledHomeLocationIds,
  pathEnv: () => createLibraryPathEnv(),
  staleStagedRemovals: async (environmentId, locations, env) =>
    environmentId === LOCAL_ENVIRONMENT_ID
      ? await findStagedRemovalsForLocations(locations, env)
      : [],
};

export async function previewLibraryRemoval(
  userId: string,
  request: RemovalPreviewRequest,
  overrides: Partial<RemovalPreviewDeps> = {}
): Promise<RemovalPreview> {
  const deps = { ...defaultRemovalPreviewDeps, ...overrides };
  const profileId = requireActiveProfileId(userId, request.profileId);
  const refs = parseRequestedResources(request.resourceKeys);
  const locations = parseRequestedLocations(request.locationIds);
  const environmentIds = parseRequestedEnvironments(request.environmentIds);

  // The scanner skips disabled locations, so their copies never appear in
  // `discovered`. Reading one as `absent` is the reading under which a removal
  // looks safe when it is not, so each such location is reported as blocked
  // (`location-disabled`) while the rest of the request still previews. An
  // apply re-previews and refuses the blocked row.
  const enabled = await deps.enabledLocationIds(userId);

  const kinds = [...new Set([...refs.values()].map((ref) => ref.kind))];
  const snapshots = await Promise.all(
    environmentIds.map((environmentId) => deps.snapshot(userId, environmentId, kinds))
  );

  // Present *somewhere* in scope. Requiring it on every machine would make
  // "remove this from the box that still has it" a 404.
  assertResourcesObserved(refs, snapshots);
  const requested = [...refs.keys()];

  const leftovers = (
    await Promise.all(
      snapshots.map(async (snapshot) =>
        (
          await deps.staleStagedRemovals(
            snapshot.environmentId,
            // The search runs without a time limit, so it must stay out of a
            // folder that did not answer the scan.
            locations.filter(({ id }) => {
              const status = snapshot.statuses.get(id);
              return !status?.exists || status.readable;
            }),
            deps.pathEnv(snapshot.environmentId)
          )
        ).map((leftover) => ({ ...leftover, environmentId: snapshot.environmentId }))
      )
    )
  ).flat();

  const entries = requested.map((key) =>
    buildRemovalEntry(key, refs, snapshots, locations, enabled)
  );
  const stateHash = hashLibraryState(stateSlicesFor(snapshots, locations));

  return {
    previewToken: hashJson({
      // Removal and propagation are different operations over the same inputs,
      // so their tokens must not be interchangeable even if everything else
      // about the two requests happens to match.
      operation: 'library-removal',
      profileId,
      resourceKeys: [...requested].sort(compareText),
      locationIds: locations.map((location) => location.id).sort(compareText),
      environmentIds: [...environmentIds].sort(compareText),
      stateHash,
      entries,
    }),
    stateHash,
    entries,
    staleStagedRemovals: [...leftovers],
  };
}

interface ClassifiedRemoval {
  readonly environmentId: string;
  readonly location: LocationDefinition;
  readonly instance: LibraryInstance | undefined;
  readonly blockedReason: RemovalBlockedReason | undefined;
  readonly removesWith: readonly LibraryReachedCopy[];
  readonly reasonPaths: readonly string[];
}

/** One copy on one machine — the unit everything in a removal is keyed by. */
interface PlacedInstance {
  readonly environmentId: string;
  readonly instance: LibraryInstance;
  readonly directoryHashDomain: number;
  readonly comparableHash: string | undefined;
}

/** The version of each readable copy, by placement: its text, not its file. */
function placedVersions(placed: readonly PlacedInstance[]): Map<string, string> {
  const copies = placed.flatMap(({ environmentId, instance, comparableHash }) =>
    instance.valid
      ? [
          {
            placement: placementKey(environmentId, instance.locationId),
            contentHash: instance.contentHash,
            comparableHash,
          },
        ]
      : []
  );
  return new Map(
    groupByVersion(copies).flatMap(({ version, members }) =>
      members.map(({ placement }) => [placement, version] as const)
    )
  );
}

function buildRemovalEntry(
  key: string,
  refs: ReadonlyMap<string, LibraryResourceRef>,
  snapshots: readonly EnvironmentSnapshot[],
  locations: readonly LocationDefinition[],
  enabledLocationIds: ReadonlySet<LibraryLocationId>
): RemovalPreviewEntry {
  const ref = refs.get(key) as LibraryResourceRef;
  const placed: PlacedInstance[] = snapshots.flatMap((snapshot) => {
    const resource = snapshot.resources.find((candidate) => candidate.key === key);
    return (resource?.instances ?? []).map((instance) => ({
      environmentId: snapshot.environmentId,
      instance,
      directoryHashDomain: snapshot.directoryHashDomain,
      comparableHash: resource && comparableHashAt(resource, instance),
    }));
  });
  const versions = placedVersions(placed);

  // A location stores exactly one kind, so removing a skill never offers the
  // subagent directories as places to remove it from.
  const candidates = locations.filter((location) => location.kind === ref.kind);
  const classified = snapshots.flatMap((snapshot) => {
    const isRemovable = (copy: LibraryReachedCopy): boolean => {
      const other = refs.get(copy.resourceKey);
      const location = locations.find(({ id }) => id === copy.locationId);
      return (
        other !== undefined &&
        location !== undefined &&
        findInstance(snapshot, other, location.id) !== undefined &&
        removalBlockedReason(snapshot, location, other, enabledLocationIds) === undefined
      );
    };
    return candidates.map((location): ClassifiedRemoval => {
      const instance = findInstance(snapshot, ref, location.id);
      const removesWith =
        instance === undefined
          ? []
          : copiesReachedBy('removes', snapshot, location.id, ref.slug, instance);
      const blocking = removesWith.filter((copy) => !isRemovable(copy));
      const sharedReason = blocking.some((copy) => !refs.has(copy.resourceKey))
        ? 'shared-resource'
        : 'shared-copy';
      const blockedReason =
        removalBlockedReason(snapshot, location, ref, enabledLocationIds) ??
        (blocking.length > 0 ? sharedReason : undefined);
      return {
        environmentId: snapshot.environmentId,
        location,
        instance,
        blockedReason,
        removesWith,
        reasonPaths:
          blockedReason === 'location-unreadable' ? unreadablePaths(snapshot, ref.kind) : [],
      };
    });
  });

  const removing = new Set(
    classified
      .filter((row) => row.instance !== undefined && row.blockedReason === undefined)
      .map((row) => placementKey(row.environmentId, row.location.id))
  );
  const surviving = placed.filter(
    (candidate) =>
      !removing.has(placementKey(candidate.environmentId, candidate.instance.locationId))
  );
  const divergence = placed.length > 1 ? describeDivergence(placed, versions, ref.kind) : 'single';

  return {
    resourceKey: key,
    ref,
    divergence,
    locations: classified.map((row) =>
      describeRemovalLocation(row, removing, versions, divergence)
    ),
    instancePlacements: placed
      .map((candidate) => ({
        environmentId: candidate.environmentId,
        locationId: candidate.instance.locationId,
      }))
      .sort(
        (left, right) =>
          compareText(left.environmentId, right.environmentId) ||
          compareText(left.locationId, right.locationId)
      ),
    // An entry offering nothing to remove cannot take a last copy with it, and
    // reporting `true` there would ask for an acknowledgement of nothing.
    wouldRemoveLastCopy: removing.size > 0 && surviving.length === 0,
  };
}

function findInstance(
  snapshot: EnvironmentSnapshot,
  ref: LibraryResourceRef,
  locationId: LibraryLocationId
): LibraryInstance | undefined {
  return snapshot.resources
    .find((resource) => resource.key === resourceKey(ref.kind, ref.slug))
    ?.instances.find((instance) => instance.locationId === locationId);
}

/**
 * The machine-level reasons the two catalogs share.
 *
 * A snapshot can only ever carry one of these three — every other propagation
 * reason describes a *write target*, which a removal does not have. Narrowing
 * explicitly rather than casting keeps that true if either union grows.
 */
function environmentBlockedReason(
  reason: PropagationBlockedReason | undefined
): RemovalBlockedReason | undefined {
  return reason === 'environment-offline' ||
    reason === 'environment-unsupported' ||
    reason === 'environment-readonly'
    ? reason
    : undefined;
}

/**
 * The verdict over every machine in scope, derived here rather than taken from
 * any one machine's `LibraryResource` — that field describes divergence *within*
 * a machine, and reporting it would call a resource uniform while two boxes hold
 * different bytes.
 */
function describeDivergence(
  placed: readonly PlacedInstance[],
  versions: ReadonlyMap<string, string>,
  kind: ResourceKind
): RemovalPreviewEntry['divergence'] {
  if (DIRECTORY_HASHED_RESOURCE_KINDS.has(kind)) {
    const domains = new Set(
      placed.flatMap((candidate) =>
        candidate.instance.valid ? [candidate.directoryHashDomain] : []
      )
    );
    if (domains.size > 1) return 'incomparable';
  }
  const distinct = new Set(versions.values()).size;
  if (distinct === 0) return 'not-comparable';
  return distinct > 1 ? 'divergent' : 'uniform';
}

function describeRemovalLocation(
  row: ClassifiedRemoval,
  removing: ReadonlySet<string>,
  versions: ReadonlyMap<string, string>,
  divergence: RemovalPreviewEntry['divergence']
): RemovalLocation {
  const { location, instance, blockedReason } = row;
  const placement = placementKey(row.environmentId, location.id);
  const version = versions.get(placement);
  const base = {
    environmentId: row.environmentId,
    locationId: location.id,
    targetIds: [...location.readBy],
    path: instance?.path ?? null,
    ...(instance?.contentHash !== undefined && { contentHash: instance.contentHash }),
    ...(version !== undefined && version !== instance?.contentHash && { comparableHash: version }),
    ...(instance !== undefined && { modifiedAtMs: instance.modifiedAtMs }),
    ...(row.removesWith.length > 0 && { removesWith: [...row.removesWith] }),
  };

  if (blockedReason) {
    return {
      ...base,
      operation: 'blocked',
      blockedReason,
      ...(row.reasonPaths.length > 0 && { reasonPaths: [...row.reasonPaths] }),
      eliminatesContentGroup: false,
    };
  }
  if (!instance) {
    return { ...base, operation: 'absent', eliminatesContentGroup: false };
  }

  return {
    ...base,
    operation: 'remove',
    // Mixed directory-hash domains produce different hashes for the same bytes,
    // so a hash-keyed group would call each copy a unique version. Withhold the
    // claim until the hashes are comparable again.
    eliminatesContentGroup:
      divergence === 'incomparable' ? false : eliminatesContentGroup(version, removing, versions),
  };
}

/**
 * True when no copy of this instance's version would survive the removals on
 * offer. Divergent copies are not interchangeable, and removing the minority
 * group can be removing the newest work — the row says which of the two the
 * user is doing rather than refusing to let them do it.
 */
function eliminatesContentGroup(
  version: string | undefined,
  removing: ReadonlySet<string>,
  versions: ReadonlyMap<string, string>
): boolean {
  if (version === undefined) return false;
  return ![...versions].some(([placement, other]) => other === version && !removing.has(placement));
}

/**
 * Ordered from the most fundamental property to the most incidental, so the
 * reported code is the one the user would have to fix first. The machine comes
 * before the location: a location cannot be unwritable on a box nobody could
 * reach. An instance the scanner could not read blocks because it cannot be
 * backed up faithfully, so removing it would be a deletion with no undo (G2);
 * a link is the exception, because only the link goes.
 *
 * A disabled location blocks whether or not a copy is listed: the scanner never
 * reads it, so "no copy" there is not an observation. It ranks after the
 * properties enabling the location cannot fix (unsupported, read-only).
 */
function removalBlockedReason(
  snapshot: EnvironmentSnapshot,
  location: LocationDefinition,
  ref: LibraryResourceRef,
  enabledLocationIds: ReadonlySet<LibraryLocationId>
): RemovalBlockedReason | undefined {
  const environmentReason = environmentBlockedReason(snapshot.blockedReason);
  if (environmentReason) return environmentReason;
  if (snapshot.failedLocationIds?.has(location.id)) return 'location-scan-failed';
  const locationEnabled = enabledLocationIds.has(location.id);
  const instance = findInstance(snapshot, ref, location.id);
  if (!instance && locationEnabled) return undefined;
  const status = snapshot.statuses.get(location.id);
  // Missing status is unsupported before any path access.
  // eslint-disable-next-line @typescript-eslint/prefer-optional-chain
  if (!status || status.path === null) return 'unsupported-location';
  if (location.access !== 'read-write') return 'read-only-location';
  if (!locationEnabled) return 'location-disabled';
  if (!instance) return undefined;
  if (!status.writable) return 'location-unwritable';
  if (!snapshot.sharing) return 'runtime-outdated';
  if (unreadablePaths(snapshot, location.kind).length > 0) return 'location-unreadable';
  if (instance.valid) return undefined;
  return isLinkCopy(snapshot, location.id, ref.slug) ? undefined : 'invalid-instance';
}
