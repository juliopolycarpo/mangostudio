/**
 * Sorts text the same way on every installation, whatever its locale, so output
 * and hashes built from a sorted list compare equal across machines.
 *
 * @example
 * keys.sort(compareText);
 */
export function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
