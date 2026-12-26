/**
 * Pure wizard logic: what the user has decided so far, whether that is enough
 * to continue, and the decision payload it turns into.
 *
 * The apply route is strict on purpose — one decision per entry, every offered
 * destination explicitly applied or skipped, an explicit strategy for every
 * adaptation, a named winner whenever more than one version is readable. Every
 * one of those rules is enforced here too, because a UI that lets a user reach
 * a 422 has already wasted their time on a form it knew was incomplete.
 */

import type {
  AdapterStrategy,
  LibraryLocationId,
  PropagationDecision,
  PropagationDestination,
  PropagationDestinationDecision,
  PropagationOperation,
  PropagationPreview,
  PropagationPreviewEntry,
  PropagationResolution,
  PropagationSourceGroup,
} from '@mangostudio/shared/library';

export type WizardStep = 'conflict' | 'destinations' | 'review' | 'result';

export interface ResourceResolution {
  /** Null while the user has not chosen; there is deliberately no default. */
  readonly resolution: PropagationResolution | null;
  readonly winnerContentHash?: string;
  /** Stays while another version is chosen, so looking around does not lose it. */
  readonly editedContent?: string;
  /**
   * The version the edit box was last filled from. Text equal to it holds no work
   * of the person's, so another version may take its place without asking.
   */
  readonly editBase?: EditBase;
}

/** What comes with a choice of resolution. */
export interface ResolutionDetail {
  readonly winnerContentHash?: string;
  readonly editedContent?: string;
  readonly editBase?: EditBase;
}

export interface EditBase {
  readonly contentHash: string;
  readonly content: string;
}

export interface WizardDraft {
  readonly resolutions: Readonly<Record<string, ResourceResolution>>;
  /** Checked destinations, keyed by `destinationKey` — a machine and a location. */
  readonly destinations: ReadonlySet<string>;
  /** Adapter strategy per resource+destination, keyed by `operationKey`. */
  readonly strategies: Readonly<Record<string, AdapterStrategy>>;
  /** Model-drafted conversions the user has explicitly signed off on. */
  readonly acknowledged: ReadonlySet<string>;
}

/**
 * Identity of one destination: the machine and the location.
 *
 * Never the location alone. The same `claude-skills` exists on every machine the
 * user has, and a checkbox keyed on the location would tick all of them at once
 * — writing into agent homes nobody selected.
 */
export function destinationKey(environmentId: string, locationId: LibraryLocationId): string {
  return `${environmentId}\u001f${locationId}`;
}

/** Identity of one planned write: a resource landing in one destination. */
export function operationKey(
  resourceKey: string,
  environmentId: string,
  locationId: LibraryLocationId
): string {
  return `${resourceKey}\u001f${environmentId}\u001f${locationId}`;
}

/**
 * Seeds a draft from a preview. A resource with exactly one readable version is
 * pre-resolved to it — that is not a guess, it is the only option — while
 * anything divergent starts undecided, because 009 has no tiebreaker and
 * neither should the form. Copies the user already decided to keep different
 * start on that answer.
 */
export function initialDraft(preview: PropagationPreview): WizardDraft {
  const resolutions: Record<string, ResourceResolution> = {};
  for (const entry of preview.entries) {
    resolutions[entry.resourceKey] = entry.requiresWinnerSelection
      ? {
          resolution:
            entry.acknowledgedDivergence && !entry.sourceScanIncomplete
              ? 'keep-per-location'
              : null,
        }
      : {
          resolution: 'adopt-group',
          ...(entry.sourceGroups[0] && { winnerContentHash: entry.sourceGroups[0].contentHash }),
        };
  }
  return {
    resolutions,
    // Nothing is checked by default: a write is destructive, and pre-checking
    // destinations would make the safe path the one that needs extra work.
    destinations: new Set(),
    strategies: {},
    acknowledged: new Set(),
  };
}

export function resolutionFor(draft: WizardDraft, resourceKey: string): ResourceResolution {
  return draft.resolutions[resourceKey] ?? { resolution: null };
}

