/**
 * Downloads a release runtime asset (raw preferred, archive fallback) into the
 * hub cache. Shared by SSH push, WSL provisioning and container mounts so every
 * transport verifies the same SHA256SUMS line before any remote write.
 *
 * Verification is what guarantees the bytes, so the network path stays
 * authoritative: a checksum this hub can fetch is always the one it checks
 * against, and a cached file that disagrees with it is discarded. What that
 * cost, until {@link readVerifiedCacheEntry}, was every launch — a hub with no
 * network could not start an environment whose exact binary was already sitting
 * verified in its own cache.
 */

import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { getHomeMangoDir, getVersion, isDevelopmentVersion } from '../../../lib/config';
import { createDiagnosticLogger } from '../../../lib/logger';
import { getRuntimeBaseDir } from '../../../lib/runtime-paths';
import {
  isUnreachableFailure,
  safeFetchBytes,
  type SafeFetchDeps,
  SafeFetchError,
} from '../../../lib/safe-fetch';
import { writeRegularFileAtomic } from '../../../lib/safe-file';
import { resolveRuntimeRelease } from './runtime-release-resolution';
import {
  findReleaseChecksum,
  localRuntimeBuildPath,
  prunedCanaryHint,
  releaseArchiveName,
  releaseAssetUrl,
} from './wsl-runtime-release';

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_REDIRECTS = 5;

const logger = createDiagnosticLogger('runtime-release-fetch');

export class RuntimeAssetLoadError extends Error {
  /**
   * Whether the release could not be reached, as opposed to answering.
   *
   * Only this kind of failure has an offline answer: a host that cannot get to
   * the checksums may still hold bytes it verified against them once, while a
   * release that says a version does not exist has settled the question.
   */
  readonly unreachable: boolean;
  /**
   * The asset whose download failed, for a caller that can tell somebody to
   * fetch it by hand. Absent when a manual download would not help: the release
   * does not publish the asset, or served bytes that fail their checksum.
   */
  readonly assetName?: string;

  constructor(
    message: string,
    options: { readonly unreachable?: boolean; readonly assetName?: string } = {}
  ) {
    super(message);
    this.name = 'RuntimeAssetLoadError';
    this.unreachable = options.unreachable ?? false;
    if (options.assetName !== undefined) this.assetName = options.assetName;
  }
}

/** The release answered, and it does not publish what was asked for. */
export class RuntimeAssetMissingError extends RuntimeAssetLoadError {}

/** Reads a file the hub only hopes is there, hence the null rather than a throw. */
export async function readRuntimeCacheFile(path: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(path));
  } catch {
    return null;
  }
}

/**
 * Publishes a cache file whole. The staged-runtime card reports a cached asset
 * from its name alone, so a crash or a second install must never leave a partial
 * file under it.
 */
export async function writeRuntimeCacheFile(path: string, bytes: Uint8Array): Promise<void> {
  await writeRegularFileAtomic(path, bytes);
}

export interface LoadedRuntimeAsset {
  readonly bytes: Uint8Array;
  readonly fromArchive: boolean;
  readonly digest: string;
  /**
   * Whether `bytes` is actually on disk at the cache path, not just verified
   * in memory. A caller that installs the bytes elsewhere (WSL/SSH push) can
   * treat the cache as a courtesy and ignore this; a caller whose entire job
   * is populating the cache (hub-only download) cannot.
   */
  readonly cached: boolean;
  /**
   * Whether these bytes came from the cache without the release confirming
   * them this time — the offline path in {@link readVerifiedCacheEntry}.
   *
   * Reported rather than logged alone: "it worked offline" is a state an
   * operator has to be able to see on the environment, not something only a
   * diagnostic log remembers.
   */
  readonly offlineCache: boolean;
}

