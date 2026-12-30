/**
 * The write half of library removal: verify the preview still describes
 * reality, verify the user acknowledged anything they are about to lose the
 * last copy of, back each instance up in full, move it aside, prove it is gone,
 * and put everything back if any single step fails.
 *
 * This deletes user files. Every control propagation has applies here, plus two
 * of its own — the last-copy acknowledgement and the pinned backup — and none
 * of them is deferrable to a follow-up. A removal feature whose undo is
 * best-effort is worse than no removal feature.
 */

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type {
  PreparedRemovalOperation,
  RemovalApply,
  RemovalApplyRequest,
  RemovalKept,
  RemovalPreview,
  RemovalPreviewEntry,
  RemovalPreviewRequest,
} from '@mangostudio/shared/library';
import { getLibraryLocation } from '@mangostudio/shared/library/host';
import type { RuntimeLibraryRemoveParams } from '@mangostudio/shared/runtime-contract';
import type { PathEnv } from '@mangostudio/shared/runtime-env';

import { compareText } from '../../../lib/compare-text';
import { getRuntimeClient } from '../../../services/runtime-client';
import { constantTimeEquals } from '../../../utils/hash';
import { LibraryRequestError } from '../domain/library-request-error';
import { backupPolicyFor } from '../infrastructure/backup-roots';
import { createLibraryPathEnv, libraryWritePathEnv } from '../infrastructure/location-probe';
import { serializeLibraryWrite } from './apply-queue';
import { recordWrittenBackup } from './backup-inventory';
import { resetLibraryCachesForEnvironments } from './environment-library-service';
import {
  type LibraryWriteBookkeeping,
  type MachineBatches,
  runMachineBatches,
  settleLibraryWrite,
} from './machine-batches';
import { requireActiveProfileId } from './preview-request';
import { placementKey } from './preview-state';
import { previewLibraryRemoval } from './removal-preview';
import { unconfirmedBatchFailures } from './unconfirmed-batch';

/** Matches library reads: hub deadline sits above runtime write work. */
const LIBRARY_WRITE_TIMEOUT_MS = 60_000;

/** One machine's `library.remove`, before the backup policy of its connection is added. */
export type LibraryRemoveBatch = Omit<
  RuntimeLibraryRemoveParams,
  'backupRoot' | 'retentionCount' | 'retentionBytes'
>;

export interface RemovalApplyDeps extends LibraryWriteBookkeeping {
  preview(userId: string, request: RemovalPreviewRequest): Promise<RemovalPreview>;
  /** Layout of one machine; see `PropagationApplyDeps.pathEnv`. */
  pathEnv(environmentId: string): PathEnv;
  /** Stands in for the RuntimeClient; tests inject transport failures and runtime faults. */
  runtimeRemove?: (batch: LibraryRemoveBatch) => Promise<RemovalApply>;
}

function resolveDeps(overrides: Partial<RemovalApplyDeps>): RemovalApplyDeps {
  return {
    preview: overrides.preview ?? previewLibraryRemoval,
    pathEnv: overrides.pathEnv ?? (() => createLibraryPathEnv()),
    recordBackup: overrides.recordBackup ?? recordWrittenBackup,
    resetCaches: overrides.resetCaches ?? resetLibraryCachesForEnvironments,
    ...(overrides.runtimeRemove && { runtimeRemove: overrides.runtimeRemove }),
  };
}

export function applyLibraryRemoval(
  userId: string,
  request: RemovalApplyRequest,
  overrides: Partial<RemovalApplyDeps> = {}
): Promise<RemovalApply> {
  return serializeLibraryWrite(() => runRemoval(userId, request, resolveDeps(overrides)));
}