/** Resources still owing a decision, in preview order so the UI can point at the first. */
export function unresolvedEntries(
  preview: PropagationPreview,
  draft: WizardDraft
): PropagationPreviewEntry[] {
  return preview.entries.filter((entry) => {
    const choice = resolutionFor(draft, entry.resourceKey);
    if (choice.resolution === null) return true;
    if (choice.resolution === 'adopt-group') {
      return (
        choice.winnerContentHash === undefined ||
        !entry.sourceGroups.some((group) => group.contentHash === choice.winnerContentHash)
      );
    }
    if (choice.resolution === 'edit-then-adopt') {
      return (choice.editedContent ?? '').trim().length === 0;
    }
    // `keep-per-location` is a complete answer on its own, and is only offered
    // where there is a real divergence to keep.
    return entry.sourceGroups.length < 2;
  });
}

/** Whether every resource keeps its copies as they are, so no destination is asked for. */
export function keepsEverything(preview: PropagationPreview, draft: WizardDraft): boolean {
  return preview.entries.every(
    (entry) => resolutionFor(draft, entry.resourceKey).resolution === 'keep-per-location'
  );
}

/** The group a resource will be written from, or null while undecided. */
export function winnerGroup(
  entry: PropagationPreviewEntry,
  draft: WizardDraft
): PropagationSourceGroup | null {
  const choice = resolutionFor(draft, entry.resourceKey);
  if (choice.resolution !== 'adopt-group') return null;
  return entry.sourceGroups.find((group) => group.contentHash === choice.winnerContentHash) ?? null;
}

export interface PlannedWrite {
  readonly resourceKey: string;
  readonly environmentId: string;
  readonly locationId: LibraryLocationId;
  readonly destination: PropagationDestination;
  readonly operation: PropagationOperation;
  readonly blockedReason?: PropagationDestination['blockedReason'];
  readonly adaptation?: NonNullable<PropagationDestination['outcomes'][number]['adaptation']>;
  /** Only a model-drafted conversion demands an explicit sign-off. */
  readonly requiresAcknowledgement: boolean;
}

/**
 * What a destination would do for the winner this entry has settled on.
 *
 * A destination blocked outright, and one blocked only for the chosen version,
 * are both reported as `blocked`: from the user's seat they are the same "this
 * cannot be written", and the reason code says which.
 */
export function plannedWrite(
  entry: PropagationPreviewEntry,
  destination: PropagationDestination,
  draft: WizardDraft
): PlannedWrite {
  const base = {
    resourceKey: entry.resourceKey,
    environmentId: destination.environmentId,
    locationId: destination.locationId,
    destination,
  };
  if (destination.blockedReason) {
    return {
      ...base,
      operation: 'blocked',
      blockedReason: destination.blockedReason,
      requiresAcknowledgement: false,
    };
  }

  const choice = resolutionFor(draft, entry.resourceKey);
  if (choice.resolution === 'edit-then-adopt') {
    return {
      ...base,
      operation: destination.currentContentHash === undefined ? 'create' : 'overwrite',
      requiresAcknowledgement: false,
    };
  }

  const group = winnerGroup(entry, draft);
  const outcome = group
    ? destination.outcomes.find((candidate) => candidate.winnerContentHash === group.contentHash)
    : undefined;
  if (!outcome) {
    return { ...base, operation: 'blocked', requiresAcknowledgement: false };
  }

  const strategy =
    draft.strategies[
      operationKey(entry.resourceKey, destination.environmentId, destination.locationId)
    ];
  return {
    ...base,
    operation: outcome.operation,
    ...(outcome.blockedReason && { blockedReason: outcome.blockedReason }),
    ...(outcome.adaptation && { adaptation: outcome.adaptation }),
    // `requiresReview` is always true for the `agent` strategy, so the draft it
    // produces can never be applied on the strength of the preview alone.
    requiresAcknowledgement: strategy === 'agent',
  };
}

/** Every planned write for the destinations currently checked. */
export function plannedWrites(preview: PropagationPreview, draft: WizardDraft): PlannedWrite[] {
  return preview.entries.flatMap((entry) => {
    if (resolutionFor(draft, entry.resourceKey).resolution === 'keep-per-location') return [];
    return entry.destinations
      .filter((destination) =>
        draft.destinations.has(destinationKey(destination.environmentId, destination.locationId))
      )
      .map((destination) => plannedWrite(entry, destination, draft));
  });
}

