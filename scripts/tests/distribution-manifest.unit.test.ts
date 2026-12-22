import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertSafeDistributionArchiveEntries,
  createDistributionManifest,
  distributionArtifactName,
  parseDistributionManifest,
  parseRuntimeProfile,
  releasedBunRuntimes,
  type RuntimeProfile,
  validateDistributionManifest,
} from '../lib/distribution-manifest';
import { ALL_BINARY_TARGETS, releaseArchiveFileName } from '../lib/release-targets';

let tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { force: true, recursive: true });
  tempDirs = [];
});

function fixture(runtimeProfile: RuntimeProfile = 'shipping'): {
  rootDir: string;
  manifest: ReturnType<typeof createDistributionManifest>;
} {
  const rootDir = mkdtempSync(join(tmpdir(), 'mango-distribution-'));
  tempDirs.push(rootDir);
  mkdirSync(join(rootDir, '.mango', 'out'), { recursive: true });
  writeFileSync(join(rootDir, '.mango', 'out', 'README.md'), 'readme');
  mkdirSync(join(rootDir, 'release-assets'), { recursive: true });
  mkdirSync(join(rootDir, 'dist-npm', 'cli'), { recursive: true });
  writeFileSync(join(rootDir, 'release-assets', 'SHA256SUMS'), 'checksums');
  writeFileSync(join(rootDir, 'release-assets', 'frontend.tar.gz'), 'frontend');
  writeFileSync(join(rootDir, 'dist-npm', 'cli', 'package.json'), '{}');

  for (const target of ALL_BINARY_TARGETS) {
    const targetDir = join(rootDir, '.mango', 'out', target.arch);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, target.name), target.arch);
    writeFileSync(
      join(rootDir, 'release-assets', releaseArchiveFileName('1.2.3', target)),
      `archive-${target.arch}`
    );
  }

  return {
    rootDir,
    manifest: createDistributionManifest({
      rootDir,
      sourceSha: 'ABCDEF0123456789',
      dirty: false,
      packageVersion: '1.2.3',
      channel: 'test',
      bunVersion: '1.4.0',
      bunRevision: '32e87032b98b46d9c3c1d082c58cb390abf35e33',
      runtimeProfile,
      hubCompilers: {
        'linux-x64': {
          mode: 'native',
          version: '1.4.4',
          revision: 'b'.repeat(40),
          sha256: 'c'.repeat(64),
        },
        'darwin-arm64': {
          mode: 'bytecode',
          version: '1.4.4',
          revision: 'd'.repeat(40),
          sha256: 'e'.repeat(64),
        },
      },
      bunRuntimes: {
        'linux-x64': {
          source: 'host',
          revision: '32e87032b98b46d9c3c1d082c58cb390abf35e33',
          sha256: null,
          tagAdvanced: false,
        },
        'darwin-arm64': {
          source: 'channel',
          revision: null,
          sha256: 'a'.repeat(64),
          tagAdvanced: true,
        },
      },
    }),
  };
}

describe('releasedBunRuntimes', () => {
  test('credits every release target to the revision it is given', () => {
    const revision = 'f'.repeat(40);
    const runtimes = releasedBunRuntimes(revision);

    expect(Object.keys(runtimes).sort()).toEqual(
      ALL_BINARY_TARGETS.map((target) => target.arch).sort()
    );
    for (const [id, runtime] of Object.entries(runtimes)) {
      expect(runtime, id).toEqual({
        source: 'host',
        revision,
        sha256: null,
        tagAdvanced: false,
      });
    }
  });
});

