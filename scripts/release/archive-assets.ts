#!/usr/bin/env bun
// Assemble the GitHub Release asset set with stable names and flat archive roots.

import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { BUILD_STATE_FILE } from '@mangostudio/shared/utils/dist-files';

import { archiveMembers, writeArchive } from '../lib/archive-creation';
import { ROOT_DIR } from '../lib/config';
import { archiveConcurrency, mapWithConcurrency } from '../lib/exec';
import { assertDirectory, assertFile, assertSafeToDelete } from '../lib/fs-assert';
import {
  createReleaseAssetPlan,
  type FrontendArchivePlan,
  type InstallerScriptPlan,
  platformArchiveMembers,
  type PlatformArchivePlan,
  type ReleaseAssetPlan,
} from '../lib/release-assets';
import { resolveReleaseVersion } from '../lib/release-version';
import { assertNoUnexpectedArguments, error, header, parseArgs, success } from '../lib/runner';
import { sha256OfFile } from '../lib/script-guards';

const printHelp = (): never => {
  console.log(`Usage: bun ./scripts/release/archive-assets.ts [--platform <target>]

Creates release-assets/ with platform archives, raw hub and runtime binaries,
frontend dist, and SHA256SUMS.

Flags:
  --platform <id>  Limit platform archives to one target (example: linux-x64)
  --help           Show this help message`);
  process.exit(0);
};

/** Create every release asset described by the plan. // Usage: await archiveReleaseAssets(plan) */
export async function archiveReleaseAssets(plan: ReleaseAssetPlan): Promise<void> {
  prepareAssetsDir(plan.assetsDir);

  const concurrency = archiveConcurrency();
  await mapWithConcurrency(plan.platformArchives, concurrency, (archive) =>
    archivePlatform(archive)
  );
  copyRawAssets(plan);
  copyInstallerScripts(plan);
  await archiveFrontend(plan.frontendArchive);
  writeChecksumManifest(plan);
}

/** Copy install.sh and install.ps1 verbatim: they ship byte for byte, not rebuilt. */
function copyInstallerScripts(plan: ReleaseAssetPlan): void {
  for (const script of plan.installerScripts) {
    copyInstallerScript(script);
  }
}

function copyInstallerScript(script: InstallerScriptPlan): void {
  assertFile(script.sourcePath, script.assetName);
  cpSync(script.sourcePath, script.assetPath);
}

/**
 * Copy uncompressed hub and runtime binaries into release-assets/. No
 * compression: uploads already run at compression-level 0, so skipping gzip
 * adds no time to the sequential critical path.
 */
function copyRawAssets(plan: ReleaseAssetPlan): void {
  for (const asset of plan.rawBinaries) {
    assertFile(asset.sourcePath, asset.assetName);
    cpSync(asset.sourcePath, asset.assetPath);
  }
}

function prepareAssetsDir(assetsDir: string): void {
  assertSafeToDelete(assetsDir, {
    rootDir: ROOT_DIR,
    allowedOutsideRoots: [tmpdir()],
    label: 'release assets directory',
  });

  rmSync(assetsDir, { force: true, recursive: true });
  mkdirSync(assetsDir, { recursive: true });
}

/**
 * The executable bit is set here rather than copied from disk: `test-build.ts`
 * asserts it, the Homebrew formula installs the archive contents without a
 * chmod, and a release built on Windows has no such bit on disk to copy.
 */
async function archivePlatform(plan: PlatformArchivePlan): Promise<void> {
  assertPlatformInputs(plan);

  const binaries = platformArchiveMembers(plan).map((name) => ({
    name,
    path: join(plan.sourceDir, name),
    mode: 0o755,
  }));
  await writeArchive(
    plan.archivePath,
    [...binaries, { name: 'README.md', path: plan.readmePath, mode: 0o644 }],
    { format: plan.platform.archiveFormat }
  );
}

/**
 * Tar the built frontend, minus the build stamp.
 *
 * This archive is the whole `dist/` directory, so it picks up anything a build
 * leaves there — and `build.ts` leaves `BUILD_STATE_FILE`, which exists to tell
 * the *dev server* whether its own bundle is stale. It means nothing to whoever
 * untars a release, and the API serves the directory it is unpacked into.
 */
async function archiveFrontend(plan: FrontendArchivePlan): Promise<void> {
  assertDirectory(join(plan.sourceDir, 'assets'), 'frontend assets directory');
  assertFile(join(plan.sourceDir, 'index.html'), 'frontend index.html');
  const members = archiveMembers(plan.sourceDir, '').filter(
    (member) => basename(member.path) !== BUILD_STATE_FILE
  );
  await writeArchive(plan.archivePath, members, { format: 'tar.gz' });
}

/**
 * Throw naming the build step when the standalone README.md is absent.
 *
 * `build.ts` writes it last, only after every platform has compiled and its runtime has passed
 * verification, so its absence means that step failed or never ran. It is checked before the
 * binaries: a failed build can leave a runtime that failed verification, and archiving that is
 * worse than stopping, while a bare "missing README" reads as a packaging fault and hides the
 * build error that caused it.
 */
function assertBuildCompleted(readmePath: string): void {
  if (existsSync(readmePath)) return;
  throw new Error(
    `Missing standalone README.md: ${readmePath}\n` +
      '  expected: the output directory of a completed `bun run build --binary`, which writes ' +
      'README.md only after every platform has built and its runtime has passed verification\n' +
      `  received: ${dirname(readmePath)} without it, so that build failed or did not run; ` +
      'fix the first error it reported and rerun it before archiving'
  );
}

function assertPlatformInputs(plan: PlatformArchivePlan): void {
  assertBuildCompleted(plan.readmePath);
  assertFile(plan.binaryPath, `${plan.platform.arch} binary`);
  assertFile(plan.runtimeBinaryPath, `${plan.platform.arch} runtime binary`);
  assertFile(plan.readmePath, 'standalone README.md');
}

function writeChecksumManifest(plan: ReleaseAssetPlan): void {
  // Format contract is pinned by scripts/tests/support/SHA256SUMS.sample and
  // consumed by verify-checksum.ts, the Cargo launcher, and the mangostudio.dev install scripts.
  const lines = plan.checksummedAssetPaths.map((assetPath) => {
    assertFile(assetPath, basename(assetPath));
    return `${sha256OfFile(assetPath)}  ${basename(assetPath)}`;
  });
  writeFileSync(plan.checksumPath, `${lines.join('\n')}\n`);
}

async function main(): Promise<void> {
  const { flags, values, positional } = parseArgs({ valueFlags: ['--platform'] });
  if (flags['--help']) printHelp();
  assertNoUnexpectedArguments(positional);

  const version = resolveReleaseVersion();
  const plan = createReleaseAssetPlan({ version, onlyPlatform: values['--platform'] });
  header('Archive release assets');
  await archiveReleaseAssets(plan);
  success(`Release assets written to ${plan.assetsDir}`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (caught) {
    error(caught instanceof Error ? caught.message : String(caught));
    process.exit(1);
  }
}