/** The strategy that will be sent for a write, defaulting to the preview's recommendation. */
export function effectiveStrategy(
  write: PlannedWrite,
  draft: WizardDraft
): AdapterStrategy | undefined {
  if (!write.adaptation) return undefined;
  return (
    draft.strategies[operationKey(write.resourceKey, write.environmentId, write.locationId)] ??
    write.adaptation.recommendedStrategy
  );
}

/**
 * Model-drafted writes still waiting for their sign-off. Non-empty means the
 * apply button stays disabled — the acknowledgement is the whole reason a
 * generated conversion is allowed to be written at all.
 */
export function pendingAcknowledgements(
  preview: PropagationPreview,
  draft: WizardDraft
): PlannedWrite[] {
  return plannedWrites(preview, draft).filter((write) => {
    if (write.operation === 'blocked') return false;
    if (effectiveStrategy(write, draft) !== 'agent') return false;
    return !draft.acknowledged.has(
      operationKey(write.resourceKey, write.environmentId, write.locationId)
    );
  });
}

/** Paths of the copies that change along with a destination, for what the draft writes there. */
export function pathsAlsoChanged(
  preview: PropagationPreview,
  draft: WizardDraft,
  environmentId: string,
  locationId: LibraryLocationId
): string[] {
  const paths = preview.entries.flatMap((entry) =>
    entry.destinations
      .filter(
        (destination) =>
          destination.environmentId === environmentId &&
          destination.locationId === locationId &&
          WRITING_OPERATIONS.has(plannedWrite(entry, destination, draft).operation)
      )
      .flatMap(({ alsoChanges = [] }) => alsoChanges.map(({ path }) => path))
  );
  return [...new Set(paths)];
}

/**
 * Resources that share files at a chosen destination, where a write would give
 * one of them another version than the chosen one. The API refuses that.
 */
export function clashingResources(preview: PropagationPreview, draft: WizardDraft): string[] {
  const writes = plannedWrites(preview, draft).filter(({ operation }) => operation !== 'blocked');
  const keyOf = (copy: Pick<PlannedWrite, 'resourceKey' | 'environmentId' | 'locationId'>) =>
    operationKey(copy.resourceKey, copy.environmentId, copy.locationId);
  const versions = new Map(
    writes.map((write) => {
      const choice = resolutionFor(draft, write.resourceKey);
      return [
        keyOf(write),
        choice.resolution === 'edit-then-adopt' ? choice.editedContent : choice.winnerContentHash,
      ];
    })
  );
  const written = writes.filter(({ operation }) => WRITING_OPERATIONS.has(operation));
  const clashing = written.flatMap((write) => {
    const others = (write.destination.alsoChanges ?? []).filter((copy) => {
      const key = keyOf({ ...copy, environmentId: write.environmentId });
      return versions.has(key) && versions.get(key) !== versions.get(keyOf(write));
    });
    return others.length > 0 ? [write, ...others] : [];
  });
  return [...new Set(clashing.map(({ resourceKey }) => resourceKey))];
}

/**
 * Resources whose edited text is aimed at destinations of different formats. One
 * text cannot be both, and the API refuses it.
 */
export function mixedEditFormats(preview: PropagationPreview, draft: WizardDraft): string[] {
  const formats = new Map<string, Set<string>>();
  for (const { resourceKey, operation, destination } of plannedWrites(preview, draft)) {
    if (operation === 'blocked') continue;
    if (resolutionFor(draft, resourceKey).resolution !== 'edit-then-adopt') continue;
    formats.set(
      resourceKey,
      (formats.get(resourceKey) ?? new Set<string>()).add(destination.toFormat)
    );
  }
  return [...formats].filter(([, found]) => found.size > 1).map(([resourceKey]) => resourceKey);
}

export interface ApplySummary {
  readonly writes: number;
  readonly backups: number;
  readonly blocked: number;
  readonly noop: number;
}

const WRITING_OPERATIONS: ReadonlySet<PropagationOperation> = new Set([
  'create',
  'overwrite',
  'adapt-create',
  'adapt-overwrite',
]);

const BACKED_UP_OPERATIONS: ReadonlySet<PropagationOperation> = new Set([
  'overwrite',
  'adapt-overwrite',
]);

export function applySummary(writes: readonly PlannedWrite[]): ApplySummary {
  return {
    writes: writes.filter((write) => WRITING_OPERATIONS.has(write.operation)).length,
    backups: writes.filter((write) => BACKED_UP_OPERATIONS.has(write.operation)).length,
    blocked: writes.filter((write) => write.operation === 'blocked').length,
    noop: writes.filter((write) => write.operation === 'noop').length,
  };
}

