/**
 * Pure presentation logic for the library surface.
 *
 * Deliberately free of React so the rules that carry the most meaning — which
 * state a cell earns, what counts as divergent, what is merely shadowed — can
 * be asserted directly instead of through a rendered tree.
 *
 * The vocabulary here never says "missing". A resource Cursor does not have is
 * `absent`, and absent is frequently the correct state; calling it missing would
 * push people into propagating things they never wanted everywhere.
 */

import type {
  LibraryContentGroup,
  LibraryCoverage,
  LibraryInstance,
  LibraryLocationId,
  LibraryLocationStatus,
  LibraryResource,
  LibraryTargetId,
  ResourceKind,
  ValidLibraryInstance,
} from '@mangostudio/shared/library';
import { parseResourceKey } from '@mangostudio/shared/library/values';

import { formatMessage } from '@/lib/i18n-format';

/**
 * What one matrix cell says about one target.
 *
 * `shadowed` and `divergent` stay separate on purpose: two identical copies in
 * two of a target's locations are fine, two different copies are the thing to
 * look at, and merging them into one warning would hide the difference.
 */
export type CoverageCellState =
  | 'present'
  | 'absent'
  | 'shadowed'
  | 'divergent'
  | 'kept-different'
  | 'only-here'
  | 'incomparable'
  | 'scan-incomplete';

export interface CoverageCell {
  readonly targetId: LibraryTargetId;
  readonly state: CoverageCellState;
  readonly effectiveLocationId?: LibraryLocationId;
  readonly unscannedLocationIds?: readonly LibraryLocationId[];
  readonly shadowedLocationIds: readonly LibraryLocationId[];
  /** Hash held at the effective location, absent when that copy is unreadable. */
  readonly contentHash?: string;
  readonly path?: string;
  readonly modifiedAtMs?: number;
}

/**
 * A resource key worded for a person: `skill:git-hygiene` is an internal id, and
 * the kind in front of the name is what keeps `release` the skill apart from
 * `release` the command. `kinds` is the label dictionary the caller wants — the
 * capitalised `kinds` for a list, `kindsInline` for the middle of a sentence.
 * A key that is not one (an id from a newer hub) is shown as it came.
 *
 * // Usage: resourceKeyLabel('skill:gh', t.library.kinds) // "Skill gh"
 */
export function resourceKeyLabel(key: string, kinds: Readonly<Record<ResourceKind, string>>) {
  const ref = parseResourceKey(key);
  return ref ? `${kinds[ref.kind]} ${ref.slug}` : key;
}

/**
 * Fills a `{kind} {resource}` title template from a resource key, for the
 * wizards' headings. A key that is not one has no kind to name, so the template
 * keeps only the key rather than printing a gap where the kind would go.
 *
 * // Usage: resourceTitle(t.library.wizard.titleOne, t.library.kindsInline, 'skill:gh')
 */
export function resourceTitle(
  template: string,
  kinds: Readonly<Record<ResourceKind, string>>,
  key: string
): string {
  const ref = parseResourceKey(key);
  const parts = ref ? { kind: kinds[ref.kind], resource: ref.slug } : { kind: '', resource: key };
  return formatMessage(template, parts).replace(/ {2,}/g, ' ');
}

/** First characters of a content hash — enough to tell two versions apart on screen. */
export function hashPrefix(contentHash: string, length = 6): string {
  return contentHash.slice(0, length);
}

function instanceAt(
  resource: LibraryResource,
  locationId: LibraryLocationId | undefined
): LibraryInstance | undefined {
  if (locationId === undefined) return undefined;
  return resource.instances.find((instance) => instance.locationId === locationId);
}

/**
 * What tells this copy's version apart: its group, which holds a converted copy
 * together with its source although their file hashes differ.
 */
function versionAt(
  resource: LibraryResource,
  locationId: LibraryLocationId | undefined
): string | undefined {
  const hash = instanceAt(resource, locationId)?.contentHash;
  if (hash === undefined || locationId === undefined) return hash;
  const group = resource.contentGroups.find(({ locationIds }) => locationIds.includes(locationId));
  return group?.contentHash ?? hash;
}

/**
 * The hash a majority of copies agree on, or null when there is no majority —
 * either because every copy agrees already, or because the largest two groups
 * are the same size and nothing can claim to be the common version.
 *
 * A null here means "no version is the norm", which is the honest reading of a
 * two-versus-two split and keeps the UI from implying one side is canonical.
 */