export async function loadRuntimeReleaseBytes(
  platformId: string,
  overrides: Partial<SafeFetchDeps> & {
    readonly version?: string;
    readonly cacheDir?: (version: string) => string;
    readonly readBytes?: (path: string) => Promise<Uint8Array | null>;
    readonly writeCache?: (path: string, bytes: Uint8Array) => Promise<void>;
    /** The file system the post-download cache prune runs on; tests pass a recording fake. */
    readonly cacheFs?: RuntimeCacheFs;
    readonly localBuildPath?: (platformId: string) => string;
    /** Cancels an in-flight checksum or asset download; checked between hops, not mid-byte-stream. */
    readonly signal?: AbortSignal;
  } = {}
): Promise<LoadedRuntimeAsset> {
  const signal = overrides.signal;
  const version = overrides.version ?? getVersion();
  const cacheDir =
    overrides.cacheDir ?? ((v) => join(getHomeMangoDir(), RUNTIME_CACHE_DIR_NAME, v));
  const readBytes = overrides.readBytes ?? readRuntimeCacheFile;
  const writeCache = overrides.writeCache ?? writeRuntimeCacheFile;
  const localBuild =
    overrides.localBuildPath ??
    ((id) => localRuntimeBuildPath(getRuntimeBaseDir(), id as 'linux-x64'));

  if (isDevelopmentVersion(version)) {
    const path = localBuild(platformId);
    const bytes = await readBytes(path);
    if (!bytes) {
      throw new RuntimeAssetLoadError(
        `No local runtime build at ${path} for development version "${version}".`
      );
    }
    return {
      bytes,
      fromArchive: false,
      digest: `sha256:${sha256(bytes)}`,
      cached: true,
      offlineCache: false,
    };
  }

  const deps: SafeFetchDeps = {
    fetch: overrides.fetch ?? globalThis.fetch,
    ...(overrides.resolveHostname ? { resolveHostname: overrides.resolveHostname } : {}),
  };
  const release = resolveRuntimeRelease(version, platformId);

  const load = {
    deps,
    cacheVersion: version,
    tagVersion: release.tagVersion,
    cacheDir,
    readBytes,
    writeCache,
    ...(overrides.cacheFs ? { cacheFs: overrides.cacheFs } : {}),
    ...(signal ? { signal } : {}),
  };

  let unreachableRaw: RuntimeAssetLoadError | undefined;
  try {
    const raw = await loadAsset({ ...load, assetName: release.runtimeAssetName });
    return {
      bytes: raw.bytes,
      fromArchive: false,
      digest: `sha256:${raw.digest}`,
      cached: raw.cached,
      offlineCache: raw.offlineCache,
    };
  } catch (error) {
    // A missing raw asset is the older-release case this fallback exists for.
    // An unreachable one is the same case with the network gone: the raw cache
    // lookup already ran inside loadAsset, so what remains is the archive
    // cache, if this hub ever stored one.
    if (!(error instanceof RuntimeAssetLoadError)) throw error;
    if (error.unreachable) unreachableRaw = error;
    else if (!(error instanceof RuntimeAssetMissingError)) throw error;
  }

  const archive = await loadAsset({
    ...load,
    assetName: releaseArchiveName(release.assetVersion, platformId),
  }).catch((error: unknown) => {
    // With the raw asset out of reach and no archive either, the failure worth
    // reporting is the raw one: it names the asset this hub normally wants.
    throw unreachableRaw ?? error;
  });
  return {
    bytes: archive.bytes,
    fromArchive: true,
    digest: `sha256:${archive.digest}`,
    cached: archive.cached,
    offlineCache: archive.offlineCache,
  };
}

/** Everything one asset load needs, in one object so no caller mis-orders it. */
interface AssetLoad {
  readonly deps: SafeFetchDeps;
  /** The hub's own version, which names the cache directory. */
  readonly cacheVersion: string;
  /** The tag the asset is published under. */
  readonly tagVersion: string;
  readonly assetName: string;
  readonly cacheDir: (version: string) => string;
  readonly readBytes: (path: string) => Promise<Uint8Array | null>;
  readonly writeCache: (path: string, bytes: Uint8Array) => Promise<void>;
  readonly cacheFs?: RuntimeCacheFs;
  readonly signal?: AbortSignal;
}