describe('distribution manifest', () => {
  test('rejects traversal and absolute bundle entries before extraction', () => {
    expect(() =>
      assertSafeDistributionArchiveEntries([
        'distribution-manifest.json',
        '.mango/out/linux-x64/mangostudio',
      ])
    ).not.toThrow();
    for (const entry of ['../outside', 'nested/../../outside', '/etc/passwd', 'C:\\outside']) {
      expect(() => assertSafeDistributionArchiveEntries([entry])).toThrow(/Unsafe distribution/);
    }
  });

  test('is deterministically ordered and records build and package mappings', () => {
    const { manifest } = fixture();

    expect(manifest.sourceSha).toBe('abcdef0123456789');
    expect(manifest.targets).toHaveLength(ALL_BINARY_TARGETS.length);
    expect(manifest.files.map((file) => file.path)).toEqual(
      [...manifest.files.map((file) => file.path)].sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0
      )
    );
    expect(manifest.targets.find((target) => target.id === 'linux-x64')?.npmPackage).toEqual({
      name: '@mangostudio/cli-linux-x64',
      directory: 'dist-npm/linux-x64',
    });
    expect(
      manifest.targets.find((target) => target.id === 'linux-x64-musl')?.npmPackage
    ).toBeNull();
  });

  test('promises the same archive layout the release archives actually contain', () => {
    const { manifest } = fixture();

    // extract-target.ts asserts the extracted members equal this list exactly,
    // so a binary that ships without being named here fails every smoke job.
    expect(manifest.targets.find((target) => target.id === 'linux-x64')?.archiveMembers).toEqual([
      'mangostudio',
      'mangostudio-runtime',
      'README.md',
    ]);
    expect(manifest.targets.find((target) => target.id === 'windows-x64')?.archiveMembers).toEqual([
      'mangostudio.exe',
      'mangostudio-runtime.exe',
      'README.md',
    ]);
  });

  // Every target promises the same three members, so this is asserted across
  // two targets rather than one — a per-arch member list is exactly the drift
  // an archive-member manifest exists to catch.
  test('promises the same archive members on every target', () => {
    const { manifest } = fixture();

    for (const id of ['linux-x64', 'linux-arm64']) {
      expect(manifest.targets.find((target) => target.id === id)?.archiveMembers).toEqual([
        'mangostudio',
        'mangostudio-runtime',
        'README.md',
      ]);
    }
  });

  test('rejects duplicate target and file identities', () => {
    const { manifest } = fixture();
    const duplicateTarget = { ...manifest, targets: [...manifest.targets, manifest.targets[0]] };
    const duplicateFile = { ...manifest, files: [...manifest.files, manifest.files[0]] };

    expect(() => parseDistributionManifest(JSON.stringify(duplicateTarget))).toThrow(
      /Duplicate distribution target identity/
    );
    expect(() => parseDistributionManifest(JSON.stringify(duplicateFile))).toThrow(
      /Duplicate distribution file identity/
    );
  });

  test('rejects a manifest missing the Bun revision that ran the build', () => {
    const { manifest } = fixture();
    const { bunRevision: _omitted, ...withoutField } = manifest;

    expect(() => parseDistributionManifest(JSON.stringify(withoutField))).toThrow(
      /field bunRevision must be a non-empty string/
    );
  });

  test('records the runtime profile and round-trips it through parsing', () => {
    for (const profile of ['shipping', 'light'] as const) {
      const { manifest } = fixture(profile);

      expect(manifest.runtimeProfile).toBe(profile);
      expect(parseDistributionManifest(JSON.stringify(manifest)).runtimeProfile).toBe(profile);
    }
  });

  test('names the received and expected value for an unknown runtime profile', () => {
    expect(parseRuntimeProfile('light')).toBe('light');
    expect(() => parseRuntimeProfile('fast')).toThrow(
      'expected runtime profile: shipping | light | received: fast'
    );
    expect(() => parseRuntimeProfile(undefined)).toThrow(
      'expected runtime profile: shipping | light | received: undefined'
    );
    expect(() => parseRuntimeProfile('')).toThrow(
      'expected runtime profile: shipping | light | received: '
    );
  });

  test('rejects a manifest whose runtime profile is missing or unknown', () => {
    const { manifest } = fixture();
    const { runtimeProfile: _omitted, ...withoutField } = manifest;

    expect(() => parseDistributionManifest(JSON.stringify(withoutField))).toThrow(
      'expected runtime profile: shipping | light | received: undefined'
    );
    expect(() =>
      parseDistributionManifest(JSON.stringify({ ...manifest, runtimeProfile: 'debug' }))
    ).toThrow('expected runtime profile: shipping | light | received: debug');
  });

  test('rejects a version 3 manifest that predates the runtime profile', () => {
    const { manifest } = fixture();
    const { runtimeProfile: _omitted, ...withoutField } = manifest;

    expect(() =>
      parseDistributionManifest(JSON.stringify({ ...withoutField, schemaVersion: 3 }))
    ).toThrow('Unsupported distribution manifest schema: 3');
  });

  test('a publishing consumer requiring shipping rejects a light bundle', () => {
    const { rootDir, manifest } = fixture('light');
    const base = {
      rootDir,
      sourceSha: manifest.sourceSha,
      packageVersion: '1.2.3',
      expect: 'built' as const,
    };

    expect(() =>
      validateDistributionManifest(manifest, { ...base, runtimeProfile: 'shipping' })
    ).toThrow(
      'Distribution runtime profile mismatch: expected runtime profile: shipping | received: light'
    );
    expect(() =>
      validateDistributionManifest(manifest, { ...base, runtimeProfile: 'light' })
    ).not.toThrow();
    // A consumer that names no profile accepts whichever the bundle records.
    expect(() => validateDistributionManifest(manifest, base)).not.toThrow();
  });

  test('a publishing consumer requiring shipping accepts a shipping bundle', () => {
    const { rootDir, manifest } = fixture('shipping');

    expect(() =>
      validateDistributionManifest(manifest, {
        rootDir,
        sourceSha: manifest.sourceSha,
        packageVersion: '1.2.3',
        expect: 'built',
        runtimeProfile: 'shipping',
      })
    ).not.toThrow();
  });

  test('records what each target was compiled against, and nothing for the rest', () => {
    // Schema 5 keeps one record per target, each identified by what its source
    // can prove: a revision for `host`, a digest for `channel`.
    const { manifest } = fixture();
    const byId = new Map(manifest.targets.map((target) => [target.id, target.bunRuntime]));

    expect(byId.get('linux-x64')?.revision).toBe('32e87032b98b46d9c3c1d082c58cb390abf35e33');
    expect(byId.get('darwin-arm64')).toEqual({
      source: 'channel',
      revision: null,
      sha256: 'a'.repeat(64),
      tagAdvanced: true,
    });
    // Not built by this run: absent, rather than credited to the host's Bun.
    expect(byId.get('windows-x64')).toBeNull();
  });

  test('retains each native or bytecode compiler identity in the immutable manifest', () => {
    const { manifest } = fixture();
    const parsed = parseDistributionManifest(JSON.stringify(manifest));
    const byId = new Map(parsed.targets.map((target) => [target.id, target.compiler]));
    expect(byId.get('linux-x64')).toEqual({
      mode: 'native',
      version: '1.4.4',
      revision: 'b'.repeat(40),
      sha256: 'c'.repeat(64),
    });
    expect(byId.get('darwin-arm64')).toEqual({
      mode: 'bytecode',
      version: '1.4.4',
      revision: 'd'.repeat(40),
      sha256: 'e'.repeat(64),
    });
    expect(byId.get('windows-x64')).toBeNull();
  });

  test.each(['jit', undefined])('rejects invalid compiler mode %j', (mode) => {
    const { manifest } = fixture();
    const targets = manifest.targets.map((target, index) =>
      index === 0 ? { ...target, compiler: { ...target.compiler, mode } } : target
    );
    expect(() => parseDistributionManifest(JSON.stringify({ ...manifest, targets }))).toThrow(
      `compiler.mode expected native | bytecode | received: ${String(mode)}`
    );
  });

  test.each([
    ['version', '', 'nonempty version'],
    ['revision', 'short', 'full Bun revision'],
    ['sha256', 'short', 'SHA256'],
  ])('rejects incomplete compiler %s', (field, value, shape) => {
    const { manifest } = fixture();
    const targets = manifest.targets.map((target, index) =>
      index === 0 ? { ...target, compiler: { ...target.compiler, [field]: value } } : target
    );
    expect(() => parseDistributionManifest(JSON.stringify({ ...manifest, targets }))).toThrow(
      `compiler.${field} expected ${shape} | received: ${value}`
    );
  });

  test('rejects a missing compiler provenance field in schema version 5', () => {
    const { manifest } = fixture();
    const targets = manifest.targets.map(({ compiler: _removed, ...target }) => target);
    expect(() => parseDistributionManifest(JSON.stringify({ ...manifest, targets }))).toThrow(
      'compiler expected object | null | received: undefined'
    );
  });

  test('rejects a half-written runtime record', () => {
    // Worse than an absent one: it reads as present while putting the target's
    // provenance beyond reconstruction.
    for (const bunRuntime of [
      { source: 'channel', revision: null, sha256: null, tagAdvanced: false },
      { source: 'host', revision: null, sha256: null, tagAdvanced: false },
      { source: 'elsewhere', revision: null, sha256: 'a'.repeat(64), tagAdvanced: false },
      { source: 'channel', revision: null, sha256: 'a'.repeat(64) },
    ]) {
      const { manifest } = fixture();
      const targets = manifest.targets.map((target, index) =>
        index === 0 ? { ...target, bunRuntime } : target
      );

      expect(
        () => parseDistributionManifest(JSON.stringify({ ...manifest, targets })),
        JSON.stringify(bunRuntime)
      ).toThrow(/bunRuntime is invalid/);
    }
  });

  test('rejects SHA, version, missing target, missing file, and checksum mismatches', () => {
    const { rootDir, manifest } = fixture();
    const base = {
      rootDir,
      sourceSha: manifest.sourceSha,
      packageVersion: '1.2.3',
      expect: 'built' as const,
    };

    expect(() => validateDistributionManifest(manifest, { ...base, sourceSha: '0000000' })).toThrow(
      /source SHA mismatch/
    );
    expect(() =>
      validateDistributionManifest(manifest, { ...base, packageVersion: '1.2.4' })
    ).toThrow(/version mismatch/);
    expect(() =>
      validateDistributionManifest(manifest, { ...base, target: 'missing-target' })
    ).toThrow(/target is missing/);

    const binary = join(rootDir, '.mango', 'out', 'linux-x64', 'mangostudio');
    rmSync(binary);
    expect(() => validateDistributionManifest(manifest, { ...base, target: 'linux-x64' })).toThrow(
      /file cannot be read/
    );
    writeFileSync(binary, 'tampered');
    expect(() => validateDistributionManifest(manifest, { ...base, target: 'linux-x64' })).toThrow(
      /mismatch/
    );
  });

  test('distinguishes built target layouts from downloaded target bundles', () => {
    const { rootDir, manifest } = fixture();
    const targetDir = join(rootDir, '.mango', 'out', 'linux-x64');
    const base = {
      rootDir,
      sourceSha: manifest.sourceSha,
      packageVersion: '1.2.3',
      target: 'linux-x64',
    };

    rmSync(targetDir, { force: true, recursive: true });

    expect(() =>
      validateDistributionManifest(manifest, { ...base, expect: 'downloaded' })
    ).not.toThrow();
    expect(() => validateDistributionManifest(manifest, { ...base, expect: 'built' })).toThrow(
      /file cannot be read: \.mango\/out\/linux-x64\//
    );

    const archive = join(rootDir, 'release-assets', 'mangostudio-1.2.3-linux-x64.tar.gz');
    writeFileSync(archive, 'tampered');
    expect(() => validateDistributionManifest(manifest, { ...base, expect: 'downloaded' })).toThrow(
      /mismatch/
    );
    // `built` covers the archive too, not only the target tree.
    expect(() => validateDistributionManifest(manifest, { ...base, expect: 'built' })).toThrow();
  });

  test('downloaded ignores a tampered target tree that built rejects', () => {
    const { rootDir, manifest } = fixture();
    const base = {
      rootDir,
      sourceSha: manifest.sourceSha,
      packageVersion: '1.2.3',
      target: 'linux-x64',
    };
    writeFileSync(join(rootDir, '.mango', 'out', 'linux-x64', 'mangostudio'), 'tampered');

    expect(() =>
      validateDistributionManifest(manifest, { ...base, expect: 'downloaded' })
    ).not.toThrow();
    expect(() => validateDistributionManifest(manifest, { ...base, expect: 'built' })).toThrow(
      /Distribution (size|SHA-256) mismatch for \.mango\/out\/linux-x64\/mangostudio/
    );
  });

  test('refuses an omitted or unknown expectation instead of defaulting to downloaded', () => {
    const { rootDir, manifest } = fixture();
    const base = { rootDir, sourceSha: manifest.sourceSha, packageVersion: '1.2.3' };

    // @ts-expect-error `expect` is required: omission is a type error.
    const omitted = () => validateDistributionManifest(manifest, base);
    expect(omitted).toThrow(
      'Distribution manifest expectation: expected built | downloaded | received: undefined'
    );
    expect(() =>
      validateDistributionManifest(manifest, {
        ...base,
        // @ts-expect-error not a DistributionManifestExpectation
        expect: 'both',
      })
    ).toThrow('expected built | downloaded | received: both');
  });

  test('validates manifest slices per consumer scope', () => {
    const { rootDir, manifest } = fixture();
    const base = {
      rootDir,
      sourceSha: manifest.sourceSha,
      packageVersion: '1.2.3',
      channel: 'test',
      expect: 'downloaded' as const,
    };

    rmSync(join(rootDir, 'dist-npm'), { force: true, recursive: true });
    expect(() =>
      validateDistributionManifest(manifest, { ...base, scope: 'checksums' })
    ).not.toThrow();
    expect(() => validateDistributionManifest(manifest, { ...base, scope: 'npm' })).toThrow(
      /file cannot be read/
    );

    rmSync(join(rootDir, 'release-assets', 'SHA256SUMS'));
    expect(() => validateDistributionManifest(manifest, { ...base, scope: 'checksums' })).toThrow(
      /file cannot be read/
    );
  });

  test('derives content-addressed packaged and per-target artifact names', () => {
    const bundleDigest = createHash('sha256').update('bundle').digest('hex');
    expect(distributionArtifactName('linux-x64', 'abcdef0123456789', '1.2.3', bundleDigest)).toBe(
      `distribution-linux-x64-abcdef012345-1.2.3-${bundleDigest.slice(0, 12)}`
    );
    expect(() =>
      distributionArtifactName('packaged', 'abcdef0123456789', '1.2.3', 'not-a-digest')
    ).toThrow(/bundle SHA-256/);
  });
});
