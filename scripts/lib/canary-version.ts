// Outside release-version.ts because the release verifier loads that module from a fixed
// list of files (`Load the release verifier` in release.yml), without script-guards.ts.

import { canarySuffix, isValidSemver, normalizeVersion } from './release-version';
import { isCommitSha } from './script-guards';

/**
 * Whether `version` is the one spelling of a canary built from `sha`, a full
 * lowercase commit SHA: valid semver without a `v`, ending as
 * `canaryReleaseVersion` ends it. Takes unchecked input and never throws.
 * // Usage: isCanaryVersionOf('0.1.0-canary.1234abc', sha) -> true
 */
export function isCanaryVersionOf(version: unknown, sha: unknown): boolean {
  return (
    isCommitSha(sha) &&
    typeof version === 'string' &&
    isValidSemver(version) &&
    normalizeVersion(version) === version &&
    version.endsWith(canarySuffix(sha))
  );
}

/**
 * The leading digits of the source SHA that a canary version names, or null when
 * `version` is not the canonical spelling of a canary. An all-digit prefix that
 * starts with a zero carries a `g`, which is not part of the SHA.
 * // Usage: canarySourcePrefix('0.1.0-canary.1234abc') -> '1234abc'
 */
export function canarySourcePrefix(version: string): string | null {
  const [, root, identifier] = /^(.+)-canary\.(g0\d{6}|[0-9a-f]{7})$/.exec(version) ?? [];
  if (!root || !identifier) return null;
  const canonical = [version, root].every(
    (part) => isValidSemver(part) && normalizeVersion(part) === part
  );
  if (!canonical) return null;
  return identifier.startsWith('g') ? identifier.slice(1) : identifier;
}
