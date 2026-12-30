// Stage one canary pre-release's asset set: every platform archive, every raw
// runtime and a curated set of raw hubs, under their built sha-stamped names.
// `scripts/ci/stage-approved-canary.ts` is the command that runs it.

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { assertFile, assertSafeToDelete } from '../lib/fs-assert';
import {
  CANARY_PAIR_PLATFORMS,
  createReleaseAssetPlan,
  selectCanaryAssets,
} from '../lib/release-assets';
import { sha256OfFile } from '../lib/script-guards';

/** Names the provenance of one canary build; see `canary-manifest.json` below. */
const MANIFEST_NAME = 'canary-manifest.json';
const MANIFEST_SCHEMA_VERSION = 1;

interface PairAsset {
  readonly asset: string;
  readonly digest: string;
}

interface CanaryManifest {
  readonly schemaVersion: number;
  readonly channel: 'canary';
  /** The version the binaries report about themselves, sha included. */
  readonly version: string;
  /**
   * The version their filenames and tag carry. Equal to {@link version} since
   * canary releases became per-commit; kept because the field is a published
   * schema the hub and the installers read.
   */
  readonly assetVersion: string;
  readonly sourceSha: string;
  readonly builtAt: string;
  readonly pairs: readonly {
    readonly platform: string;
    readonly hub: PairAsset;
    readonly runtime: PairAsset;
  }[];
}

export interface StageCanaryAssetsOptions {
  readonly version: string;
  readonly sourceSha: string;
  readonly inDir: string;
  readonly outDir: string;
  readonly builtAt?: string;
}

/**
 * Stage one canary release's asset set and return the names written.
 *
 * Names are the ones the build produced: the binaries were compiled with the
 * sha-stamped version, report it, and are published under a tag carrying it, so
 * the tag, the file names and {@link MANIFEST_NAME} all name the same build.
 * The manifest stays because it is the only asset that says which *commit*
 * those bytes came from.
 *
 * @example
 * stageCanaryAssets({ version: '0.1.1-canary.abc1234', sourceSha, inDir, outDir })
 */
export function stageCanaryAssets(options: StageCanaryAssetsOptions): readonly string[] {
  const { version, sourceSha, inDir, outDir } = options;
  const plan = createReleaseAssetPlan({ version, assetsDir: inDir });
  const selection = selectCanaryAssets(plan);

  prepareOutDir(outDir);

  const staged: string[] = [];
  for (const assetName of [...selection.archives, ...selection.rawBinaries, ...selection.scripts]) {
    staged.push(stageAsset(assetName, { inDir, outDir }));
  }

  // Kept for the checksums, so about a gigabyte of assets is read once.
  const digests = new Map(staged.map((name) => [name, sha256OfFile(join(outDir, name))]));
  const manifest = createCanaryManifestFromDigests({
    digests,
    version,
    sourceSha,
    builtAt: options.builtAt ?? new Date().toISOString(),
  });
  writeFileSync(join(outDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  staged.push(MANIFEST_NAME);

  // The manifest is checksummed like every other asset: a provenance record
  // nobody can verify is decoration.
  digests.set(MANIFEST_NAME, sha256OfFile(join(outDir, MANIFEST_NAME)));
  writeChecksums(outDir, digests);
  return staged;
}

/** Copies one built asset into the staging directory under its own name. */
function stageAsset(
  assetName: string,
  context: { readonly inDir: string; readonly outDir: string }
): string {
  const source = join(context.inDir, assetName);
  assertFile(source, assetName);
  copyFileSync(source, join(context.outDir, assetName));
  return assetName;
}

/** Reproduce release identity from authenticated digests without downloading binary assets. Example: createCanaryManifestFromDigests({version,sourceSha,builtAt,digests}). */
export function createCanaryManifestFromDigests(context: {
  readonly version: string;
  readonly sourceSha: string;
  readonly builtAt: string;
  readonly digests: ReadonlyMap<string, string>;
}): CanaryManifest {
  if (!Number.isFinite(Date.parse(context.builtAt)))
    throw new Error(
      `Invalid canary build time: ${context.builtAt}; expected ISO build completion time`
    );
  const plan = createReleaseAssetPlan({ version: context.version });
  const pairs = CANARY_PAIR_PLATFORMS.map((platform) => {
    const forPlatform = plan.rawBinaries.filter((asset) => asset.platform === platform);
    const named = (kind: 'hub' | 'runtime'): PairAsset => {
      const asset = forPlatform.find((candidate) => candidate.kind === kind);
      if (!asset) throw new Error(`Canary platform ${platform} is missing its ${kind} binary.`);
      const digest = context.digests.get(asset.assetName);
      if (!digest || !/^[a-f0-9]{64}$/.test(digest))
        throw new Error(`Invalid canary digest for ${asset.assetName}: ${digest}; expected SHA256`);
      return { asset: asset.assetName, digest };
    };
    return { platform, hub: named('hub'), runtime: named('runtime') };
  });

  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    channel: 'canary',
    version: context.version,
    assetVersion: context.version,
    sourceSha: context.sourceSha,
    builtAt: context.builtAt,
    pairs,
  };
}

function prepareOutDir(outDir: string): void {
  assertSafeToDelete(outDir, {
    rootDir: ROOT_DIR,
    allowedOutsideRoots: [tmpdir()],
    label: 'canary staging directory',
  });
  rmSync(outDir, { force: true, recursive: true });
  mkdirSync(outDir, { recursive: true });
}

/**
 * Same manifest format the release job publishes — install.sh, the Cargo launcher
 * and verify-checksum.ts all parse it, so the shape is a pinned contract.
 */
function writeChecksums(outDir: string, digests: ReadonlyMap<string, string>): void {
  const lines = [...digests]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, digest]) => `${digest}  ${name}`);
  writeFileSync(join(outDir, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}
