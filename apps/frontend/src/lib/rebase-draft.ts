import { isRecord } from '@mangostudio/shared/utils/is-record';

/** Structural equality for settings values: JSON-shaped, so no cycles or class instances. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => sameValue(item, right[i]));
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => sameValue(left[key], right[key]));
  }
  return false;
}

/**
 * The fields a user edited: the ones where `draft` differs from `base`, where the edit started.
 * That is all a merging endpoint needs, and it leaves another tab's change to the rest alone.
 *
 * Pass `sent` when a save was open during the edit: a field set back to its `base` value since
 * then differs only from what was sent, and is an edit too.
 */
export function changedFields<T extends object>(base: T, draft: T, sent: T = base): Partial<T> {
  const changed: Partial<T> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(sent), ...Object.keys(draft)]) as Set<
    keyof T
  >;
  for (const key of keys) {
    if (!sameValue(base[key], draft[key]) || !sameValue(sent[key], draft[key])) {
      changed[key] = draft[key];
    }
  }
  return changed;
}

/**
 * Lays the edited fields, as `changedFields` finds them, back over a newer copy of what the user
 * edits. Every other field takes the newer value.
 *
 * @example
 * const next = rebaseDraft(opened, draft, refetched);
 */
export function rebaseDraft<T extends object>(base: T, draft: T, newer: T, sent: T = base): T {
  return { ...newer, ...changedFields(base, draft, sent) };
}
