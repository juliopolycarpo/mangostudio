import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getConfig } from '../../../lib/config';
import { PRIVATE_DIR_MODE, SECRET_FILE_MODE } from '../../../lib/safe-file';

/** Directory under the checkpoint root where a blob lives until its hash is known. */
const INCOMING_DIR = '.incoming';

/** Suffix of a stream in progress; a finished blob is renamed to its hash, which has none. */
const INCOMING_SUFFIX = '.part';

/**
 * How long a partial stream may sit untouched before it counts as abandoned. A
 * live stream rewrites its file on every chunk, so only a hub that died
 * mid-transfer leaves one this old.
 */
export const INCOMING_STALE_AFTER_MS = 60 * 60 * 1000;

/** The streamed bytes did not hash to the digest the caller expected. */
export class CheckpointBlobHashMismatchError extends Error {
  constructor(
    readonly expectedHash: string,
    readonly observedHash: string
  ) {
    super(
      `Checkpoint blob hashes to ${observedHash}, but its source reported ${expectedHash}; it was not stored.`
    );
    this.name = 'CheckpointBlobHashMismatchError';
  }
}

/** SHA-256 of the bytes; doubles as the content-addressed blob key. */
export function hashCheckpointBytes(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  return hasher.digest('hex');
}

function blobPathForKey(blobKey: string): string {
  return join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey);
}

/**
 * Whether a blob of this size is already stored at `path`. The size check is
 * what lets a store replace a truncated file: older hubs wrote straight to the
 * final path, so one that died mid-write left a short file under a valid name.
 */
async function isBlobStored(path: string, size: number): Promise<boolean> {
  const file = Bun.file(path);
  return (await file.exists()) && file.size === size;
}

/**
 * Persists bytes once per content hash; returns the blob key (sha256). Goes
 * through the stream store so an interrupted write never leaves a partial file
 * under the blob's name.
 */
export async function storeCheckpointBlob(bytes: Uint8Array): Promise<string> {
  const blobKey = hashCheckpointBytes(bytes);
  if (await isBlobStored(blobPathForKey(blobKey), bytes.byteLength)) return blobKey;
  return (await storeCheckpointBlobStream([bytes], blobKey)).blobKey;
}

/**
 * Persists a blob from a stream of chunks without holding it in memory: bytes
 * go to a temporary file while the digest accumulates, and the file is renamed
 * to its content-addressed name only once the digest is known (and equals
 * `expectedHash`, when given). A failed or mismatched stream leaves no file.
 *
 * // Usage: const { blobKey, size } = await storeCheckpointBlobStream(chunks, snapshot.hash)
 */
export async function storeCheckpointBlobStream(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  expectedHash?: string
): Promise<{ readonly blobKey: string; readonly size: number }> {
  const incomingDir = join(getConfig().checkpoints.dir, INCOMING_DIR);
  await mkdir(incomingDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  await sweepStaleIncomingBlobs(incomingDir, Date.now());
  const incomingPath = join(incomingDir, `${randomUUID()}${INCOMING_SUFFIX}`);
  const hasher = new Bun.CryptoHasher('sha256');
  // The rename below keeps this mode. The copy can hold a file only its owner may read.
  const handle = await open(incomingPath, 'wx', SECRET_FILE_MODE);
  let handleOpen = true;
  try {
    let size = 0;
    for await (const chunk of chunks) {
      hasher.update(chunk);
      await handle.writeFile(chunk);
      size += chunk.byteLength;
    }
    await handle.close();
    handleOpen = false;

    const blobKey = hasher.digest('hex');
    if (expectedHash !== undefined && blobKey !== expectedHash) {
      throw new CheckpointBlobHashMismatchError(expectedHash, blobKey);
    }
    const path = blobPathForKey(blobKey);
    if (await isBlobStored(path, size)) {
      await rm(incomingPath, { force: true });
    } else {
      await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
      await rename(incomingPath, path);
    }
    return { blobKey, size };
  } catch (error) {
    if (handleOpen) await handle.close().catch(() => undefined);
    await rm(incomingPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Removes partial streams a hub that stopped mid-transfer left behind. Such a
 * file is not a blob: it has no content-addressed name, no row references it,
 * and retention (which works from row blob keys) neither counts nor deletes it,
 * so without this sweep it would sit in the checkpoint directory for good.
 *
 * Age is by modification time, so a stream still writing is never touched.
 * Returns how many files it removed. Per-file failures are ignored: a file that
 * vanished or cannot be removed is tried again on the next stream.
 *
 * // Usage: await sweepStaleIncomingBlobs(join(checkpointDir, '.incoming'), Date.now())
 */
export async function sweepStaleIncomingBlobs(incomingDir: string, now: number): Promise<number> {
  const names = await readdir(incomingDir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith(INCOMING_SUFFIX)) continue;
    const path = join(incomingDir, name);
    const modifiedAt = await stat(path).then(
      (info) => info.mtimeMs,
      () => undefined
    );
    if (modifiedAt === undefined || now - modifiedAt < INCOMING_STALE_AFTER_MS) continue;
    if (
      await rm(path, { force: true }).then(
        () => true,
        () => false
      )
    )
      removed += 1;
  }
  return removed;
}

export async function readCheckpointBlob(blobKey: string): Promise<Uint8Array | null> {
  const path = blobPathForKey(blobKey);
  if (!(await Bun.file(path).exists())) return null;
  return Bun.file(path).bytes();
}

/**
 * Reads a blob as consecutive slices of at most `chunkBytes`, so a large blob
 * crosses the wire without ever being loaded whole. Yields nothing for an empty
 * blob; throws when the blob is gone, so a missing file is never mistaken for an
 * empty one.
 *
 * // Usage: for await (const chunk of readCheckpointBlobChunks(blobKey, 1024 * 1024)) { ... }
 */
export async function* readCheckpointBlobChunks(
  blobKey: string,
  chunkBytes: number
): AsyncGenerator<Uint8Array> {
  const file = Bun.file(blobPathForKey(blobKey));
  if (!(await file.exists())) {
    throw new Error(`Checkpoint blob ${blobKey} is no longer available.`);
  }
  const size = file.size;
  for (let offset = 0; offset < size; offset += chunkBytes) {
    yield await file.slice(offset, Math.min(offset + chunkBytes, size)).bytes();
  }
}

/**
 * Stored size of a blob taken from its directory entry, so retention accounting
 * never loads blob contents into memory. `0` when the blob is already gone.
 */
export function checkpointBlobSize(blobKey: string): number {
  return Bun.file(blobPathForKey(blobKey)).size;
}

/** Whether the blob's file is still on disk. */
export function checkpointBlobExists(blobKey: string): Promise<boolean> {
  return Bun.file(blobPathForKey(blobKey)).exists();
}

export async function deleteCheckpointBlobIfUnreferenced(
  blobKey: string,
  isStillReferenced: (key: string) => Promise<boolean>
): Promise<void> {
  if (await isStillReferenced(blobKey)) return;
  // A blob that is already gone is removed; any other failure reaches the caller.
  await rm(blobPathForKey(blobKey), { force: true });
}