async function runRemoval(
  userId: string,
  request: RemovalApplyRequest,
  deps: RemovalApplyDeps
): Promise<RemovalApply> {
  requireActiveProfileId(userId, request.profileId);

  const preview = await deps.preview(userId, request.request);
  // The state hash matters more here than it does in propagation. Between
  // preview and apply the user may have edited the very copy they are about to
  // delete, and this rejection is the only thing standing between that edit and
  // its disappearance.
  if (
    !constantTimeEquals(preview.previewToken, request.previewToken) ||
    !constantTimeEquals(preview.stateHash, request.stateHash)
  ) {
    throw new LibraryRequestError(
      409,
      'The library changed since this preview was taken. Preview again before removing.'
    );
  }

  const plan = planRemoval(preview, request);
  // Grouped by the machine the copies are on, insertion-ordered so two
  // identical removals touch the same machines in the same order.
  const batches = new Map<string, PreparedRemovalOperation[]>();
  for (const operation of plan.operations) {
    const wire: PreparedRemovalOperation = {
      resourceKey: operation.resourceKey,
      locationId: operation.locationId,
      slug: operation.slug,
      kind: operation.kind,
      expectedPath: operation.expectedPath,
      expectedContentHash: operation.expectedContentHash,
      lastCopy: operation.lastCopy,
    };
    const batch = batches.get(operation.environmentId);
    if (batch) batch.push(wire);
    else batches.set(operation.environmentId, [wire]);
  }

  const removalResult = await settleLibraryWrite(
    {
      userId,
      operation: 'removal',
      // Pinned when it holds someone's last copy: the set is the only remaining
      // instance of that resource, and the index has to know that before
      // retention on the owning machine is ever asked about it.
      pinned: plan.lastCopyResourceKeys.length > 0,
      environmentIds: batches.keys(),
      write: () => runRemovalAcrossEnvironments(userId, batches, plan, deps),
      changedRows: (result) => result.removed,
    },
    deps
  );
  // The plan's own `kept` entries are merged here rather than shipped and
  // echoed: the hub decided them, and the engine returns only what it kept
  // itself — rolled back, or never attempted.
  return { ...removalResult, kept: [...plan.kept, ...removalResult.kept] };
}

/**
 * Runs one removal batch per machine, by the rules of {@link runMachineBatches}.
 *
 * Stopping at the first failure matters more here than it does in propagation:
 * every batch already gone is a set of files that only exist inside a backup,
 * so the fewer machines a failed removal has touched, the less there is to put
 * back.
 */
async function runRemovalAcrossEnvironments(
  userId: string,
  batches: MachineBatches<PreparedRemovalOperation>,
  plan: RemovalPlan,
  deps: RemovalApplyDeps
): Promise<RemovalApply> {
  const { results, notReached, partial, backups, backupId } = await runMachineBatches<
    PreparedRemovalOperation,
    RemovalApply
  >(batches, {
    write: (environmentId, operations) =>
      runWriteEngine(userId, environmentId, operations, plan, deps),
    changedRows: (batch) => batch.removed,
    unconfirmed: (environmentId, operations, error) => ({
      partial: true,
      removed: [],
      kept: [],
      failed: unconfirmedBatchFailures(environmentId, operations, 'remove-failed', error),
      backups: [],
    }),
  });

  // Machines after a failure never ran: their placements still count as kept,
  // the same way the runtime reports the rest of a machine it stopped on.
  const notAttempted = notReached.flatMap(([environmentId, operations]) =>
    operations.map(({ resourceKey, locationId }) => ({
      resourceKey,
      environmentId,
      locationId,
      reason: 'not-attempted' as const,
    }))
  );

  return {
    partial,
    removed: results.flatMap((batch) => batch.removed),
    kept: [...results.flatMap((batch) => batch.kept), ...notAttempted],
    failed: results.flatMap((batch) => batch.failed),
    backups,
    ...(backupId !== undefined && { backupId }),
  };
}

async function runWriteEngine(
  userId: string,
  environmentId: string,
  operations: readonly PreparedRemovalOperation[],
  plan: RemovalPlan,
  deps: RemovalApplyDeps
): Promise<RemovalApply> {
  const batch: LibraryRemoveBatch = {
    environmentId,
    // Hub pins reach Local only; see `libraryWritePathEnv`.
    pathEnv: libraryWritePathEnv(deps.pathEnv(environmentId).workspaceRoot, environmentId),
    operations,
    lastCopyResourceKeys: [...plan.lastCopyResourceKeys],
  };
  if (deps.runtimeRemove) return await deps.runtimeRemove(batch);

  const client = await getRuntimeClient(userId, environmentId);
  // Resolved from the connection: a remote store roots at the target's home.
  const { backupRoot, retentionCount, retentionBytes } = backupPolicyFor(client, environmentId);
  return await client.library.remove(
    { ...batch, backupRoot, retentionCount, retentionBytes },
    { timeoutMs: LIBRARY_WRITE_TIMEOUT_MS }
  );
}