/**
 * Turns the draft into the apply payload.
 *
 * Every destination the preview offered comes back named, applied or skipped —
 * a dropped one would leave the response silent about a location the user was
 * shown. Blocked destinations are always skipped, whatever the checkbox says,
 * because applying one is a guaranteed rejection.
 */
export function buildDecisions(
  preview: PropagationPreview,
  draft: WizardDraft
): PropagationDecision[] {
  return preview.entries.map((entry) => {
    const choice = resolutionFor(draft, entry.resourceKey);
    const keepDifferent = choice.resolution === 'keep-per-location';

    const destinations: PropagationDestinationDecision[] = entry.destinations.map((destination) => {
      const write = plannedWrite(entry, destination, draft);
      const apply =
        !keepDifferent &&
        write.operation !== 'blocked' &&
        draft.destinations.has(destinationKey(destination.environmentId, destination.locationId));
      if (!apply) {
        return {
          environmentId: destination.environmentId,
          locationId: destination.locationId,
          action: 'skip',
        };
      }

      const strategy = effectiveStrategy(write, draft);
      return {
        environmentId: destination.environmentId,
        locationId: destination.locationId,
        action: 'apply',
        ...(strategy && { strategy }),
      };
    });

    return {
      resourceKey: entry.resourceKey,
      resolution: choice.resolution ?? 'adopt-group',
      ...(choice.resolution === 'adopt-group' &&
        choice.winnerContentHash !== undefined && {
          winnerContentHash: choice.winnerContentHash,
        }),
      ...(choice.resolution === 'edit-then-adopt' &&
        choice.editedContent !== undefined && { editedContent: choice.editedContent }),
      destinations,
    };
  });
}

/** True when the draft would write nothing anywhere, so applying is pointless. */
export function isNoopApply(preview: PropagationPreview, draft: WizardDraft): boolean {
  const writes = plannedWrites(preview, draft);
  const keepsAnyDivergence = preview.entries.some(
    (entry) => resolutionFor(draft, entry.resourceKey).resolution === 'keep-per-location'
  );
  return !keepsAnyDivergence && !writes.some((write) => WRITING_OPERATIONS.has(write.operation));
}

/** One place offered in the destination step, for every resource of the preview. */
export type OfferedDestination = Omit<PropagationDestination, 'outcomes' | 'alsoChanges'> & {
  /** With several resources the place holds several contents, and no one hash describes it. */
  readonly sharedByResources: boolean;
};

/**
 * Every destination across the whole preview, deduplicated, in first-seen order.
 *
 * A place is blocked only when no resource can be written there. The review step
 * names the ones that cannot.
 */
function allDestinations(preview: PropagationPreview): OfferedDestination[] {
  const byDestination = new Map<string, PropagationDestination[]>();
  for (const entry of preview.entries) {
    for (const destination of entry.destinations) {
      const key = destinationKey(destination.environmentId, destination.locationId);
      byDestination.set(key, [...(byDestination.get(key) ?? []), destination]);
    }
  }
  return [...byDestination.values()].map((rows) => {
    const { environmentId, locationId, targetIds, toFormat, path } = rows[0];
    const { blockedReason, currentContentHash } = rows[0];
    const sharedByResources = rows.length > 1;
    return {
      environmentId,
      locationId,
      targetIds,
      toFormat,
      path,
      sharedByResources,
      ...(blockedReason && rows.every((row) => row.blockedReason) && { blockedReason }),
      ...(currentContentHash !== undefined && !sharedByResources && { currentContentHash }),
    };
  });
}

/**
 * Destinations grouped by machine, in first-seen order.
 *
 * The list is grouped rather than flat because a location name means nothing on
 * its own once there is more than one machine: `~/.claude/skills` on the laptop
 * and on the WSL box are two different directories with one label.
 */
export function destinationsByEnvironment(
  preview: PropagationPreview
): [string, OfferedDestination[]][] {
  const grouped = new Map<string, OfferedDestination[]>();
  for (const destination of allDestinations(preview)) {
    const existing = grouped.get(destination.environmentId);
    if (existing) existing.push(destination);
    else grouped.set(destination.environmentId, [destination]);
  }
  return [...grouped];
}