export function majorityContentHash(contentGroups: readonly LibraryContentGroup[]): string | null {
  if (contentGroups.length < 2) return null;
  // The contract orders groups most-replicated first, so a tie for first place
  // is visible from the first two entries alone.
  if (contentGroups[0].instanceCount === contentGroups[1].instanceCount) return null;
  return contentGroups[0].contentHash;
}

/**
 * Resolves one cell of the coverage matrix.
 *
 * Order matters. A target whose own two locations disagree is divergent before
 * it is shadowed, and divergence outranks `only-here` because a single-target
 * resource that contradicts itself is still the actionable case.
 *
 * // Usage: const cell = coverageCell(resource, coverage);
 */
export function coverageCell(resource: LibraryResource, coverage: LibraryCoverage): CoverageCell {
  const effective = instanceAt(resource, coverage.effectiveLocationId);
  const base = {
    targetId: coverage.targetId,
    shadowedLocationIds: coverage.shadowedLocationIds,
    ...(coverage.unscannedLocationIds && {
      unscannedLocationIds: coverage.unscannedLocationIds,
    }),
    ...(coverage.effectiveLocationId !== undefined && {
      effectiveLocationId: coverage.effectiveLocationId,
    }),
    ...(effective?.contentHash !== undefined && { contentHash: effective.contentHash }),
    ...(effective !== undefined && { path: effective.path, modifiedAtMs: effective.modifiedAtMs }),
  };

  if (coverage.unscannedLocationIds?.length && coverage.effectiveLocationId === undefined) {
    return { ...base, state: 'scan-incomplete' };
  }

  if (coverage.state === 'absent') return { ...base, state: 'absent' };

  if (resource.divergence === 'incomparable') {
    return { ...base, state: 'incomparable' };
  }

  const localHashes = new Set(
    [coverage.effectiveLocationId, ...coverage.shadowedLocationIds]
      .map((locationId) => versionAt(resource, locationId))
      .filter((hash): hash is string => hash !== undefined)
  );
  const differs = resource.keptDifferent ? 'kept-different' : 'divergent';
  // This target reads two locations that hold different bytes: which one wins is
  // a precedence rule the user probably does not have in mind.
  if (localHashes.size > 1) return { ...base, state: differs };

  if (resource.contentGroups.length > 1 && effective?.contentHash !== undefined) {
    const majority = majorityContentHash(resource.contentGroups);
    if (majority === null || versionAt(resource, coverage.effectiveLocationId) !== majority) {
      return { ...base, state: differs };
    }
  }

  if (hasSingleTargetCoverage(resource)) return { ...base, state: 'only-here' };
  if (coverage.state === 'shadowed') return { ...base, state: 'shadowed' };
  return { ...base, state: 'present' };
}

/** How many targets read at least one copy. One means the resource lives in exactly one world. */
export function presentTargetCount(resource: LibraryResource): number {
  return resource.coverage.filter((coverage) => coverage.state !== 'absent').length;
}

/**
 * Whether one target reads a copy and every other target is confirmed absent.
 *
 * @example
 * if (hasSingleTargetCoverage(resource)) count += 1;
 */
export function hasSingleTargetCoverage(resource: LibraryResource): boolean {
  return (
    presentTargetCount(resource) === 1 &&
    !resource.coverage.some(
      ({ state, unscannedLocationIds }) => state === 'absent' && unscannedLocationIds?.length
    )
  );
}

export function coverageCells(resource: LibraryResource): CoverageCell[] {
  return resource.coverage.map((coverage) => coverageCell(resource, coverage));
}

/**
 * How a shadowed copy compares with the copy its target actually reads.
 * `unknown` when either copy has no readable hash, or when the hashes come from
 * different runtime versions and "identical" would be a guess.
 */
export type ShadowedCopyComparison = 'identical' | 'differs' | 'unknown';

/**
 * Compares one shadowed location's copy with the effective one (the cell's own
 * hash), for the badge the detail page prints beside that location.
 *
 * // Usage: shadowedCopyComparison(resource, cell, 'claude-skills') // 'differs'
 */
