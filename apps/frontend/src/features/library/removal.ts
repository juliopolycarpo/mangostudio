/**
 * Pure removal-wizard logic: which copies the user has marked to go, whether
 * that is enough to submit, and the payload it turns into.
 *
 * The whole file is written around one asymmetry with propagation. Nothing is
 * checked by default and nothing is ever checked *for* the user, because the
 * safe state here is "keep everything" — a pre-checked destructive form makes
 * the dangerous path the one that requires no effort.
 */

import type {
  LibraryLocationId,
  RemovalDecision,
  RemovalLocation,
  RemovalPreview,
  RemovalPreviewEntry,
} from '@mangostudio/shared/library';

export type RemovalStep = 'locations' | 'confirm' | 'result';

export interface RemovalDraft {
  /** Copies marked to go, keyed by `removalKey`. */
  readonly removing: ReadonlySet<string>;
  /** Resource keys whose final copy the user has explicitly signed off on. */
  readonly acknowledged: ReadonlySet<string>;
}

/**
 * Identity of one planned removal: one resource leaving one location on one
 * machine.
 *
 * Never the location alone. `~/.claude/skills` exists on every machine the user
 * has, and a checkbox keyed on the location would mark all of them at once —
 * deleting copies nobody selected, from a form whose whole posture is that
 * nothing is ever checked for you.
 */
export function removalKey(
  resourceKey: string,
  environmentId: string,
  locationId: LibraryLocationId
): string {
  return `${resourceKey}\u001f${environmentId}\u001f${locationId}`;
}

export function initialRemovalDraft(): RemovalDraft {
  return { removing: new Set(), acknowledged: new Set() };
}

export function isRemovable(location: RemovalLocation): boolean {
  return location.operation === 'remove';
}

/** Every copy the user has marked, ignoring anything the API would refuse. */
export function plannedRemovals(
  preview: RemovalPreview,
  draft: RemovalDraft
): { entry: RemovalPreviewEntry; location: RemovalLocation }[] {
  return preview.entries.flatMap((entry) =>
    entry.locations
      .filter(
        (location) =>
          isRemovable(location) &&
          draft.removing.has(
            removalKey(entry.resourceKey, location.environmentId, location.locationId)
          )
      )
      .map((location) => ({ entry, location }))
  );
}

/** Whether a marked copy shares its file with an unmarked one. The API refuses that. */
export function isIncompleteSelection(preview: RemovalPreview, draft: RemovalDraft): boolean {
  return plannedRemovals(preview, draft).some(({ location: { environmentId, removesWith = [] } }) =>
    removesWith.some(
      ({ resourceKey, locationId }) =>
        !draft.removing.has(removalKey(resourceKey, environmentId, locationId))
    )
  );
}

/**
 * Resources the current selection would leave with no copy anywhere.
 *
 * Decided against `instancePlacements` — every copy that exists on every
 * machine in scope, including ones this preview does not offer — rather than
 * against the rows on screen, which is the same rule the API applies. A wizard
 * that decided it from the visible rows would ask for an acknowledgement the API
 * does not want, or worse, fail to ask for one it does.
 */
export function lastCopyEntries(
  preview: RemovalPreview,
  draft: RemovalDraft
): RemovalPreviewEntry[] {
  return preview.entries.filter((entry) => {
    if (entry.instancePlacements.length === 0) return false;
    return entry.instancePlacements.every((placement) =>
      draft.removing.has(
        removalKey(entry.resourceKey, placement.environmentId, placement.locationId)
      )
    );
  });
}

/** Last-copy removals still waiting for their sign-off; non-empty blocks the apply. */
export function pendingAcknowledgements(
  preview: RemovalPreview,
  draft: RemovalDraft
): RemovalPreviewEntry[] {
  return lastCopyEntries(preview, draft).filter(
    (entry) => !draft.acknowledged.has(entry.resourceKey)
  );
}

/**
 * Which text a copy holds: a converted one carries its source's hash apart.
 *
 * // Usage: hashPrefix(versionOf(location) ?? '')
 */
export function versionOf(location: RemovalLocation): string | undefined {
  return location.comparableHash ?? location.contentHash;
}

