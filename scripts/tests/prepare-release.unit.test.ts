import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { bumpLockstepVersions, releaseNextSteps, setPackageVersion } from '../lib/prepare-release';
import {
  APP_VERSIONED_CRATES,
  collectVersionConsistency,
  LAUNCHER_MANIFEST,
  LOCKSTEP_PACKAGES,
  readPackageVersion,
  WORKSPACE_CARGO_LOCKFILE,
} from '../lib/release-version';
import { readText } from './support/read-text';
import { useScratchDirs } from './support/scratch-dirs';

// Named fake repo: seeds every lockstep manifest into an isolated temp dir so
// the filesystem-backed bump is tested without touching the real workspace.
class TempRepo {
  readonly dir: string;

  constructor() {
    this.dir = makeDir('mango-prepare-');
  }

  writeRaw(relativePath: string, content: string): void {
    const fullPath = join(this.dir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }

  read(relativePath: string): string {
    return readFileSync(join(this.dir, relativePath), 'utf8');
  }

  seedLockstep(version: string): void {
    for (const relativePath of LOCKSTEP_PACKAGES) {
      this.writeRaw(
        relativePath,
        `${JSON.stringify({ name: relativePath, version, private: true }, null, 2)}\n`
      );
    }
    for (const crate of APP_VERSIONED_CRATES) {
      this.writeRaw(
        crate.manifest,
        [
          '[package]',
          `name = "${crate.crateName}"`,
          `version = "${version}"`,
          'edition = "2021"',
          '',
          '[dependencies]',
          'ureq = { version = "3", default-features = false }',
          '',
        ].join('\n')
      );
    }
    const crateLockEntries = APP_VERSIONED_CRATES.flatMap((crate) => [
      '[[package]]',
      `name = "${crate.crateName}"`,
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
        ...crateLockEntries,
        '[[package]]',
        'name = "mango-protocol"',
        'version = "0.2.0"',
        '',
      ].join('\n')
    );
  }
}

let repo: TempRepo;

beforeEach(() => {
  repo = new TempRepo();
});

const makeDir = useScratchDirs();

describe('releaseNextSteps', () => {
  const gitCommands = (text: string): string[] =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('git '));

  test('prints the commands of the release guide, which push the tag alone', () => {
    const guide = readText('docs/reference/releasing.md');
    const section = guide.split('\n## Cutting a release\n')[1]?.split('\n## ')[0] ?? '';

    const printed = gitCommands(releaseNextSteps('0.2.0'));

    expect(printed).toEqual(gitCommands(section));
    expect(printed.at(-1)).toBe('git push origin v0.2.0');
  });

  test('sends the commit through a pull request before the tag', () => {
    const steps = releaseNextSteps('0.2.0');
    expect(steps.indexOf('pull request')).toBeGreaterThan(steps.indexOf('git commit'));
    expect(steps.indexOf('pull request')).toBeLessThan(steps.indexOf('git tag'));
  });
});

describe('setPackageVersion', () => {
  test('rewrites only the top-level version field, preserving formatting', () => {
    const raw = [
      '{',
      '  "name": "@mangostudio/root",',
      '  "version": "0.1.0",',
      '  "scripts": {',
      '    "version": "echo version"',
      '  },',
      '  "devDependencies": { "version": "^1.0.0" }',
      '}',
      '',
    ].join('\n');
    const updated = setPackageVersion(raw, '0.2.0');
    expect(updated).toContain('  "version": "0.2.0",');
    // Same-named script and dependency keys survive untouched, as does layout.
    expect(updated).toContain('"version": "echo version"');
    expect(updated).toContain('"version": "^1.0.0"');
    expect(updated.endsWith('}\n')).toBe(true);
  });

  test('throws when the version field is missing or the JSON is malformed', () => {
    expect(() => setPackageVersion('{ "name": "x" }', '0.2.0')).toThrow(/no "version" field/);
    expect(() => setPackageVersion('{ not json', '0.2.0')).toThrow(/invalid package.json JSON/);
  });

  test('throws when the rewrite would land on the wrong field', () => {
    // A script value identical to the current version collides with the
    // targeted pattern; the round-trip check refuses the ambiguous rewrite.
    const raw = '{ "scripts": { "version": "0.1.0" }, "version": "0.1.0" }';
    expect(() => setPackageVersion(raw, '0.2.0')).toThrow(/did not land on the top-level/);
  });
});

describe('bumpLockstepVersions', () => {
  test('bumps every lockstep manifest to the target version', () => {
    repo.seedLockstep('0.1.0');
    const bumped = bumpLockstepVersions('0.2.0', repo.dir);

    expect(bumped).toEqual([
      ...LOCKSTEP_PACKAGES,
      ...APP_VERSIONED_CRATES.map((crate) => crate.manifest),
      WORKSPACE_CARGO_LOCKFILE,
    ]);
    const result = collectVersionConsistency(repo.dir);
    expect(result.expected).toBe('0.2.0');
    expect(result.mismatches).toHaveLength(0);
    // Dependency pins survive every cargo rewrite, for every crate.
    for (const crate of APP_VERSIONED_CRATES) {
      expect(repo.read(crate.manifest)).toContain('ureq = { version = "3"');
    }
    expect(repo.read(WORKSPACE_CARGO_LOCKFILE)).toContain('name = "flate2"\nversion = "1.1.9"');
    expect(repo.read(WORKSPACE_CARGO_LOCKFILE)).toContain(
      'name = "mango-protocol"\nversion = "0.2.0"'
    );
  });

  test('normalizes a leading v before writing', () => {
    repo.seedLockstep('0.1.0');
    bumpLockstepVersions('v0.2.0', repo.dir);
    expect(collectVersionConsistency(repo.dir).expected).toBe('0.2.0');
  });

  test('a missing manifest fails before any file is written (no partial bump)', () => {
    repo.seedLockstep('0.1.0');
    rmSync(join(repo.dir, 'packages/cli/package.json'));

    expect(() => bumpLockstepVersions('0.2.0', repo.dir)).toThrow(/Cannot read package.json/);
    // Manifests read before the failure are untouched: transform-all happens
    // before write-any.
    expect(readPackageVersion(join(repo.dir, 'package.json'))).toBe('0.1.0');
    expect(readPackageVersion(join(repo.dir, 'apps/api/package.json'))).toBe('0.1.0');
  });

  test('a missing cargo lockfile fails without touching the package manifests', () => {
    repo.seedLockstep('0.1.0');
    rmSync(join(repo.dir, WORKSPACE_CARGO_LOCKFILE));

    expect(() => bumpLockstepVersions('0.2.0', repo.dir)).toThrow(/Cannot read Cargo lockfile/);
    expect(readPackageVersion(join(repo.dir, 'package.json'))).toBe('0.1.0');
    expect(repo.read(LAUNCHER_MANIFEST)).toContain('version = "0.1.0"');
  });
});
