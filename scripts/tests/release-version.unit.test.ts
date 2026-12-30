import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isCanaryVersionOf } from '../lib/canary-version';
import {
  APP_VERSIONED_CRATES,
  assertVersionsInLockstep,
  canaryCargoVersion,
  canaryReleaseVersion,
  collectVersionConsistency,
  isValidSemver,
  LAUNCHER_CRATE,
  LAUNCHER_MANIFEST,
  LOCKSTEP_PACKAGES,
  normalizeVersion,
  readCargoLockVersion,
  readCargoManifestVersion,
  readPackageVersion,
  resolveReleaseVersion,
  rootReleaseVersion,
  RUNTIME_CRATE,
  RUNTIME_MANIFEST,
  WORKSPACE_CARGO_LOCKFILE,
} from '../lib/release-version';
import { useScratchDirs } from './support/scratch-dirs';

// Named fake repo: writes package.json fixtures into an isolated temp dir so the
// filesystem-backed resolver is tested without touching the real workspace.
class TempRepo {
  readonly dir: string;

  constructor() {
    this.dir = makeDir('mango-version-');
  }

  writePackage(relativePath: string, version: string | null): void {
    const manifest = version === null ? { name: relativePath } : { name: relativePath, version };
    this.writeRaw(relativePath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  writeRaw(relativePath: string, content: string): void {
    const fullPath = join(this.dir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }

  // Defaults to the launcher, this fixture's original and most-used subject;
  // pass `manifest`/`crateName` to target a different `APP_VERSIONED_CRATES`
  // entry.
  writeCargoManifest(
    version: string,
    manifest: string = LAUNCHER_MANIFEST,
    crateName: string = LAUNCHER_CRATE
  ): void {
    this.writeRaw(
      manifest,
      [
        '[package]',
        `name = "${crateName}"`,
        `version = "${version}"`,
        'edition = "2021"',
        '',
        '[dependencies]',
        'ureq = { version = "3", default-features = false }',
        '',
      ].join('\n')
    );
  }

  // Rewrites the whole lockfile from `entries`, one `[[package]]` per crate
  // plus a fixed `flate2` dependency — defaults to just the launcher, at
  // `version`, for call sites that only care about that one crate.
  writeCargoLock(
    entries: readonly { crateName: string; version: string }[] = [
      { crateName: LAUNCHER_CRATE, version: '0.0.0' },
    ]
  ): void {
    const packages = entries.flatMap(({ crateName, version }) => [
      '[[package]]',
      `name = "${crateName}"`,
      `version = "${version}"`,
      'dependencies = ["flate2"]',
      '',
    ]);
    this.writeRaw(
      WORKSPACE_CARGO_LOCKFILE,
      [
        'version = 4',
        '',
        '[[package]]',
        'name = "flate2"',
        'version = "1.1.9"',
        '',
        ...packages,
      ].join('\n')
    );
  }

  seedLockstep(version: string): void {
    for (const relativePath of LOCKSTEP_PACKAGES) {
      this.writePackage(relativePath, version);
    }
    for (const crate of APP_VERSIONED_CRATES) {
      this.writeCargoManifest(version, crate.manifest, crate.crateName);
    }
    this.writeCargoLock(
      APP_VERSIONED_CRATES.map((crate) => ({ crateName: crate.crateName, version }))
    );
  }
}

let repo: TempRepo;

beforeEach(() => {
  repo = new TempRepo();
});

const makeDir = useScratchDirs();

describe('normalizeVersion', () => {
  test('strips a single leading v and surrounding whitespace', () => {
    expect(normalizeVersion('v1.2.3')).toBe('1.2.3');
    expect(normalizeVersion('  1.2.3  ')).toBe('1.2.3');
    expect(normalizeVersion('1.2.3')).toBe('1.2.3');
  });
});

describe('isValidSemver', () => {
  test('accepts release, prefixed, and prerelease versions', () => {
    expect(isValidSemver('1.2.3')).toBe(true);
    expect(isValidSemver('v1.2.3')).toBe(true);
    expect(isValidSemver('1.2.3-rc.1')).toBe(true);
    expect(isValidSemver('1.0.0-alpha+001')).toBe(true);
  });

  test('rejects malformed versions', () => {
    expect(isValidSemver('')).toBe(false);
    expect(isValidSemver('1.2')).toBe(false);
    expect(isValidSemver('1.2.3.4')).toBe(false);
    expect(isValidSemver('01.2.3')).toBe(false);
    expect(isValidSemver('abc')).toBe(false);
  });
});

describe('readPackageVersion', () => {
  test('returns the version field', () => {
    repo.writePackage('package.json', '1.4.0');
    expect(readPackageVersion(join(repo.dir, 'package.json'))).toBe('1.4.0');
  });

  test('throws when the version field is missing', () => {
    repo.writePackage('package.json', null);
    expect(() => readPackageVersion(join(repo.dir, 'package.json'))).toThrow(/Missing "version"/);
  });

  test('throws when the file is missing', () => {
    expect(() => readPackageVersion(join(repo.dir, 'package.json'))).toThrow(/Cannot read/);
  });

  test('throws on malformed JSON', () => {
    repo.writeRaw('package.json', '{ not json');
    expect(() => readPackageVersion(join(repo.dir, 'package.json'))).toThrow(/Invalid JSON/);
  });
});

describe('rootReleaseVersion', () => {
  test('reads and normalizes the root version', () => {
    repo.writePackage('package.json', '2.0.0');
    expect(rootReleaseVersion(repo.dir)).toBe('2.0.0');
  });

  test('throws when the root version is not semver', () => {
    repo.writePackage('package.json', 'not-semver');
    expect(() => rootReleaseVersion(repo.dir)).toThrow(/Invalid release version/);
  });
});

describe('resolveReleaseVersion', () => {
  test('uses the env override and strips a leading v', () => {
    // No root package.json on disk proves the override path never reads it.
    expect(resolveReleaseVersion({ envVersion: 'v3.1.4', rootDir: repo.dir })).toBe('3.1.4');
  });

  test('falls back to the root version when the override is empty', () => {
    repo.writePackage('package.json', '0.5.0');
    expect(resolveReleaseVersion({ envVersion: '', rootDir: repo.dir })).toBe('0.5.0');
  });

  test('throws on an invalid env override', () => {
    expect(() => resolveReleaseVersion({ envVersion: 'nope', rootDir: repo.dir })).toThrow(
      /Invalid release version "nope" from VERSION/
    );
  });

  test('throws on an invalid root version when no override is set', () => {
    repo.writePackage('package.json', '1.2');
    expect(() => resolveReleaseVersion({ envVersion: '', rootDir: repo.dir })).toThrow(
      /Invalid release version/
    );
  });
});

describe('readCargoManifestVersion', () => {
  test('reads the launcher manifest and shared root lockfile', () => {
    expect(LAUNCHER_MANIFEST).toBe('crates/mangostudio-launcher/Cargo.toml');
    expect(WORKSPACE_CARGO_LOCKFILE).toBe('Cargo.lock');
  });

  test('APP_VERSIONED_CRATES names every crate whose version tracks the app release', () => {
    expect(APP_VERSIONED_CRATES).toEqual([
      { manifest: LAUNCHER_MANIFEST, crateName: LAUNCHER_CRATE },
      { manifest: RUNTIME_MANIFEST, crateName: RUNTIME_CRATE },
    ]);
  });

  test('returns the [package] version, not dependency versions', () => {
    repo.writeCargoManifest('1.4.0');
    expect(readCargoManifestVersion(join(repo.dir, LAUNCHER_MANIFEST))).toBe('1.4.0');
  });

  test('throws when no [package] section carries a version', () => {
    repo.writeRaw(LAUNCHER_MANIFEST, '[dependencies]\nureq = "3"\nversion = "9.9.9"\n');
    expect(() => readCargoManifestVersion(join(repo.dir, LAUNCHER_MANIFEST))).toThrow(
      /Missing "version" in \[package\]/
    );
  });

  test('throws when the manifest file is missing', () => {
    expect(() => readCargoManifestVersion(join(repo.dir, LAUNCHER_MANIFEST))).toThrow(
      /Cannot read Cargo manifest/
    );
  });
});

describe('readCargoLockVersion', () => {
  test('returns the version of the named crate among other packages', () => {
    repo.writeCargoLock([{ crateName: 'mangostudio', version: '1.4.0' }]);
    expect(readCargoLockVersion(join(repo.dir, WORKSPACE_CARGO_LOCKFILE), 'mangostudio')).toBe(
      '1.4.0'
    );
  });

  test('throws when the crate is not listed', () => {
    repo.writeCargoLock([{ crateName: 'mangostudio', version: '1.4.0' }]);
    expect(() => readCargoLockVersion(join(repo.dir, WORKSPACE_CARGO_LOCKFILE), 'missing')).toThrow(
      /does not list missing/
    );
  });

  test('throws when the lockfile is missing', () => {
    expect(() =>
      readCargoLockVersion(join(repo.dir, WORKSPACE_CARGO_LOCKFILE), 'mangostudio')
    ).toThrow(/Cannot read Cargo lockfile/);
  });
});

describe('canaryReleaseVersion', () => {
  test('appends a 7-char short sha as a prerelease identifier on the root version', () => {
    repo.writePackage('package.json', '0.1.0');
    expect(canaryReleaseVersion('1234abcdef0', repo.dir)).toBe('0.1.0-canary.1234abc');
  });

  test('guards an all-digit, leading-zero short sha (illegal semver numeric id)', () => {
    repo.writePackage('package.json', '0.1.0');
    const version = canaryReleaseVersion('0123456789abcdef', repo.dir);
    expect(version).toBe('0.1.0-canary.g0123456');
    expect(isValidSemver(version)).toBe(true);
  });

  test('leaves an alphanumeric leading-zero short sha unprefixed', () => {
    repo.writePackage('package.json', '0.1.0');
    expect(canaryReleaseVersion('0a3f1b2c', repo.dir)).toBe('0.1.0-canary.0a3f1b2');
  });

  test('rejects a sha that is not at least 7 hex characters', () => {
    repo.writePackage('package.json', '0.1.0');
    expect(() => canaryReleaseVersion('zzz', repo.dir)).toThrow(/Invalid commit sha/);
  });
});

describe('isCanaryVersionOf', () => {
  const sha = '1234abc'.padEnd(40, '0');
  const digits = '0123456'.padEnd(40, 'a');

  test('accepts what canaryReleaseVersion builds for the commit', () => {
    repo.writePackage('package.json', '0.1.0');
    for (const commit of [sha, digits, '0a3f1b2'.padEnd(40, 'c')])
      expect(isCanaryVersionOf(canaryReleaseVersion(commit, repo.dir), commit), commit).toBe(true);
  });

  test.each([
    ['another commit', '0.1.0-canary.1234abd', sha],
    ['a leading v', 'v0.1.0-canary.1234abc', sha],
    ['surrounding whitespace', ' 0.1.0-canary.1234abc', sha],
    ['a stable version', '0.1.0', sha],
    ['a missing g before a numeric identifier', '0.1.0-canary.0123456', digits],
    ['a g that the identifier does not need', '0.1.0-canary.g1234abc', sha],
    ['a root that is not semver', '1-canary.1234abc', sha],
    ['an abbreviated commit', '0.1.0-canary.1234abc', '1234abc'],
    ['an uppercase commit', '0.1.0-canary.1234abc', sha.toUpperCase()],
    ['a version that is not a string', 1, sha],
    ['a commit that is not a string', '0.1.0-canary.1234abc', undefined],
  ])('refuses %s', (_name, version, commit) => {
    expect(isCanaryVersionOf(version, commit)).toBe(false);
  });
});

describe('canaryCargoVersion', () => {
  test('uses a fixed canary prerelease for the root version', () => {
    repo.writePackage('package.json', '0.1.0');
    expect(canaryCargoVersion(repo.dir)).toBe('0.1.0-canary');
  });
});

describe('collectVersionConsistency', () => {
  test('reports no mismatches when every package agrees', () => {
    repo.seedLockstep('0.1.0');
    const result = collectVersionConsistency(repo.dir);
    expect(result.expected).toBe('0.1.0');
    expect(result.entries).toHaveLength(LOCKSTEP_PACKAGES.length + APP_VERSIONED_CRATES.length * 2);
    expect(result.mismatches).toHaveLength(0);
  });

  test('reports packages that diverge from the root version', () => {
    repo.seedLockstep('0.1.0');
    repo.writePackage('apps/api/package.json', '0.2.0');
    const result = collectVersionConsistency(repo.dir);
    expect(result.mismatches).toEqual([{ path: 'apps/api/package.json', version: '0.2.0' }]);
  });

  test('reports a drifted Cargo.toml', () => {
    repo.seedLockstep('0.1.0');
    repo.writeCargoManifest('0.2.0');
    const result = collectVersionConsistency(repo.dir);
    expect(result.mismatches).toEqual([{ path: LAUNCHER_MANIFEST, version: '0.2.0' }]);
  });

  test('reports a drifted Cargo.toml for every app-versioned crate, not only the launcher', () => {
    for (const crate of APP_VERSIONED_CRATES) {
      repo.seedLockstep('0.1.0');
      repo.writeCargoManifest('0.2.0', crate.manifest, crate.crateName);
      const result = collectVersionConsistency(repo.dir);
      expect(result.mismatches).toEqual([{ path: crate.manifest, version: '0.2.0' }]);
    }
  });

  test('reports a Cargo.lock that missed the version bump, naming the launcher specifically', () => {
    repo.seedLockstep('0.2.0');
    repo.writeCargoLock([
      { crateName: LAUNCHER_CRATE, version: '0.1.0' },
      { crateName: RUNTIME_CRATE, version: '0.2.0' },
    ]);
    const result = collectVersionConsistency(repo.dir);
    expect(result.mismatches).toEqual([
      { path: `${WORKSPACE_CARGO_LOCKFILE} (${LAUNCHER_CRATE})`, version: '0.1.0' },
    ]);
  });

  test('reports a Cargo.lock that missed the version bump, naming the dispatcher specifically', () => {
    // The sibling of the launcher case above: with two crates sharing one
    // Cargo.lock, a report that only said "Cargo.lock" could not tell an
    // operator which crate's entry drifted. Each crate's own lock entry
    // needs its own label for exactly this reason.
    repo.seedLockstep('0.2.0');
    repo.writeCargoLock([
      { crateName: LAUNCHER_CRATE, version: '0.2.0' },
      { crateName: RUNTIME_CRATE, version: '0.1.0' },
    ]);
    const result = collectVersionConsistency(repo.dir);
    expect(result.mismatches).toEqual([
      { path: `${WORKSPACE_CARGO_LOCKFILE} (${RUNTIME_CRATE})`, version: '0.1.0' },
    ]);
  });
});

describe('assertVersionsInLockstep', () => {
  test('returns the report when versions are consistent', () => {
    repo.seedLockstep('1.0.0');
    expect(assertVersionsInLockstep(repo.dir).expected).toBe('1.0.0');
  });

  test('throws listing the drifted packages', () => {
    repo.seedLockstep('1.0.0');
    repo.writePackage('packages/cli/package.json', '1.1.0');
    expect(() => assertVersionsInLockstep(repo.dir)).toThrow(/packages\/cli\/package.json: 1.1.0/);
  });

  test('throws when the root version is not semver', () => {
    repo.seedLockstep('not-semver');
    expect(() => assertVersionsInLockstep(repo.dir)).toThrow(/Invalid release version/);
  });
});
