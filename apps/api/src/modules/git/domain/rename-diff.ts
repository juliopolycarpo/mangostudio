/**
 * The rename or copy out of a diff limited to both of its paths. A copied
 * source that was also edited adds a section of its own, which belongs to the
 * source's row and not to this one. Returns the whole diff when Git paired
 * nothing.
 *
 * @example
 * selectRenameSection(await readDiff(['--find-renames', '--', 'old.ts', 'new.ts']));
 */
export function selectRenameSection(diff: string): string {
  // Every line of file content carries a prefix, so neither pattern can match one.
  const sections = diff.split(/^(?=diff --git )/m);
  return sections.find((section) => /^(?:rename|copy) from /m.test(section)) ?? diff;
}