export function shadowedCopyComparison(
  resource: LibraryResource,
  cell: CoverageCell,
  shadowedLocationId: LibraryLocationId
): ShadowedCopyComparison {
  if (resource.divergence === 'incomparable') return 'unknown';
  const effectiveHash = versionAt(resource, cell.effectiveLocationId);
  const shadowedHash = versionAt(resource, shadowedLocationId);
  if (effectiveHash === undefined || shadowedHash === undefined) return 'unknown';
  return effectiveHash === shadowedHash ? 'identical' : 'differs';
}

export interface TargetCoverageSummary {
  readonly targetId: LibraryTargetId;
  /** Resources this target reads at least one copy of. */
  readonly present: number;
  /** Of those, the ones it reads at a version the rest do not agree on. */
  readonly divergent: number;
}

/**
 * The matrix collapsed to one line per target, for surfaces with no room for a
 * grid. Divergent rows are counted inside `present` rather than beside it: a
 * divergent copy is a copy the target reads, and splitting the two would make
 * the numbers stop adding up to what the matrix shows.
 */
export function summarizeCoverageByTarget(
  resources: readonly LibraryResource[],
  targetIds: readonly LibraryTargetId[]
): TargetCoverageSummary[] {
  const present = new Map<LibraryTargetId, number>();
  const divergent = new Map<LibraryTargetId, number>();

  for (const resource of resources) {
    for (const coverage of resource.coverage) {
      if (coverage.state === 'absent') continue;
      const cell = coverageCell(resource, coverage);
      present.set(cell.targetId, (present.get(cell.targetId) ?? 0) + 1);
      if (cell.state === 'divergent') {
        divergent.set(cell.targetId, (divergent.get(cell.targetId) ?? 0) + 1);
      }
    }
  }

  // Driven by the target registry, not by the rows: a target that reads nothing
  // is a real answer, and dropping its line would read as "not supported".
  return targetIds.map((targetId) => ({
    targetId,
    present: present.get(targetId) ?? 0,
    divergent: divergent.get(targetId) ?? 0,
  }));
}

/** Newest modification across every copy, or 0 when the resource has none. */
function newestModifiedAtMs(resource: LibraryResource): number {
  return resource.instances.reduce(
    (newest, instance) => Math.max(newest, instance.modifiedAtMs),
    0
  );
}

/**
 * The library tab a kind of resource is listed under — the page its back link
 * returns to. Settings and hooks share one tab: the settings page shows both.
 *
 * Exhaustive on purpose: a `default` here sends a kind nobody wired up to the
 * skills tab, which looks like a working link and is not one.
 */
export function libraryKindPath(kind: ResourceKind) {
  switch (kind) {
    case 'skill':
      return '/environments/library/skills' as const;
    case 'subagent':
      return '/environments/library/subagents' as const;
    case 'command':
      return '/environments/library/commands' as const;
    case 'instruction':
      return '/environments/library/instructions' as const;
    case 'setting':
    case 'hook':
      return '/environments/library/settings' as const;
  }
}

export function validInstances(resource: LibraryResource): ValidLibraryInstance[] {
  return resource.instances.filter((instance): instance is ValidLibraryInstance => instance.valid);
}

/**
 * Location ids a propagation preview is asked about: every location of the kind.
 *
 * Disabled and path-null locations are named on purpose. The preview reports
 * them back as blocked destinations (`location-disabled`, `unsupported-location`),
 * and that reason is the only place a user learns why a directory is unavailable;
 * a location filtered out here would simply be missing from the wizard.
 */
export function propagationCandidateLocationIds(
  locations: readonly LibraryLocationStatus[],
  kind: ResourceKind
): LibraryLocationId[] {
  return locations.filter((location) => location.kind === kind).map((location) => location.id);
}

export type LibraryShowFilter =
  'all' | 'divergent' | 'kept-different' | 'single-location' | 'shadowed';
export type LibrarySort = 'name' | 'divergence' | 'coverage' | 'modified';

export interface LibraryFilters {
  readonly search: string;
  readonly targetId: LibraryTargetId | 'any';
  readonly locationId: LibraryLocationId | 'any';
  readonly show: LibraryShowFilter;
  readonly sort: LibrarySort;
  readonly groupByLocation: boolean;
}

export const DEFAULT_LIBRARY_FILTERS: LibraryFilters = {
  search: '',
  targetId: 'any',
  locationId: 'any',
  show: 'all',
  sort: 'name',
  groupByLocation: false,
};

