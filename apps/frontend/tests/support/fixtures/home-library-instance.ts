/** A valid library copy under `/home/u` at one location; `file` is its path inside the location. */
export function homeLibraryInstance(
  locationId: string,
  contentHash: string,
  file = 'frontend-design/SKILL.md'
) {
  return {
    locationId,
    path: `/home/u/${locationId}/${file}`,
    modifiedAtMs: 1,
    format: 'markdown-frontmatter' as const,
    valid: true as const,
    contentHash,
    sizeBytes: 10,
  };
}
