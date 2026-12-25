/**
 * The release identity of a runtime. Every channel publishes under its exact
 * version: the tag is `v<version>` and the assets carry `<version>`, canary sha
 * included. Every release is immutable, so a version names one build's bytes and
 * nothing else ever answers for it.
 */

/**
 * The sha identifier is optionally `g`-prefixed: a short sha that is all digits
 * with a leading zero is an illegal semver numeric identifier, so the release
 * scripts write it git-describe style. Missing that spelling would resolve the
 * build onto a stable tag that was never published.
 */
const CANARY_VERSION = /^\d+\.\d+\.\d+-canary(?:\.g?[a-f0-9]{7,40})?$/;

/**
 * The channel a release version belongs to; an unknown pre-release is stable.
 * @example releaseChannelOf('0.1.1-canary.abc1234'); // 'canary'
 */
export function releaseChannelOf(version: string): 'stable' | 'canary' {
  return CANARY_VERSION.test(version) ? 'canary' : 'stable';
}

/**
 * Mirrors `releaseRawRuntimeBinaryFileName` for a release platform id. Windows
 * keeps the `.exe` the release writes: an extensionless name asks a release for
 * an asset it never published.
 * @example runtimeAssetName('1.2.3', 'linux-x64'); // 'mangostudio-runtime-1.2.3-linux-x64'
 */
export function runtimeAssetName(version: string, platformId: string): string {
  const suffix = platformId.startsWith('windows-') ? '.exe' : '';
  return `mangostudio-runtime-${version}-${platformId}${suffix}`;
}