interface PlannedRemoval {
  readonly resourceKey: string;
  /** Machine the copy is removed from. */
  readonly environmentId: string;
  readonly locationId: string;
  readonly slug: string;
  readonly kind: 'file' | 'directory';
  readonly expectedPath: string;
  readonly expectedContentHash: string;
  readonly lastCopy: boolean;
}

interface RemovalPlan {
  readonly operations: PlannedRemoval[];
  readonly kept: RemovalKept[];
  readonly lastCopyResourceKeys: string[];
}

/**
 * Turns reviewed decisions into an ordered removal list, rejecting anything the
 * preview did not offer. Ordering is deterministic so a failure mid-apply
 * always compensates the same set.
 */
function planRemoval(preview: RemovalPreview, request: RemovalApplyRequest): RemovalPlan {
  const byKey = new Map<string, RemovalApplyRequest['decisions'][number]>();
  for (const decision of request.decisions) {
    if (byKey.has(decision.resourceKey)) {
      throw validationError(`Duplicate decision for "${decision.resourceKey}".`);
    }
    byKey.set(decision.resourceKey, decision);
  }
  if (byKey.size !== preview.entries.length) {
    throw validationError('Apply must include exactly one decision for every preview entry.');
  }

  const previewKeys = new Set(preview.entries.map((entry) => entry.resourceKey));
  const acknowledged = new Set<string>();
  for (const key of request.acknowledgeLastCopy) {
    // An acknowledgement for a resource this apply is not touching is a client
    // whose model of the request differs from the server's. Accepting it would
    // mean accepting a sign-off aimed at something else.
    if (!previewKeys.has(key)) {
      throw validationError(`"${key}" is not part of this removal, so it cannot be acknowledged.`);
    }
    acknowledged.add(key);
  }

  const operations: PlannedRemoval[] = [];
  const kept: RemovalKept[] = [];
  const lastCopyResourceKeys: string[] = [];

  for (const entry of [...preview.entries].sort((left, right) =>
    compareText(left.resourceKey, right.resourceKey)
  )) {
    const decision = byKey.get(entry.resourceKey);
    if (!decision) {
      throw validationError(`Apply is missing a decision for "${entry.resourceKey}".`);
    }

    const decided = new Map<string, 'remove' | 'keep'>();
    for (const target of decision.locations) {
      const key = placementKey(target.environmentId ?? LOCAL_ENVIRONMENT_ID, target.locationId);
      if (decided.has(key)) {
        throw validationError(
          `Duplicate decision for location "${target.locationId}" on "${target.environmentId ?? LOCAL_ENVIRONMENT_ID}" of "${entry.resourceKey}".`
        );
      }
      decided.set(key, target.action);
    }
    // The same rule propagation applies to destinations: every copy the preview
    // showed comes back explicitly removed or kept, so the response can never be
    // silent about somewhere the user was shown.
    const offered = new Set(
      entry.locations.map((location) => placementKey(location.environmentId, location.locationId))
    );
    const missing = entry.locations
      .filter((location) => !decided.has(placementKey(location.environmentId, location.locationId)))
      .map((location) => `"${location.locationId}" on "${location.environmentId}"`);
    if (missing.length > 0) {
      throw validationError(
        `Apply must decide every location the preview offered for "${entry.resourceKey}"; missing ${missing.join(', ')}.`
      );
    }
    for (const key of decided.keys()) {
      if (!offered.has(key)) {
        throw validationError(
          `Location "${key.split('\u001f')[1]}" was not offered for "${entry.resourceKey}".`
        );
      }
    }

    const removing = new Set<string>();
    for (const location of entry.locations) {
      const action = decided.get(placementKey(location.environmentId, location.locationId));
      if (action !== 'remove') {
        kept.push({
          resourceKey: entry.resourceKey,
          environmentId: location.environmentId,
          locationId: location.locationId,
          reason: location.operation === 'remove' ? 'user-kept' : location.operation,
        });
        continue;
      }
      if (location.operation !== 'remove') {
        throw validationError(
          `"${entry.resourceKey}" cannot be removed from "${location.locationId}" (${location.blockedReason ?? location.operation}).`
        );
      }
      if (location.path === null) {
        throw validationError(
          `The preview has no readable copy of "${entry.resourceKey}" at "${location.locationId}".`
        );
      }
      const definition = getLibraryLocation(location.locationId);
      if (!definition) {
        throw validationError(`Unknown library location: "${location.locationId}".`);
      }
      removing.add(placementKey(location.environmentId, location.locationId));
      operations.push({
        resourceKey: entry.resourceKey,
        environmentId: location.environmentId,
        locationId: location.locationId,
        slug: entry.ref.slug,
        // Layout, not kind: what is on disk at a destination is decided by the
        // location that holds it, and a skill is a tree only where the registry
        // says that location stores trees.
        kind: definition.layout === 'directory-of-dirs' ? 'directory' : 'file',
        expectedPath: location.path,
        // A link into a folder outside its location is offered without a hash.
        expectedContentHash: location.contentHash ?? '',
        lastCopy: false,
      });
    }

    if (removing.size === 0) continue;
    // Against every copy that exists on every machine in scope, not against the
    // rows on screen: a copy surviving on another box is a surviving copy.
    const zeroesResource = entry.instancePlacements.every((placement) =>
      removing.has(placementKey(placement.environmentId, placement.locationId))
    );
    if (!zeroesResource) continue;

    if (!acknowledged.has(entry.resourceKey)) {
      throw new LibraryRequestError(
        422,
        `Removing "${entry.resourceKey}" from every location would leave no copy anywhere. Acknowledge it explicitly to proceed.`,
        ERROR_CODES.LAST_COPY_UNACKNOWLEDGED
      );
    }
    lastCopyResourceKeys.push(entry.resourceKey);
    markLastCopy(operations, entry);
  }

  assertSharingCopiesRemoved(preview, operations);
  operations.sort(
    (left, right) =>
      compareText(left.resourceKey, right.resourceKey) ||
      compareText(left.locationId, right.locationId)
  );
  return { operations, kept, lastCopyResourceKeys };
}