/**
 * Whether removing this copy, given what else is marked, takes the last copy of
 * its version with it.
 *
 * The preview's own `eliminatesContentGroup` answers the question for *every*
 * removable copy at once, because it is computed before the user has chosen
 * anything. Two locations holding the same bytes are therefore both flagged,
 * and reporting that verbatim would tell someone who checked one of them that
 * they are destroying a version they are in fact keeping. A false alarm in a
 * destructive flow is not harmless: it is what teaches people to ignore the
 * real one.
 */
function eliminatesSelectedContentGroup(
  entry: RemovalPreviewEntry,
  location: RemovalLocation,
  draft: RemovalDraft
): boolean {
  // The preview looked at copies this wizard never offers, so a `false` here
  // means one of those survives and no local reasoning can overturn it.
  if (!location.eliminatesContentGroup) return false;
  const version = versionOf(location);
  if (version === undefined) return false;
  return !entry.locations.some(
    (candidate) =>
      // A copy of the same text on another machine counts as a survivor just
      // as much as one in another directory does.
      (candidate.locationId !== location.locationId ||
        candidate.environmentId !== location.environmentId) &&
      versionOf(candidate) === version &&
      !draft.removing.has(
        removalKey(entry.resourceKey, candidate.environmentId, candidate.locationId)
      )
  );
}

/** A version this selection leaves no copy of, with every marked copy of it. */
export interface EliminatedGroup {
  readonly entry: RemovalPreviewEntry;
  /** The version's hash: of the text, where a copy is a converted file. */
  readonly contentHash: string;
  readonly locations: readonly RemovalLocation[];
}

/**
 * The versions the selection removes altogether, one per resource and hash, so
 * identical copies are reported together and none is called the only one.
 *
 * Never a block. Resolving a divergence by deleting the version you do not want
 * is legitimate — arguably the most common resolution — and the user only needs
 * to know which of the two things they are doing.
 */
export function eliminatedGroups(preview: RemovalPreview, draft: RemovalDraft): EliminatedGroup[] {
  const groups = new Map<string, EliminatedGroup & { readonly locations: RemovalLocation[] }>();
  for (const { entry, location } of plannedRemovals(preview, draft)) {
    const contentHash = versionOf(location);
    if (contentHash === undefined) continue;
    if (!eliminatesSelectedContentGroup(entry, location, draft)) continue;
    const key = `${entry.resourceKey}\u001f${contentHash}`;
    const group = groups.get(key);
    if (group) group.locations.push(location);
    else groups.set(key, { entry, contentHash, locations: [location] });
  }
  return [...groups.values()];
}

/** True when nothing is marked, so submitting would remove nothing. */
export function isEmptySelection(preview: RemovalPreview, draft: RemovalDraft): boolean {
  return plannedRemovals(preview, draft).length === 0;
}

/**
 * Turns the draft into the apply payload. Every location the preview offered
 * comes back explicitly removed or kept — a dropped one would leave the
 * response silent about somewhere the user was shown — and anything the preview
 * did not classify removable is kept whatever the checkbox says.
 */
export function buildRemovalDecisions(
  preview: RemovalPreview,
  draft: RemovalDraft
): RemovalDecision[] {
  return preview.entries.map((entry) => ({
    resourceKey: entry.resourceKey,
    locations: entry.locations.map((location) => ({
      environmentId: location.environmentId,
      locationId: location.locationId,
      action:
        isRemovable(location) &&
        draft.removing.has(
          removalKey(entry.resourceKey, location.environmentId, location.locationId)
        )
          ? ('remove' as const)
          : ('keep' as const),
    })),
  }));
}

/**
 * The acknowledgements to send: only for resources this selection actually
 * zeroes. A stale sign-off for a resource the user has since unchecked would be
 * rejected by the API, and rightly so.
 */
export function acknowledgedLastCopyKeys(preview: RemovalPreview, draft: RemovalDraft): string[] {
  return lastCopyEntries(preview, draft)
    .filter((entry) => draft.acknowledged.has(entry.resourceKey))
    .map((entry) => entry.resourceKey);
}
