// Verified bootstrap for the pinned workflow static-analysis binaries.
// Downloads a release archive, checks its SHA-256 against the manifest,
// rejects unsafe archive entries, and installs the executable under the
// ignored `.mango/artifacts/tools/` cache. Nothing unverified is ever
// executed, and a populated cache works fully offline.

import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  extractTarArchive,
  extractZipArchive,
  isSafeArchiveEntry,
  openTarArchive,
  openZipArchive,
} from '../archive';
import { ROOT_DIR } from '../config';
import { sha256OfBytes } from '../script-guards';
import {
  type PlatformKey,
  resolvePlatformKey,
  TOOL_MANIFEST,
  toolAssetUrl,
  type ToolManifestEntry,
  type ToolName,
} from './manifest';

const TOOL_CACHE_DIR = join(ROOT_DIR, '.mango', 'artifacts', 'tools');

/**
 * Injectable download and archive I/O.
 */
export interface BootstrapIo {
  download(url: string): Promise<Uint8Array>;
  listArchiveEntries(archivePath: string): Promise<string[]>;
  extractArchive(archivePath: string, destDir: string): Promise<void>;
}

/**
 * The production download and archive I/O.
 * // Usage: const entries = await bootstrapIo.listArchiveEntries('tool.zip');
 */
export const bootstrapIo: BootstrapIo = {
  async download(url) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Download failed (${response.status} ${response.statusText}): ${url}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  },
  async listArchiveEntries(archivePath) {
    const archive = archivePath.endsWith('.zip')
      ? await openZipArchive(archivePath)
      : await openTarArchive(archivePath);
    return [...archive.entries];
  },
  async extractArchive(archivePath, destDir) {
    // `installTool` already listed and judged the entries.
    if (archivePath.endsWith('.zip')) await extractZipArchive(archivePath, destDir);
    else await extractTarArchive(archivePath, destDir);
  },
};

export interface BootstrapOptions {
  cacheDir?: string;
  platform?: string;
  arch?: string;
  io?: BootstrapIo;
}

/**
 * Reject entries that would escape extraction on either POSIX or Windows.
 * // Usage: assertSafeArchiveEntries(['actionlint.exe', 'LICENSE.txt']);
 */
export function assertSafeArchiveEntries(entries: string[]): void {
  for (const entry of entries) {
    if (!isSafeArchiveEntry(entry)) {
      throw new Error(
        `Refusing to extract archive with unsafe entry path: ${entry}. ` +
          `Expected a relative path without a drive prefix or '..' segments.`
      );
    }
  }
}

/** Cache location of a tool's extracted install directory. */
function toolInstallDir(cacheDir: string, entry: ToolManifestEntry, platform: PlatformKey): string {
  return join(cacheDir, entry.name, entry.version, platform);
}

const inflight = new Map<string, Promise<string>>();

/**
 * Return the absolute path of a verified, executable tool binary, downloading
 * and installing it on first use. Concurrent callers share one bootstrap.
 * // Usage: const actionlint = await ensureTool('actionlint');
 */
export function ensureTool(name: ToolName, options: BootstrapOptions = {}): Promise<string> {
  const cacheDir = options.cacheDir ?? TOOL_CACHE_DIR;
  const platform = resolvePlatformKey(options.platform, options.arch);
  const key = `${name}:${platform}:${cacheDir}`;
  const pending = inflight.get(key);
  if (pending) return pending;

  const entry = TOOL_MANIFEST[name];
  const io = options.io ?? bootstrapIo;
  const task = installTool(entry, platform, cacheDir, io).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

/**
 * Download, verify, safely extract, and cache one tool for the requested platform.
 * // Usage: await installTool(TOOL_MANIFEST.actionlint, 'win32-x64', cacheDir, io);
 */
export async function installTool(
  entry: ToolManifestEntry,
  platform: PlatformKey,
  cacheDir: string,
  io: BootstrapIo
): Promise<string> {
  const asset = entry.assets[platform];
  const archiveBinaryPath = asset.binaryPath ?? entry.binaryPath;
  const installDir = toolInstallDir(cacheDir, entry, platform);
  const binaryPath = join(installDir, archiveBinaryPath);
  if (await Bun.file(binaryPath).exists()) {
    return binaryPath;
  }

  const url = toolAssetUrl(entry, platform);
  let bytes: Uint8Array;
  try {
    bytes = await io.download(url);
  } catch (caught) {
    // fetch reports only the failed lookup, which says nothing about why check wants GitHub.
    const reason = caught instanceof Error ? caught.message : String(caught);
    throw new Error(
      `Cannot download ${entry.name} ${entry.version} from ${url}: ${reason}. ` +
        `\`bun run check\` needs network access once per checkout to fetch its pinned ` +
        `workflow lint tools into ${cacheDir}.`,
      { cause: caught }
    );
  }

  const actual = sha256OfBytes(bytes);
  if (actual !== asset.sha256) {
    throw new Error(
      `SHA-256 mismatch for ${asset.assetName}: expected ${asset.sha256}, got ${actual}. ` +
        `Refusing to install ${entry.name}@${entry.version}.`
    );
  }

  await mkdir(cacheDir, { recursive: true });
  let publishFailure: Error | undefined;
  const stagingDir = await mkdtemp(join(cacheDir, `.${entry.name}-`));
  try {
    const archivePath = join(stagingDir, asset.assetName);
    await Bun.write(archivePath, bytes);

    assertSafeArchiveEntries(await io.listArchiveEntries(archivePath));

    const extractDir = join(stagingDir, 'extracted');
    await mkdir(extractDir, { recursive: true });
    await io.extractArchive(archivePath, extractDir);

    const extractedBinary = join(extractDir, archiveBinaryPath);
    if (!(await Bun.file(extractedBinary).exists())) {
      throw new Error(
        `Archive ${asset.assetName} did not contain expected binary ${archiveBinaryPath}`
      );
    }
    await chmod(extractedBinary, 0o755);

    await mkdir(dirname(installDir), { recursive: true });
    try {
      await rename(extractDir, installDir);
    } catch (error) {
      // Usually a lost install race with another process, whose copy is equally
      // verified. The existence check below reports anything else.
      publishFailure = error instanceof Error ? error : new Error(String(error));
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }

  if (!(await Bun.file(binaryPath).exists())) {
    const reason = publishFailure ? `: ${publishFailure.message}` : '';
    throw new Error(
      `Bootstrap of ${entry.name}@${entry.version} left no binary at ${binaryPath}${reason}. ` +
        `Remove ${installDir} if it is an incomplete install.`,
      { cause: publishFailure }
    );
  }
  return binaryPath;
}
