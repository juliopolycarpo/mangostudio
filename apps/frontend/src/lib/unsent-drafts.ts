/**
 * What a person typed or picked in a form that can leave the screen before it is used:
 * the side panel unmounts its forms, and the virtualized transcript its rows.
 *
 * Memory only. A reload loses these forms anyway, and an answer to an agent may be a
 * secret, so nothing here reaches browser storage. Another account gets a new page
 * (`AccountGate`), which empties it. The composer has its own store, which does persist
 * (`features/chat/lib/composer-draft-store.ts`).
 *
 * A key names everything the draft belongs to (chat and repository, or the tool call), and
 * whoever uses the draft discards it.
 */

import { useCallback, useSyncExternalStore } from 'react';

const drafts = new Map<string, unknown>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readUnsentDraft<T>(key: string): T | undefined {
  return drafts.get(key) as T | undefined;
}

export function keepUnsentDraft<T>(key: string, draft: T): void {
  drafts.set(key, draft);
  notify();
}

export function discardUnsentDraft(key: string): void {
  if (drafts.delete(key)) notify();
}

/**
 * The draft under `key`, or `empty` while there is none, and a way to change some of its
 * fields. It follows the store, so a result that arrives for an earlier mount of the form
 * shows in the one on screen.
 *
 * @param empty Must keep its identity between renders: pass a module constant.
 * @example
 * const [draft, editDraft] = useUnsentDraft(`commit:${chatId}:${root}`, EMPTY_COMMIT);
 */
export function useUnsentDraft<T extends object>(
  key: string,
  empty: T
): readonly [T, (changes: Partial<T>) => void] {
  const draft = useSyncExternalStore(subscribe, () => readUnsentDraft<T>(key) ?? empty);
  const edit = useCallback(
    (changes: Partial<T>) =>
      keepUnsentDraft(key, { ...(readUnsentDraft<T>(key) ?? empty), ...changes }),
    [key, empty]
  );
  return [draft, edit];
}

/** Test seam: the module-level map outlives a component tree. */
export function resetUnsentDraftsForTest(): void {
  drafts.clear();
}