async function loadAsset(
  load: AssetLoad
): Promise<VerifiedAsset & { cached: boolean; offlineCache: boolean }> {
  const { assetName, cacheVersion } = load;
  const versionDir = load.cacheDir(cacheVersion);
  const cachePath = join(versionDir, assetName);

  let expected: string;
  try {
    expected = await fetchExpectedChecksum(load, versionDir);
  } catch (error) {
    const offline = await readOfflineCacheEntry({
      cachePath,
      versionDir,
      assetName,
      readBytes: load.readBytes,
      unreachableReason:
        error instanceof RuntimeAssetLoadError && error.unreachable ? error.message : undefined,
    });
    if (offline) return { ...offline, cached: true, offlineCache: true };
    throw error;
  }

  const fromCache = await load.readBytes(cachePath);
  // `expected` *is* this file's digest once the comparison holds, so it is
  // handed back rather than hashed a second time for the caller's benefit.
  if (fromCache && sha256(fromCache) === expected) {
    return { bytes: fromCache, digest: expected, cached: true, offlineCache: false };
  }

  const bytes = await download(load, assetName, MAX_ARCHIVE_BYTES);
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new RuntimeAssetLoadError(
      `The downloaded ${assetName} does not match the checksum published for this release. Expected ${expected}, got ${actual}.`
    );
  }
  const cached = await load.writeCache(cachePath, bytes).then(
    () => true,
    (error: unknown) => {
      logger.warn('cache_write_failed', { path: cachePath, error: String(error) });
      return false;
    }
  );
  if (cached) {
    // Pins what verifying this file later means, without re-deriving it from a
    // second fetch — see {@link runtimeDigestSidecarPath}.
    await load
      .writeCache(runtimeDigestSidecarPath(cachePath), new TextEncoder().encode(actual))
      .catch(() => undefined);
  }
  await pruneRuntimeCache(versionDir, cacheVersion, load.cacheFs).catch((error: unknown) => {
    logger.warn('cache_prune_failed', { path: versionDir, error: String(error) });
  });
  return { bytes, digest: actual, cached, offlineCache: false };
}

/** What a version directory remembers a release's published checksums under. */
export const CHECKSUMS_CACHE_NAME = 'SHA256SUMS';

/**
 * Bytes and the digest that vouched for them.
 *
 * Carried together because every path that produces these bytes has already
 * hashed them — against the release's SHA256SUMS or a recorded sidecar — and
 * the runtime asset is up to {@link MAX_ARCHIVE_BYTES}. A caller
 * that needs the digest re-deriving it costs a second full pass over a quarter
 * of a gigabyte to learn what the loader just proved.
 */
interface VerifiedAsset {
  readonly bytes: Uint8Array;
  /** Lowercase hex, no `sha256:` prefix — the form SHA256SUMS publishes. */
  readonly digest: string;
}

interface VerifiedCacheLookup {
  readonly cachePath: string;
  /** The version directory holding the asset and any remembered checksums. */
  readonly versionDir: string;
  readonly assetName: string;
  readonly readBytes: (path: string) => Promise<Uint8Array | null>;
}

/**
 * The bytes at `cachePath`, if and only if a digest recorded when they were
 * downloaded still matches them.
 *
 * *Recorded*, never re-derived: a file hashed and compared against its own hash
 * always passes, so a self-consistent corrupt or substituted entry would clear
 * a check like that without anything having verified anything. The digest comes
 * from the sidecar this hub wrote after the release confirmed those bytes, or
 * failing that from the SHA256SUMS it kept from the same download.
 *
 * Returns null for every reason to be unsure — no cache, no record, a record
 * that does not match — because the caller's alternative is a clear failure
 * naming a version it could not fetch, which is a better answer than a binary
 * nothing vouches for.
 */
async function readVerifiedCacheEntry(lookup: VerifiedCacheLookup): Promise<VerifiedAsset | null> {
  const bytes = await lookup.readBytes(lookup.cachePath);
  if (!bytes) return null;

  const recorded = await recordedCacheDigest(lookup);
  if (!recorded) return null;
  return sha256(bytes) === recorded ? { bytes, digest: recorded } : null;
}

interface OfflineCacheLookup extends VerifiedCacheLookup {
  /**
   * Why the release could not be reached, or undefined when it answered.
   * Carrying the reason rather than a boolean beside it leaves no way to claim
   * a host was offline without saying what said so.
   */
  readonly unreachableReason: string | undefined;
}

/**
 * The cached asset, when the release could not be reached and a digest this
 * hub recorded earlier vouches for the bytes.
 *
 * Only an unreachable release qualifies. A 404 is an answer — the version does
 * not publish this asset — and a malformed SHA256SUMS is a broken release, not
 * an offline condition; neither may be answered from disk.
 */
async function readOfflineCacheEntry(lookup: OfflineCacheLookup): Promise<VerifiedAsset | null> {
  if (lookup.unreachableReason === undefined) return null;

  const verified = await readVerifiedCacheEntry(lookup);
  if (!verified) return null;

  logger.warn('offline_cache_used', {
    asset: lookup.assetName,
    path: lookup.cachePath,
    reason: lookup.unreachableReason,
  });
  return verified;
}

