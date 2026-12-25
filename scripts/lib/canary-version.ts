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