/**
 * Whether the copies differ and the user has not decided that they should.
 *
 * // Usage: resources.filter(isFlaggedDivergent).length
 */
export function isFlaggedDivergent(resource: LibraryResource): boolean {
  return resource.divergence === 'divergent' && !resource.keptDifferent;
}

function matchesShowFilter(resource: LibraryResource, show: LibraryShowFilter): boolean {
  switch (show) {
    case 'divergent':
      return isFlaggedDivergent(resource);
    case 'kept-different':
      return resource.keptDifferent === true;
    case 'single-location':
      return (
        resource.instances.length === 1 &&
        resource.coverage.every((coverage) => !coverage.unscannedLocationIds?.length)
      );
    case 'shadowed':
      return resource.coverage.some((coverage) => coverage.state === 'shadowed');
    default:
      return true;
  }
}

export function filterResources(
  resources: readonly LibraryResource[],
  filters: LibraryFilters
): LibraryResource[] {
  const search = filters.search.trim().toLowerCase();
  return resources.filter((resource) => {
    if (search && !resource.ref.slug.toLowerCase().includes(search)) return false;
    if (
      filters.locationId !== 'any' &&
      !resource.instances.some((instance) => instance.locationId === filters.locationId)
    ) {
      return false;
    }
    if (filters.targetId !== 'any') {
      const coverage = resource.coverage.find(
        (candidate) => candidate.targetId === filters.targetId
      );
      if (!coverage || (coverage.state === 'absent' && !coverage.unscannedLocationIds?.length)) {
        return false;
      }
    }
    return matchesShowFilter(resource, filters.show);
  });
}

/** Divergent first, then shadowed, then everything settled — worst news at the top. */
const DIVERGENCE_RANK: Readonly<Record<LibraryResource['divergence'], number>> = {
  divergent: 0,
  incomparable: 1,
  uniform: 2,
  single: 3,
  'not-comparable': 4,
};

/** Copies kept different are settled, so they sort with the ones that match. */
function divergenceRank(resource: LibraryResource): number {
  return DIVERGENCE_RANK[resource.keptDifferent ? 'uniform' : resource.divergence];
}

export function sortResources(
  resources: readonly LibraryResource[],
  sort: LibrarySort
): LibraryResource[] {
  const byName = (left: LibraryResource, right: LibraryResource) =>
    left.ref.slug.localeCompare(right.ref.slug);

  return [...resources].sort((left, right) => {
    switch (sort) {
      case 'divergence':
        return divergenceRank(left) - divergenceRank(right) || byName(left, right);
      case 'coverage':
        return presentTargetCount(left) - presentTargetCount(right) || byName(left, right);
      case 'modified':
        return newestModifiedAtMs(right) - newestModifiedAtMs(left) || byName(left, right);
      default:
        return byName(left, right);
    }
  });
}

export interface LocationGroup {
  /** Null is the catch-all bucket for resources with no readable location. */
  readonly locationId: LibraryLocationId | null;
  readonly resources: readonly LibraryResource[];
}

/**
 * Buckets rows by the location holding their first copy. A resource in several
 * locations appears once, under the first — the matrix answers "where does this
 * live", and repeating a row per location would double-count it.
 */
export function groupResourcesByLocation(resources: readonly LibraryResource[]): LocationGroup[] {
  const groups = new Map<LibraryLocationId | null, LibraryResource[]>();
  for (const resource of resources) {
    const locationId = resource.instances[0]?.locationId ?? null;
    const bucket = groups.get(locationId);
    if (bucket) bucket.push(resource);
    else groups.set(locationId, [resource]);
  }
  return [...groups].map(([locationId, grouped]) => ({ locationId, resources: grouped }));
}

/**
 * A location or path, with the machine it is on in front when the caller has to
 * tell machines apart. The same path exists on every one of them.
 *
 * // Usage: placeLabel(environmentName, 'box', '~/.claude/CLAUDE.md') // 'Build box · ~/.claude/CLAUDE.md'
 */
export function placeLabel(
  environmentName: ((environmentId: string) => string) | undefined,
  environmentId: string,
  place: string
): string {
  return environmentName ? `${environmentName(environmentId)} · ${place}` : place;
}
