/** Operations to run on each machine, in the order the machines are written. */
export type MachineBatches<Operation> = ReadonlyMap<string, readonly Operation[]>;

interface BackupHandle {
  readonly environmentId: string;
  readonly backupId: string;
}

/** What a library write reports back, from one machine or from all of them. */
interface LibraryWriteResult {
  readonly partial: boolean;
  readonly failed: readonly { readonly environmentId: string }[];
  readonly backups: readonly BackupHandle[];
}

interface MachineBatchSteps<Operation, Result> {
  readonly write: (environmentId: string, operations: readonly Operation[]) => Promise<Result>;
  /** The copies this machine's answer says it changed. */
  readonly changedRows: (result: Result) => readonly unknown[];
  /** Stands in for the answer of a machine whose write threw after others had changed. */
  readonly unconfirmed: (
    environmentId: string,
    operations: readonly Operation[],
    error: unknown
  ) => Result;
}

interface MachineBatchRun<Operation, Result extends LibraryWriteResult> {
  /** One answer per machine reached, in write order. */
  readonly results: readonly Result[];
  /** The machines after a failure, which nothing was sent to. */
  readonly notReached: readonly (readonly [string, readonly Operation[]])[];
  readonly partial: boolean;
  readonly backups: Result['backups'][number][];
  /**
   * Only when there is a single set. A cross-machine write has one per machine,
   * and naming one is how a user restores half of what changed believing they
   * restored all of it.
   */
  readonly backupId?: string;
}

/**
 * Runs one write batch per machine, one after another, in the order given.
 *
 * Each machine backs its own files up under its own root and compensates its
 * own writes, so a cross-machine write produces one backup set per machine. A
 * machine that fails stops the rest: carrying on would spread a half-applied
 * change across more hosts and give the user more to undo, not less.
 *
 * A batch that throws is rethrown only while nothing has changed. After that it
 * becomes the caller's `unconfirmed` result, so the finished machines keep their
 * backup handles in the answer.
 *
 * @example
 * const run = await runMachineBatches(batches, {
 *   write: (environmentId, operations) => removeOn(environmentId, operations),
 *   changedRows: (result) => result.removed,
 *   unconfirmed: (environmentId, operations, error) => failedRemoval(environmentId, operations, error),
 * });
 */
export async function runMachineBatches<Operation, Result extends LibraryWriteResult>(
  batches: MachineBatches<Operation>,
  { write, changedRows, unconfirmed }: MachineBatchSteps<Operation, Result>
): Promise<MachineBatchRun<Operation, Result>> {
  const pending = [...batches];
  const results: Result[] = [];
  const backups: Result['backups'][number][] = [];
  let changed = false;
  let partial = false;

  for (const [environmentId, operations] of pending) {
    let result: Result;
    try {
      result = await write(environmentId, operations);
    } catch (error) {
      if (!changed) throw error;
      result = unconfirmed(environmentId, operations, error);
    }
    // A clean compensation only covers *that* machine's own disk: once an
    // earlier machine already landed a backup, a failure here still leaves the
    // write partially done overall.
    const stopped = result.failed.length > 0;
    partial ||= result.partial || (stopped && backups.length > 0);
    changed ||= changedRows(result).length > 0 || result.backups.length > 0;
    results.push(result);
    backups.push(...result.backups);
    if (stopped) break;
  }

  return {
    results,
    notReached: pending.slice(results.length),
    partial,
    backups,
    ...(backups.length === 1 && { backupId: backups[0].backupId }),
  };
}

/** What a finished library write updates on the hub. */
export interface LibraryWriteBookkeeping {
  /** Files the produced backup set in the hub-side listing index. */
  recordBackup(
    userId: string,
    input: {
      readonly environmentId: string;
      readonly backupId: string;
      readonly operation: 'propagation' | 'removal';
      readonly pinned: boolean;
      readonly createdAtMs: number;
    }
  ): Promise<void>;
  /**
   * Drops cached location health for machines this write touched. Location
   * listing shares the probing TTL, so a create or a removal would otherwise
   * keep reporting the pre-write exists/entryCount until that window closes.
   */
  resetCaches(rows: Iterable<{ readonly environmentId: string }>): void;
}

interface LibraryWrite<Result> {
  readonly userId: string;
  readonly operation: 'propagation' | 'removal';
  /** Whether retention must spare the backup sets, because they hold a last copy. */
  readonly pinned: boolean;
  /** Every machine the write may reach. */
  readonly environmentIds: Iterable<string>;
  readonly write: () => Promise<Result>;
  readonly changedRows: (result: Result) => readonly { readonly environmentId: string }[];
}

/**
 * Runs a library write, then drops the caches it made stale and indexes its
 * backup sets, whether it finished, stopped halfway or threw.
 *
 * @example
 * const result = await settleLibraryWrite(
 *   { userId, operation: 'removal', pinned, environmentIds, write, changedRows: (r) => r.removed },
 *   deps
 * );
 */
export async function settleLibraryWrite<Result extends LibraryWriteResult>(
  { userId, operation, pinned, environmentIds, write, changedRows }: LibraryWrite<Result>,
  bookkeeping: LibraryWriteBookkeeping
): Promise<Result> {
  let result: Result;
  try {
    result = await write();
  } catch (error) {
    // A throw is not proof that nothing changed: machines are written one after
    // another, so an earlier one may already differ. Over-invalidating costs one
    // rescan; under-invalidating reports the pre-write matrix as current.
    bookkeeping.resetCaches([...environmentIds].map((environmentId) => ({ environmentId })));
    throw error;
  }
  // Ahead of everything that can throw on its own: once files have changed, the
  // cached location health for those machines is wrong whatever follows.
  // Failed machines count too: one that never confirmed may have changed.
  bookkeeping.resetCaches([...changedRows(result), ...result.failed, ...result.backups]);

  // Indexed even when the write was partial: that is precisely the one whose
  // backup handles the user needs to find again later. A failure to file a row
  // must not turn a completed write into a reported failure.
  for (const { environmentId, backupId } of result.backups) {
    await bookkeeping
      .recordBackup(userId, { environmentId, backupId, operation, pinned, createdAtMs: Date.now() })
      .catch((error: unknown) => {
        console.error(`[library] Could not index the backup set for this ${operation}:`, error);
      });
  }
  return result;
}
