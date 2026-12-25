import { RUNTIME_ABSENT_HASH } from '@mangostudio/shared/runtime-contract';

import type { FileCheckpointSelect } from '../../../db/types';
import { pathWithAbove } from '../domain/nested-paths';

/**
 * What the turn itself had last left at the path of each row, by row id: a hash,
 * or {@link RUNTIME_ABSENT_HASH}. A row whose path the turn had not touched yet
 * has no entry. Where the row's `beforeHash` is something else, somebody else
 * changed the file in between: the user, a formatter or a shell command.
 *
 * `rows` are one message's, in the order of its mutations.
 */
export function stateLeftBefore(rows: readonly FileCheckpointSelect[]): Map<number, string> {
  const current = new Map<string, string>();
  const above = new Set<string>();
  const leftBefore = new Map<number, string>();
  const leave = (path: string, state: string) => {
    current.set(path, state);
    for (const directory of pathWithAbove(path)) if (directory !== path) above.add(directory);
  };
  for (const { id, path, movedTo, afterHash } of rows) {
    // A path the turn knew as a file had nothing below it then, and one with
    // files below it was a directory.
    const hadNoRoom =
      above.has(path) || pathWithAbove(path).some((directory) => current.has(directory));
    const left = current.get(path) ?? (hadNoRoom ? RUNTIME_ABSENT_HASH : undefined);
    if (left !== undefined) leftBefore.set(id, left);
    const result = afterHash ?? RUNTIME_ABSENT_HASH;
    leave(path, movedTo === null ? result : RUNTIME_ABSENT_HASH);
    if (movedTo !== null) leave(movedTo, result);
  }
  return leftBefore;
}

/**
 * The files whose content somebody else saved between two of the turn's changes
 * and a revert removes. Content the revert puts back anyway is left out; a shell
 * capture taken before a parallel edit also reports that.
 *
 * Rows from before a second change got a row of its own name nothing.
 */
export function pathsChangedByOthers(rows: readonly FileCheckpointSelect[]): string[] {
  const leftBefore = stateLeftBefore(rows);
  const restored = new Map<string, string | null>();
  const changed = new Set<string>();
  for (const { id, path, beforeHash } of rows) {
    if (!restored.has(path)) restored.set(path, leftBefore.has(id) ? null : beforeHash);
    const left = leftBefore.get(id);
    if (left === undefined || beforeHash === null) continue;
    if (beforeHash !== left && beforeHash !== restored.get(path)) changed.add(path);
  }
  return [...changed];
}
