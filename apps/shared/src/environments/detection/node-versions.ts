const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Live metadata only refreshes latest patches, so it may stand in for the
 * runtime's bundled schedule while it is itself recent. A stale live cache must
 * not keep an equally stale bundled schedule alive, hence a far tighter bound
 * than the bundled one.
 */
export const NODE_RELEASE_LIVE_DATA_STALE_AFTER_MS = 14 * DAY_MS;

interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/**
 * A bare version string, fully anchored: a release-index entry with trailing
 * anything is not a version to compare against.
 */
export function parseExactNodeVersion(value: string): SemVer | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function normalizeNodeVersion(value: string): string | null {
  const version = parseExactNodeVersion(value);
  return version ? `${version.major}.${version.minor}.${version.patch}` : null;
}

/**
 * The newest version of each major in a Node release index
 * (nodejs.org/dist/index.json). Rows without an exact version are skipped, so
 * the map may be empty; `null` means the index is not an array.
 *
 * // Usage: latestNodeVersionsByMajor([{ version: 'v24.18.0' }]) // Map { 24 => '24.18.0' }
 */
export function latestNodeVersionsByMajor(index: unknown): ReadonlyMap<number, string> | null {
  if (!Array.isArray(index)) return null;

  const latest = new Map<number, SemVer>();
  for (const row of index as readonly unknown[]) {
    if (!row || typeof row !== 'object' || !('version' in row)) continue;
    const version = typeof row.version === 'string' ? parseExactNodeVersion(row.version) : null;
    if (!version) continue;

    const previous = latest.get(version.major);
    if (
      !previous ||
      version.minor > previous.minor ||
      (version.minor === previous.minor && version.patch > previous.patch)
    ) {
      latest.set(version.major, version);
    }
  }
  return new Map(
    [...latest].map(([major, { minor, patch }]) => [major, `${major}.${minor}.${patch}`])
  );
}
