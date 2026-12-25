/**
 * Derives a lowercase, dash-separated id from a name, so the common case of a form needs one
 * field, not two. Empty when the name has no letter or digit such an id can hold.
 *
 * @example suggestSlug('Memória local', 64); // 'memoria-local'
 */
export function suggestSlug(name: string, maxLength: number): string {
  return (
    name
      // An accented letter becomes its base letter and a mark of its own, which is dropped.
      .normalize('NFKD')
      .replace(/\p{Mark}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, maxLength)
      // The cut can land just after an internal dash, and a trailing one fails
      // the pattern — leaving submit disabled over an id the user never typed.
      .replace(/-+$/, '')
  );
}