/**
 * Keeps a release's published checksums in the version directory, so a later
 * launch that cannot reach the release still has a record of what these bytes
 * were verified against — see {@link recordedCacheDigest}.
 *
 * Every release is immutable, so the copy stays true to the tag it came from.
 * Failing to write is not a failure to install.
 */
async function rememberReleaseChecksums(remember: {
  readonly versionDir: string;
  readonly checksums: Uint8Array;
  readonly writeCache: (path: string, bytes: Uint8Array) => Promise<void>;
}): Promise<void> {
  await remember
    .writeCache(join(remember.versionDir, CHECKSUMS_CACHE_NAME), remember.checksums)
    .catch(() => undefined);
}

async function recordedCacheDigest(lookup: VerifiedCacheLookup): Promise<string | undefined> {
  const sidecar = await lookup.readBytes(runtimeDigestSidecarPath(lookup.cachePath));
  const pinned = sidecar ? pinnedRuntimeDigest(new TextDecoder().decode(sidecar)) : undefined;
  if (pinned) return pinned;

  // Older cache entries predate the sidecar, and an archive fallback is written
  // beside a SHA256SUMS that names it. Both are digests a release published and
  // this hub verified against, so both are records rather than re-derivations.
  const checksums = await lookup.readBytes(join(lookup.versionDir, CHECKSUMS_CACHE_NAME));
  if (!checksums) return undefined;
  return findReleaseChecksum(new TextDecoder().decode(checksums), lookup.assetName) ?? undefined;
}

/**
 * Where the digest that validated a cached asset is recorded, next to it.
 *
 * The sidecar remembers the digest this hub actually verified at download time,
 * so a later verify command checks the file against itself rather than against
 * a fresh fetch of a release it may no longer be able to reach.
 */
export function runtimeDigestSidecarPath(assetPath: string): string {
  return `${assetPath}.sha256`;
}

/** Exactly what {@link loadAsset} writes into a sidecar, and nothing else. */
const PINNED_DIGEST = /^[0-9a-f]{64}$/;

/**
 * A sidecar's digest, believed only when it looks like one.
 *
 * Kept beside the writer so both ends agree on one format. The cache directory
 * is an ordinary user-writable directory, and a reader interpolates this string
 * into a shell command it tells somebody to paste, then returns it in a
 * response whose schema bounds the command's length. Anything that is not a
 * sha256 hex digest has to read as no sidecar at all, so the caller falls back
 * to its tag-based command rather than shipping whatever was in the file.
 */
export function pinnedRuntimeDigest(text: string): string | undefined {
  const digest = text.trim();
  return PINNED_DIGEST.test(digest) ? digest : undefined;
}

/**
 * The file-system operations {@link pruneRuntimeCache} performs, so a caller can
 * observe what a prune would remove without removing it.
 */
export interface RuntimeCacheFs {
  readonly readdir: (path: string) => Promise<string[]>;
  readonly remove: (path: string) => Promise<void>;
}

const nodeRuntimeCacheFs: RuntimeCacheFs = {
  readdir: (path) => readdir(path),
  remove: (path) => rm(path, { force: true, recursive: true }),
};

/** The directory under the mango home that holds one directory per hub version. */
export const RUNTIME_CACHE_DIR_NAME = 'runtime-cache';

/**
 * The names the cache gives its own version directories: `1.2.3` and
 * `1.2.3-canary.gabc1234`. Also what a version must look like before a prune
 * may be rooted at its directory: it is a single, non-empty directory name.
 */
const CACHE_VERSION_DIR = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The cache root a prune may remove from, or a throw: `currentVersionDir` must be
 * `<...>/runtime-cache/<currentVersion>` with a version that looks like a cache
 * version directory. A cache directory that is anything else — a filesystem
 * root, a home directory, `~/.mango`, a project — is never pruned.
 */
