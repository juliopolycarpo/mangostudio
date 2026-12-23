#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { archiveMembers, writeArchive } from '../lib/archive-creation';
import { ROOT_DIR } from '../lib/config';
import {
  DISTRIBUTION_MANIFEST_FILE,
  distributionArtifactName,
  readDistributionManifest,
} from '../lib/distribution-manifest';
import { archiveConcurrency, mapWithConcurrency } from '../lib/exec';
import { assertSafeToDelete } from '../lib/fs-assert';
import { error, header, success } from '../lib/runner';

const BUNDLE_DIR = join(ROOT_DIR, '.distribution-bundles');

const BUNDLE_SCOPES = {
  checksums: checksumsBundleMembers(existsSync(join(ROOT_DIR, 'ci-push-context.json'))),
  assets: [DISTRIBUTION_MANIFEST_FILE, 'release-assets'],
  npm: [DISTRIBUTION_MANIFEST_FILE, 'dist-npm'],
} as const;

/** Include the exact push boundary in the builder-attested promotion evidence when available. Example: checksumsBundleMembers(true). */
export function checksumsBundleMembers(includePushContext: boolean): readonly string[] {
  return [
    DISTRIBUTION_MANIFEST_FILE,
    'release-assets/SHA256SUMS',
    ...(includePushContext ? ['ci-push-context.json'] : []),
  ];
}

/**
 * How a bundle's payload responds to gzip. Not uniform, because the payloads are
 * not alike — see `createBundle` for the measurements behind each choice.
 */
export type BundleCompression = 'store' | 'gzip';

/** Raw hub and runtime binaries, npm platform packages, or plain text. */
export const SCOPED_BUNDLE_COMPRESSION: BundleCompression = 'gzip';

/** One already-compressed platform archive plus two small text files. */
export const TARGET_BUNDLE_COMPRESSION: BundleCompression = 'store';

/**
 * Name a bundle after the bytes it actually holds. A stored tar under a
 * `.tar.gz` name would defeat `tar -xzf` for anyone reaching for one by hand.
 * // Usage: bundleFileName('linux-x64', TARGET_BUNDLE_COMPRESSION) === 'linux-x64.tar'
 */
export function bundleFileName(name: string, compression: BundleCompression): string {
  return compression === 'store' ? `${name}.tar` : `${name}.tar.gz`;
}

/**
 * Compression is chosen per bundle because the payloads differ, measured on a
 * real linux-x64 asset set:
 *
 * - A **target** bundle is the manifest, `SHA256SUMS`, and one platform archive
 *   that is already `.tar.gz` (or `.zip`). Gzip has nothing left to find in the
 *   member holding 99% of the bytes: on CI the stored bundle is 78.8 MB against
 *   78.6 MB gzipped, so level 6 bought 0.3% for a full pass over 79 MB. Stored.
 * - A **scoped** bundle carries uncompressed hub and runtime binaries
 *   (`assets`), the npm platform packages (`npm`), or plain text (`checksums`),
 *   so gzip does real work. Level 1: on a 233 MB two-binary payload level 6
 *   took 1.61 s against 1.25 s to save 1.9 MB, which uploads in under 20 ms at
 *   the measured ~117 MB/s.
 *
 * Every upload runs at `compression-level: 0`, so this is the only compression
 * in the path either way; storing moves no work into the artifact zip.
 *
 * Members keep their permissions from disk, which the npm bundle depends on: its
 * binaries are published from the extracted copy.
 */
export async function createBundle(
  path: string,
  members: readonly string[],
  compression: BundleCompression,
  rootDir: string = ROOT_DIR
): Promise<void> {
  await writeArchive(
    path,
    members.flatMap((member) => archiveMembers(join(rootDir, member), member)),
    compression === 'store' ? { format: 'tar' } : { format: 'tar.gz', level: 1 }
  );
}

export function targetBundleMembers(target: { readonly archive: string }): readonly string[] {
  return [DISTRIBUTION_MANIFEST_FILE, target.archive, 'release-assets/SHA256SUMS'];
}

// Streamed rather than readFileSync: bundles are hashed concurrently, so buffering
// each whole tarball would multiply peak memory by the concurrency limit.
async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function main(): Promise<void> {
  header('Bundle distribution artifacts');
  const manifest = readDistributionManifest(join(ROOT_DIR, DISTRIBUTION_MANIFEST_FILE));

  assertSafeToDelete(BUNDLE_DIR, { rootDir: ROOT_DIR, label: 'distribution bundle directory' });
  rmSync(BUNDLE_DIR, { force: true, recursive: true });
  mkdirSync(BUNDLE_DIR, { recursive: true });

  const scopedEntries = await mapWithConcurrency(
    Object.entries(BUNDLE_SCOPES),
    archiveConcurrency(),
    async ([scope, members]) => {
      const bundlePath = join(BUNDLE_DIR, bundleFileName(scope, SCOPED_BUNDLE_COMPRESSION));
      await createBundle(bundlePath, members, SCOPED_BUNDLE_COMPRESSION);
      return [
        scope,
        distributionArtifactName(
          scope,
          manifest.sourceSha,
          manifest.packageVersion,
          await digest(bundlePath)
        ),
      ] as const;
    }
  );
  const scopedArtifacts = Object.fromEntries(scopedEntries) as Record<
    keyof typeof BUNDLE_SCOPES,
    string
  >;

  const bundles = await mapWithConcurrency(
    manifest.targets,
    archiveConcurrency(),
    async (target) => {
      const bundlePath = join(BUNDLE_DIR, bundleFileName(target.id, TARGET_BUNDLE_COMPRESSION));
      await createBundle(bundlePath, targetBundleMembers(target), TARGET_BUNDLE_COMPRESSION);
      return [
        target.id,
        distributionArtifactName(
          target.id,
          manifest.sourceSha,
          manifest.packageVersion,
          await digest(bundlePath)
        ),
      ] as const;
    }
  );
  const targetArtifacts = Object.fromEntries(bundles);

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `checksums_artifact=${scopedArtifacts.checksums}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `assets_artifact=${scopedArtifacts.assets}\n`);
    appendFileSync(process.env.GITHUB_OUTPUT, `npm_artifact=${scopedArtifacts.npm}\n`);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `target_artifacts=${JSON.stringify(targetArtifacts)}\n`
    );
  }
  success(`Distribution bundles written to ${BUNDLE_DIR}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (caught) {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exit(1);
  }
}
