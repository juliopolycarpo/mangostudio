/**
 * Undoing backup sets, tracked per set.
 *
 * One apply or removal that spanned machines leaves one set on each, and the
 * user can undo them together. A mutation only describes its latest call, so
 * reading its result, error or pending state would lose the first machine's
 * answer as soon as the second one was clicked. The callbacks passed to
 * `mutate()` have the same limit; the ones given to `useMutation` run for every
 * call, which is why the state is written there.
 */

import type { PropagationUndo } from '@mangostudio/shared/library';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';

import { undoPropagation } from '../api';
import { libraryKeys } from '../queries';

/** One set on one machine. Backup ids are minted per store, so neither half identifies a set. */
export interface BackupTarget {
  readonly environmentId: string;
  readonly backupId: string;
}

export type BackupUndoState =
  | { readonly status: 'pending' }
  | { readonly status: 'failed' }
  | { readonly status: 'done'; readonly result: PropagationUndo };

export interface BackupUndoController {
  /** Some set's undo has not answered yet. */
  readonly isPending: boolean;
  readonly undo: (target: BackupTarget) => void;
  /** `undefined` until an undo of this set was asked for. */
  readonly stateOf: (target: BackupTarget) => BackupUndoState | undefined;
}

export function backupTargetKey({ environmentId, backupId }: BackupTarget): string {
  return `${environmentId}\u001f${backupId}`;
}

export function useBackupUndo(): BackupUndoController {
  const queryClient = useQueryClient();
  const [states, setStates] = useState<ReadonlyMap<string, BackupUndoState>>(new Map());

  const { mutate } = useMutation({
    mutationFn: (target: BackupTarget) => undoPropagation(target.backupId, target.environmentId),
    onMutate: (target) => {
      setStates((current) => new Map(current).set(backupTargetKey(target), { status: 'pending' }));
    },
    onSuccess: (result, target) => {
      setStates((current) => {
        const next = new Map(current);
        next.delete(backupTargetKey(target));
        // Filed under the set the response names, not the one clicked: a result
        // reported against the wrong set is worse than none at all.
        return next.set(backupTargetKey(result), { status: 'done', result });
      });
    },
    onError: (_error, target) => {
      setStates((current) => new Map(current).set(backupTargetKey(target), { status: 'failed' }));
    },
    // Resources are back on disk or gone from it, so the matrix is out of date,
    // and each set's size and pinning can move with it. An undo that failed can
    // have done part of that before it stopped.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: libraryKeys.all });
    },
  });

  return {
    isPending: [...states.values()].some((state) => state.status === 'pending'),
    undo: useCallback((target: BackupTarget) => mutate(target), [mutate]),
    stateOf: useCallback((target: BackupTarget) => states.get(backupTargetKey(target)), [states]),
  };
}
