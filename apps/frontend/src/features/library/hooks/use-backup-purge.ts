/**
 * Purging backup sets, tracked per set.
 *
 * Purges on several rows can overlap, and a mutation only describes its latest
 * call. The state is kept per set for the reason given in `use-backup-undo`.
 */

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { purgeBackup } from '../api';
import { libraryKeys } from '../queries';
import { type BackupTarget, backupTargetKey } from './use-backup-undo';

/** A set that was purged has no state: its row leaves the list. */
type BackupPurgeState = 'pending' | 'failed';

export interface BackupPurgeController {
  readonly purge: (target: BackupTarget) => void;
  /** `undefined` until a purge of this set was asked for, and after one worked. */
  readonly stateOf: (target: BackupTarget) => BackupPurgeState | undefined;
}

/**
 * `onSettled` is told which set finished, whether or not the purge worked.
 *
 * @example
 * const { purge, stateOf } = useBackupPurge({ onSettled: closeConfirmationOf });
 */
export function useBackupPurge({
  onSettled,
}: {
  readonly onSettled: (target: BackupTarget) => void;
}): BackupPurgeController {
  const queryClient = useQueryClient();
  const [states, setStates] = useState<ReadonlyMap<string, BackupPurgeState>>(new Map());

  const { mutate } = useMutation({
    mutationFn: (target: BackupTarget) => purgeBackup(target.backupId, target.environmentId),
    onMutate: (target) => {
      setStates((current) => new Map(current).set(backupTargetKey(target), 'pending'));
    },
    // Awaited, so the row stays pending until the list no longer holds it.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: libraryKeys.backups() }),
    onSettled: (_data, error, target) => {
      setStates((current) => {
        const next = new Map(current);
        if (error) next.set(backupTargetKey(target), 'failed');
        else next.delete(backupTargetKey(target));
        return next;
      });
      onSettled(target);
    },
  });

  return {
    purge: useCallback((target: BackupTarget) => mutate(target), [mutate]),
    stateOf: useCallback((target: BackupTarget) => states.get(backupTargetKey(target)), [states]),
  };
}
