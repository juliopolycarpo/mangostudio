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