function ownedCacheRoot(currentVersionDir: string, currentVersion: string): string {
  const cacheRoot = dirname(currentVersionDir);
  const owned =
    CACHE_VERSION_DIR.test(currentVersion) &&
    basename(currentVersionDir) === currentVersion &&
    basename(cacheRoot) === RUNTIME_CACHE_DIR_NAME;
  if (owned) return cacheRoot;
  throw new Error(
    `pruneRuntimeCache refused to prune the parent of ${JSON.stringify(currentVersionDir)} | expected: <...>/${RUNTIME_CACHE_DIR_NAME}/<version> where <version> matches ${CACHE_VERSION_DIR} (like 1.2.3 or 1.2.3-canary.gabc1234) and names the directory | received: version ${JSON.stringify(currentVersion)}, cache root ${JSON.stringify(cacheRoot)}`
  );
}

/**
 * Keeps the hub cache at current + previous version directories only — same rule
 * as slot version GC in {@link pushRuntimeBinary}.
 *
 * Removal is positively contained: `currentVersionDir` must be
 * `<...>/runtime-cache/<currentVersion>` (see {@link ownedCacheRoot}), and only
 * direct children of that `runtime-cache` directory whose names look like a
 * version directory are ever candidates. Anything else — a stray file, a
 * directory the cache did not create — is left alone, and a mistaken cache
 * directory such as `/unused`, a home directory or `~/.mango` throws, naming
 * the value and the shape, before anything is listed.
 *
 * `fs` is injectable so a test can record the removals instead of performing them.
 * // Usage: await pruneRuntimeCache(join(home, '.mango', 'runtime-cache', '1.2.0'), '1.2.0')
 */
export async function pruneRuntimeCache(
  currentVersionDir: string,
  currentVersion: string,
  fs: RuntimeCacheFs = nodeRuntimeCacheFs
): Promise<void> {
  const cacheRoot = ownedCacheRoot(currentVersionDir, currentVersion);
  let entries: string[];
  try {
    entries = await fs.readdir(cacheRoot);
  } catch {
    return;
  }

  const others = entries
    .filter((name) => name !== currentVersion && CACHE_VERSION_DIR.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const keepPrevious = others[0];
  for (const name of others) {
    if (name === keepPrevious) continue;
    await fs.remove(join(cacheRoot, name)).catch(() => undefined);
  }
}

/**
 * The digest this release publishes for the asset, from the release itself.
 *
 * The answer is also kept in the version directory on the way past — see
 * {@link rememberReleaseChecksums} — for a later launch that cannot reach the
 * release at all.
 */
async function fetchExpectedChecksum(load: AssetLoad, versionDir: string): Promise<string> {
  const { assetName, tagVersion } = load;
  // A pruned release takes its SHA256SUMS with it, so this is where a hub whose
  // own release is gone actually lands — not at the "does not publish" check
  // below, which only a release that still exists can reach.
  const checksums = await download(load, 'SHA256SUMS', MAX_CHECKSUMS_BYTES).catch(
    (error: unknown) => {
      if (!(error instanceof RuntimeAssetMissingError)) throw error;
      throw new RuntimeAssetMissingError(
        `Release v${tagVersion} publishes no checksums, so ${assetName} cannot be verified.${prunedCanaryHint(
          tagVersion
        )}`
      );
    }
  );
  const expected = findReleaseChecksum(new TextDecoder().decode(checksums), assetName);
  if (!expected) {
    throw new RuntimeAssetMissingError(
      `Release v${tagVersion} does not publish ${assetName}.${prunedCanaryHint(tagVersion)}`
    );
  }
  await rememberReleaseChecksums({
    versionDir,
    checksums,
    writeCache: load.writeCache,
  });
  return expected;
}

/** Fetches `fileName` from the release, on the way to having `load.assetName`. */
async function download(load: AssetLoad, fileName: string, maxBytes: number): Promise<Uint8Array> {
  const url = releaseAssetUrl(load.tagVersion, fileName);
  try {
    const result = await safeFetchBytes(
      url,
      {
        maxBytes,
        maxRedirects: MAX_REDIRECTS,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        signal: load.signal,
      },
      load.deps
    );
    return result.bytes;
  } catch (error) {
    if (error instanceof SafeFetchError) {
      // The status, not the sentence: a release URL can carry the digits of a
      // status code in its own version, and a body-derived message can carry
      // any of them.
      if (error.status === 404) {
        throw new RuntimeAssetMissingError(`Could not download ${url}: ${error.message}.`);
      }
      throw new RuntimeAssetLoadError(`Could not download ${url}: ${error.message}.`, {
        unreachable: isUnreachableFailure(error),
        assetName: load.assetName,
      });
    }
    throw error;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
