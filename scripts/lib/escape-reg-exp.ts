/**
 * Escapes the characters a regular expression gives a meaning, so `text` can go
 * into a pattern literally. `RegExp.escape` does this too, but the configured
 * `lib` does not declare it yet.
 *
 * @example
 * new RegExp(`${escapeRegExp('1.2.3')}$`).test('v1.2.3'); // true
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