/**
 * Refuses to keep a copy that cannot outlive one of the removals: the response
 * would list it as kept while its file is gone.
 */
function assertSharingCopiesRemoved(
  preview: RemovalPreview,
  operations: readonly PlannedRemoval[]
): void {
  const keyOf = (environmentId: string, copy: { resourceKey: string; locationId: string }) =>
    `${copy.resourceKey}\u001f${placementKey(environmentId, copy.locationId)}`;
  const removed = new Set(operations.map((operation) => keyOf(operation.environmentId, operation)));
  for (const { resourceKey, locations } of preview.entries) {
    for (const { environmentId, locationId, removesWith = [] } of locations) {
      const kept = removesWith.find((copy) => !removed.has(keyOf(environmentId, copy)));
      if (!kept || !removed.has(keyOf(environmentId, { resourceKey, locationId }))) continue;
      throw validationError(
        `Removing "${resourceKey}" from "${locationId}" on "${environmentId}" would also take the copy of "${kept.resourceKey}" at "${kept.locationId}", which is the same file. Remove both or keep both.`
      );
    }
  }
}

/** Flags this entry's planned removals so the response can say which copy was the last. */
function markLastCopy(operations: PlannedRemoval[], entry: RemovalPreviewEntry): void {
  for (const [index, operation] of operations.entries()) {
    if (operation.resourceKey !== entry.resourceKey) continue;
    operations[index] = { ...operation, lastCopy: true };
  }
}

function validationError(message: string): LibraryRequestError {
  return new LibraryRequestError(422, message);
}
