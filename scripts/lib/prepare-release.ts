// Lockstep version bump used by scripts/release/prepare-release.ts. Rewrites
// every manifest release-version.ts checks (workspace package.json files plus
// every APP_VERSIONED_CRATES manifest and its entry in the shared Cargo.lock)
// in two phases — transform everything, then write — so a bad manifest fails
// before any file changes and a partial bump is impossible.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { setCargoLockVersion, setCargoManifestVersion } from './cargo-version';
import { ROOT_DIR } from './config';
import { escapeRegExp } from './escape-reg-exp';
import {
  APP_VERSIONED_CRATES,
  LOCKSTEP_PACKAGES,
  normalizeVersion,
  readCargoLockVersion,
  readCargoManifestVersion,
  readPackageVersion,
  WORKSPACE_CARGO_LOCKFILE,
} from './release-version';

/** What is left to do by hand once the release is staged: the steps of "Cutting a
 * release" in docs/reference/releasing.md. The commit goes through a PR, because
 * the release workflow refuses a tag on a commit without a green CI run on main.
 * // Usage: releaseNextSteps('0.2.0') */
export function releaseNextSteps(version: string): string {
  return `  git add -A && git commit -s -S -m "chore(release): v${version}"
Land that commit on main through a pull request and wait for CI on main to go green. Then, on the landed commit:
  git tag -s v${version} -m "v${version}"
  git push origin v${version}`;
}

/** Rewrite the top-level `version` field of a package.json source string,
 * preserving the file's formatting. Targets the exact current value (read via
 * JSON.parse) so a script or dependency key named "version" is never touched,
 * and round-trips the result to prove the right field changed.
 * // Usage: setPackageVersion(raw, '0.2.0') */
export function setPackageVersion(raw: string, version: string): string {
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(raw) as { version?: unknown };
  } catch (cause) {
    throw new Error('Cannot bump version: invalid package.json JSON', { cause });
  }
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('Cannot bump version: package.json has no "version" field');
  }

  const field = new RegExp(`("version"\\s*:\\s*")${escapeRegExp(parsed.version)}(")`);
  const updated = raw.replace(field, `$1${version}$2`);
  const roundTrip = JSON.parse(updated) as { version?: unknown };
  if (roundTrip.version !== version) {
    throw new Error(
      `Cannot bump version: rewriting "${parsed.version}" -> "${version}" did not land on the top-level "version" field`
    );
  }
  return updated;
}

/** Bump every lockstep manifest (root + workspace package.json files, every
 * `APP_VERSIONED_CRATES` entry's Cargo.toml, and each one's entry in the
 * shared Cargo.lock) to `version`. Returns the repo-relative paths written,
 * in write order.
 * // Usage: bumpLockstepVersions('0.2.0') */
export function bumpLockstepVersions(
  version: string,
  rootDir: string = ROOT_DIR
): readonly string[] {
  const target = normalizeVersion(version);

  const writes = LOCKSTEP_PACKAGES.map((relativePath) => {
    const path = join(rootDir, relativePath);
    // Surfaces missing/malformed manifests with release-version.ts's messages
    // before setPackageVersion transforms the raw source.
    readPackageVersion(path);
    return { relativePath, path, content: setPackageVersion(readFileSync(path, 'utf8'), target) };
  });

  const lockPath = join(rootDir, WORKSPACE_CARGO_LOCKFILE);
  let lockContent: string;
  try {
    lockContent = readFileSync(lockPath, 'utf8');
  } catch (cause) {
    throw new Error(`Cannot read Cargo lockfile at ${lockPath}`, { cause });
  }
  for (const crate of APP_VERSIONED_CRATES) {
    const manifestPath = join(rootDir, crate.manifest);
    // The release-version readers surface a missing file, section, or lock
    // entry with their established messages before the stampers transform
    // the raw source.
    readCargoManifestVersion(manifestPath);
    readCargoLockVersion(lockPath, crate.crateName);
    writes.push({
      relativePath: crate.manifest,
      path: manifestPath,
      content: setCargoManifestVersion(readFileSync(manifestPath, 'utf8'), target),
    });
    lockContent = setCargoLockVersion(lockContent, crate.crateName, target);
  }
  writes.push({ relativePath: WORKSPACE_CARGO_LOCKFILE, path: lockPath, content: lockContent });

  for (const write of writes) {
    writeFileSync(write.path, write.content);
  }
  return writes.map((write) => write.relativePath);
}
