/**
 * Qualification for the snapshot methods a real Rust runtime serves through
 * the Hub, held to the answers the retired in-process TypeScript runtime gave
 * for the same calls. The Rust connection is always a compiled child.
 *
 * ## Assertion inventory
 *
 * | Retired TypeScript assertion or implementation | Hub-level evidence here |
 * | --- | --- |
 * | `apps/runtime/src/services/snapshot.ts` capture and hash | exact UTF-8 and binary bytes, SHA-256 hashes, in-root symlink or junction traversal, directories, and absent paths agree over the real wire |
 * | `apps/runtime/tests/unit/services/snapshot.test.ts` snapshot size refusal | a capture past the requested or default limit reports a typed refusal naming its size and the limit, and leaves the file intact; the retired fixed 8 MiB ceiling is now that configurable limit, with files past the inline size moving as staged chunks |
 * | `apps/runtime/src/services/snapshot.ts` reverse replay | create removal, byte restoration, ordinary moves, and available Linux cross-device moves leave matching isolated trees |
 * | `apps/runtime/src/services/snapshot.ts` base64 decoding | unpadded, non-alphabet, and malformed base64 strings are refused and leave the file intact (the retired runtime restored whatever they decoded to) |
 * | `apps/runtime/src/services/snapshot.ts` `alreadyReverted` | completed retries converge, a repeated path replay lands at its earliest bytes, contents that no step of the undo leaves refuse untouched, and a revert that stopped partway resumes (the retired runtime refused that) |
 * | `apps/runtime/tests/unit/services/snapshot.test.ts` containment | a symlink on Unix or junction on Windows cannot make `snapshot.revert` escape its root |
 * | `apps/runtime/src/services/snapshot.ts` `restoreBytes` | a restored file is immediately fresh for a same-chat overwrite |
 *
 * Each case runs in its own scratch tree. Answers that name a scratch path —
 * the size refusal and the containment refusal — are recorded with that path
 * substituted back in; everything else is recorded verbatim.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { RemoteError } from '@mangostudio/protocol';
import { rejectionOf } from '@mangostudio/protocol/testing';
import {
  PathAccessError,
  RUNTIME_ABSENT_HASH,
  RuntimeSnapshotConflictError,
  type RuntimeSnapshotRevertParams,
  SNAPSHOT_CHUNK_MAX_BYTES,
  SNAPSHOT_DEFAULT_MAX_BYTES,
} from '@mangostudio/shared/runtime-contract';

import type { RuntimeClient } from '../../../src/services/runtime-client/runtime-client';
import { recordedFileAccess } from '../../support/recorded-file-access';
import { removeFixtureDir } from '../../support/remove-fixture-dir';
import {
  cleanupMangoHome,
  resolveRustRuntimeBinary,
  scratchMangoHome,
} from '../../support/rust-runtime-binary';
import {
  type SpawnedRustRuntimeClient,
  spawnRustRuntimeClient,
} from '../../support/rust-runtime-client';

const binary = resolveRustRuntimeBinary();

/** A cross-device move needs Linux's tmpfs on another device than the temp directory. */
function probeCrossDeviceFixture(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    accessSync('/dev/shm', constants.W_OK);
    return statSync('/dev/shm').dev !== statSync(tmpdir()).dev;
  } catch {
    return false;
  }
}

const hasCrossDeviceFixture = probeCrossDeviceFixture();
/** A debug-profile runtime moves 20 MiB in chunks slower than bun's 5 s default allows. */
const LARGE_TRANSFER_TIMEOUT_MS = 60_000;

interface CrossDevicePaths {
  readonly sourceRoot: string;
  readonly destinationRoot: string;
}

interface ReversalFixture {
  readonly chatId: string;
  readonly createPath: string;
  readonly restorePath: string;
  readonly movedFrom: string;
  readonly movedTo: string;
  readonly createdBytes: Uint8Array;
  readonly restoredBytes: Uint8Array;
  readonly movedBytes: Uint8Array;
  readonly expected: RuntimeSnapshotRevertParams['expected'];
  readonly operations: RuntimeSnapshotRevertParams['operations'];
}

function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function base64Of(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Awaits `call`'s rejection and asserts the reason is a `type`. */
async function rejectionFrom<T extends Error>(
  type: abstract new (...args: never[]) => T,
  call: () => Promise<unknown>
): Promise<T> {
  const reason = await rejectionOf(call());
  expect(reason).toBeInstanceOf(type);
  return reason as T;
}

async function assertBytes(path: string, expected: Uint8Array): Promise<void> {
  expect(await readFile(path)).toEqual(Buffer.from(expected));
}

describe.skipIf(!binary.available)('Rust snapshot methods match the TypeScript runtime', () => {
  let root: string;
  let home: string;
  let previousHome: string | undefined;
  let runtime: SpawnedRustRuntimeClient | undefined;
  let rust: RuntimeClient;
  const crossDeviceRoots: string[] = [];

  async function fixtureRoot(label: string): Promise<string> {
    return await realpath(await mkdtemp(join(root, `${label}-`)));
  }

  async function crossDeviceFixture(label: string): Promise<CrossDevicePaths> {
    const destinationParent = await mkdtemp('/dev/shm/mango-rust-snapshot-compat-');
    crossDeviceRoots.push(destinationParent);
    const destinationRoot = join(destinationParent, 'rust');
    await mkdir(destinationRoot);
    return { sourceRoot: await fixtureRoot(label), destinationRoot };
  }

  async function reversalFixture(root: string): Promise<ReversalFixture> {
    const chatId = 'snapshot-reversal';
    const createdBytes = Buffer.from('created \u{1F95D}\r\n', 'utf8');
    const restoredBytes = Buffer.from([0x00, 0xff, 0x63, 0x61, 0x66, 0xc3, 0xa9, 0x0a]);
    const afterRestore = Buffer.from('replaced \u{1F680}\n', 'utf8');
    const movedBytes = Buffer.from('move me \u{1F30D}\r\n', 'utf8');
    const createPath = join(root, 'created.txt');
    const restorePath = join(root, 'restore.bin');
    const movedFrom = join(root, 'before-move.txt');
    const movedTo = join(root, 'after-move.txt');

    await Promise.all([
      writeFile(createPath, createdBytes),
      writeFile(restorePath, afterRestore),
      writeFile(movedTo, movedBytes),
    ]);

    return {
      chatId,
      createPath,
      restorePath,
      movedFrom,
      movedTo,
      createdBytes,
      restoredBytes,
      movedBytes,
      expected: [
        {
          path: createPath,
          afterHash: hashOf(createdBytes),
          revertedHash: RUNTIME_ABSENT_HASH,
        },
        {
          path: restorePath,
          afterHash: hashOf(afterRestore),
          revertedHash: hashOf(restoredBytes),
        },
        {
          path: movedFrom,
          afterHash: RUNTIME_ABSENT_HASH,
          revertedHash: hashOf(movedBytes),
        },
        {
          path: movedTo,
          afterHash: hashOf(movedBytes),
          revertedHash: RUNTIME_ABSENT_HASH,
        },
      ],
      operations: [
        { type: 'create', path: createPath },
        { type: 'restore', path: restorePath, contentBase64: base64Of(restoredBytes) },
        {
          type: 'move',
          path: movedFrom,
          movedTo,
          contentBase64: base64Of(movedBytes),
        },
      ],
    };
  }

  async function assertReversal(client: RuntimeClient, fixture: ReversalFixture): Promise<void> {
    const params = {
      chatId: fixture.chatId,
      expected: fixture.expected,
      operations: fixture.operations,
    };
    expect(await client.snapshot.revert(params)).toEqual({ revertedFiles: 3 });
    expect(await client.snapshot.revert(params)).toEqual({ revertedFiles: 3 });
    await expect(Bun.file(fixture.createPath).exists()).resolves.toBe(false);
    await assertBytes(fixture.restorePath, fixture.restoredBytes);
    await expect(Bun.file(fixture.movedFrom).exists()).resolves.toBe(true);
    await assertBytes(fixture.movedFrom, fixture.movedBytes);
    await expect(Bun.file(fixture.movedTo).exists()).resolves.toBe(false);

    const afterRestore = 'fresh after restore\n';
    expect(
      await client.fs.writeFile({
        chatId: fixture.chatId,
        captureSnapshot: false,
        inputPath: basename(fixture.restorePath),
        resolvedPath: fixture.restorePath,
        content: afterRestore,
      })
    ).toMatchObject({
      result: { created: false, bytesWritten: Buffer.byteLength(afterRestore) },
      mutations: [],
    });
    expect(await Bun.file(fixture.restorePath).text()).toBe(afterRestore);
  }

  beforeAll(async () => {
    previousHome = process.env.MANGO_HOME;
    home = await scratchMangoHome('snapshot-compat');
    process.env.MANGO_HOME = home;
    root = await mkdtemp(join(tmpdir(), 'mango-rust-snapshot-compat-'));
    runtime = await spawnRustRuntimeClient(binary.path, 'snapshot-compat');
    rust = runtime.client;
  }, 30_000);

  afterAll(async () => {
    await runtime?.close();
    if (previousHome === undefined) delete process.env.MANGO_HOME;
    else process.env.MANGO_HOME = previousHome;
    if (home) await cleanupMangoHome(home);
    await Promise.all(
      crossDeviceRoots.map((path) => removeFixtureDir({ role: 'rust-snapshot-compat', path: path }))
    );
    if (root) await removeFixtureDir({ role: 'rust-snapshot-compat', path: root });
  });

  it('captures exact binary and Unicode bytes through an in-root link, hashes them, and preserves absence', async () => {
    const directory = await mkdtemp(join(root, 'read-only-'));
    const bytes = Buffer.from([
      0x00, 0xff, 0x63, 0x61, 0x66, 0xc3, 0xa9, 0x20, 0xf0, 0x9f, 0x9a, 0x80, 0x0d, 0x0a,
    ]);
    const targetDirectory = join(directory, 'target');
    const linkDirectory = join(directory, 'in-root-link');
    await mkdir(targetDirectory);
    await symlink(
      targetDirectory,
      linkDirectory,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const path = join(targetDirectory, 'binary-unicode.bin');
    const linkedPath = join(linkDirectory, 'binary-unicode.bin');
    const absent = join(directory, 'absent.bin');
    const missingParent = join(directory, 'missing', 'parent', 'absent.bin');
    await writeFile(path, bytes);

    const expectedCapture = {
      exists: true,
      contentBase64: base64Of(bytes),
      hash: hashOf(bytes),
      ...(await recordedFileAccess(path)),
    };
    // Recorded from the TypeScript runtime: a directory is not a capturable file.
    const expectedDirectoryCapture = { exists: false };
    const expectedDirectoryHash = { hash: null };

    expect(await rust.snapshot.capture({ path })).toEqual(expectedCapture);
    expect(await rust.snapshot.hash({ path })).toMatchObject({ hash: hashOf(bytes) });
    expect(await rust.snapshot.capture({ path: linkedPath })).toEqual(expectedCapture);
    expect(await rust.snapshot.hash({ path: linkedPath })).toMatchObject({
      hash: hashOf(bytes),
    });
    expect(await rust.snapshot.capture({ path: absent })).toEqual({ exists: false });
    expect(await rust.snapshot.hash({ path: absent })).toEqual({ hash: null });
    expect(await rust.snapshot.capture({ path: missingParent })).toEqual({ exists: false });
    expect(await rust.snapshot.hash({ path: missingParent })).toEqual({ hash: null });
    expect(await rust.snapshot.capture({ path: targetDirectory })).toEqual(
      expectedDirectoryCapture
    );
    expect(await rust.snapshot.hash({ path: targetDirectory })).toEqual(expectedDirectoryHash);
  });

  it('reports the size, modification time and link-ness of the entry a hash describes', async () => {
    const directory = await mkdtemp(join(root, 'stat-'));
    const path = join(directory, 'regular.bin');
    const bytes = new Uint8Array([1, 2, 3]);
    await writeFile(path, bytes);

    const regular = await rust.snapshot.hash({ path });
    expect(regular).toMatchObject({ hash: hashOf(bytes), size: 3, symlink: false });
    const modifiedAtMs = regular.modifiedAtMs ?? Number.NaN;
    const onDisk = (await stat(path)).mtimeMs;
    expect(
      Math.abs(modifiedAtMs - onDisk),
      `expected modifiedAtMs within 5 ms of the file's mtime ${onDisk} | received ${modifiedAtMs}`
    ).toBeLessThan(5);

    // The hash follows a link; the flag is how a caller tells it did.
    if (process.platform !== 'win32') {
      const linkPath = join(directory, 'link.bin');
      await symlink(path, linkPath);
      expect(await rust.snapshot.hash({ path: linkPath })).toMatchObject({
        hash: hashOf(bytes),
        symlink: true,
      });
    }
    expect(await rust.snapshot.hash({ path: join(directory, 'absent.bin') })).toEqual({
      hash: null,
    });
  });

  it('rejects a snapshot above the requested byte limit, naming its size and the limit', async () => {
    const directory = await mkdtemp(join(root, 'limit-'));
    const path = join(directory, 'too-large.bin');
    const limitBytes = 1024 * 1024;
    const sizeBytes = limitBytes + 1;
    await writeFile(path, new Uint8Array(sizeBytes));

    const actual = await rejectionFrom(RemoteError, () =>
      rust.snapshot.capture({ path, snapshotMaxBytes: limitBytes })
    );
    expect({
      name: actual.name,
      message: actual.message,
      code: actual.code,
      details: actual.details,
    }).toEqual({
      name: 'RemoteError',
      message: `Cannot checkpoint "${path}": it is ${sizeBytes} bytes, past the ${limitBytes}-byte checkpoint limit, so it was left unchanged.`,
      code: 'INTERNAL',
      details: { kind: 'snapshot_too_large', resolvedPath: path, sizeBytes, limitBytes },
    });
    expect((await stat(path)).size).toBe(sizeBytes);
  });

  it('rejects a snapshot above the default limit without reading the file', async () => {
    const directory = await mkdtemp(join(root, 'default-limit-'));
    const path = join(directory, 'sparse.bin');
    const sizeBytes = SNAPSHOT_DEFAULT_MAX_BYTES + 1;
    // Sparse: the runtime refuses on size alone, so no 128 MiB is ever written.
    await writeFile(path, '');
    await truncate(path, sizeBytes);

    const actual = await rejectionFrom(RemoteError, () => rust.snapshot.capture({ path }));
    expect(actual.details).toEqual({
      kind: 'snapshot_too_large',
      resolvedPath: path,
      sizeBytes,
      limitBytes: SNAPSHOT_DEFAULT_MAX_BYTES,
    });
  });

  it(
    'checkpoints a 20 MiB file through staged chunks and restores it byte-identical',
    async () => {
      const directory = await realpath(await mkdtemp(join(root, 'large-')));
      const path = join(directory, 'large.bin');
      const bytes = Buffer.alloc(20 * 1024 * 1024 + 3);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 131) % 251;
      await writeFile(path, bytes);

      const captured = await rust.snapshot.capture({ path });
      expect(captured).toEqual({
        exists: true,
        hash: hashOf(bytes),
        sizeBytes: bytes.length,
        stagedId: expect.any(String),
        ...(await recordedFileAccess(path)),
      });
      const stagedId = captured.stagedId as string;

      const pulled: Buffer[] = [];
      for (let offset = 0; offset < bytes.length;) {
        const { contentBase64 } = await rust.snapshot.readChunk({
          stagedId,
          offset,
          length: SNAPSHOT_CHUNK_MAX_BYTES,
        });
        const chunk = Buffer.from(contentBase64, 'base64');
        expect(chunk.length).toBeLessThanOrEqual(SNAPSHOT_CHUNK_MAX_BYTES);
        pulled.push(chunk);
        offset += chunk.length;
      }
      expect(hashOf(Buffer.concat(pulled))).toBe(hashOf(bytes));
      await rust.snapshot.release({ stagedId });

      const uploadId = crypto.randomUUID();
      for (let offset = 0; offset < bytes.length; offset += SNAPSHOT_CHUNK_MAX_BYTES) {
        await rust.snapshot.stageChunk({
          stagedId: uploadId,
          offset,
          contentBase64: bytes
            .subarray(offset, offset + SNAPSHOT_CHUNK_MAX_BYTES)
            .toString('base64'),
        });
      }
      const changed = Buffer.from('changed after the mutation');
      await writeFile(path, changed);
      expect(
        await rust.snapshot.revert({
          chatId: 'snapshot-large',
          containmentRoot: directory,
          expected: [{ path, afterHash: hashOf(changed), revertedHash: hashOf(bytes) }],
          operations: [{ type: 'restore', path, stagedId: uploadId, hash: hashOf(bytes) }],
        })
      ).toEqual({ revertedFiles: 1 });
      await rust.snapshot.release({ stagedId: uploadId });

      const restored = await readFile(path);
      expect(restored.length).toBe(bytes.length);
      expect(hashOf(restored)).toBe(hashOf(bytes));
    },
    LARGE_TRANSFER_TIMEOUT_MS
  );

  it('refuses a revert whose staged upload does not match its hash, changing nothing', async () => {
    const directory = await realpath(await mkdtemp(join(root, 'corrupt-upload-')));
    const path = join(directory, 'file.bin');
    const changed = Buffer.from('changed after the mutation');
    await writeFile(path, changed);
    const uploaded = Buffer.alloc(2 * 1024 * 1024, 7);
    const uploadId = crypto.randomUUID();
    for (let offset = 0; offset < uploaded.length; offset += SNAPSHOT_CHUNK_MAX_BYTES) {
      await rust.snapshot.stageChunk({
        stagedId: uploadId,
        offset,
        contentBase64: uploaded
          .subarray(offset, offset + SNAPSHOT_CHUNK_MAX_BYTES)
          .toString('base64'),
      });
    }

    const error = await rejectionFrom(RemoteError, () =>
      rust.snapshot.revert({
        chatId: 'snapshot-corrupt-upload',
        containmentRoot: directory,
        expected: [{ path, afterHash: hashOf(changed) }],
        operations: [
          { type: 'restore', path, stagedId: uploadId, hash: hashOf(Buffer.from('other bytes')) },
        ],
      })
    );
    expect(error.details?.kind).toBe('snapshot_stage_corrupt');
    expect(await readFile(path)).toEqual(changed);
    await rust.snapshot.release({ stagedId: uploadId });
  });

  it('reverses create, restore, and move operations in isolated trees, then accepts a retry', async () => {
    await assertReversal(rust, await reversalFixture(await fixtureRoot('reversal')));
  });

  it.skipIf(!hasCrossDeviceFixture).each(['short', 'long'] as const)(
    'moves a snapshot with a %s source name back across Linux filesystems',
    async (nameLength) => {
      const fixture = await crossDeviceFixture('cross-device-move');
      const bytes = Buffer.from('cross-device \u{1F30D}\n', 'utf8');

      async function assertCrossDeviceMove(
        client: RuntimeClient,
        paths: CrossDevicePaths
      ): Promise<void> {
        const source = join(paths.sourceRoot, 'before-move.txt');
        const destination = join(
          paths.destinationRoot,
          nameLength === 'long' ? 'm'.repeat(234) : 'after-move.txt'
        );
        await writeFile(destination, bytes);
        expect(
          await client.snapshot.revert({
            chatId: 'snapshot-cross-device-move',
            expected: [
              {
                path: source,
                afterHash: RUNTIME_ABSENT_HASH,
                revertedHash: hashOf(bytes),
              },
              {
                path: destination,
                afterHash: hashOf(bytes),
                revertedHash: RUNTIME_ABSENT_HASH,
              },
            ],
            operations: [
              {
                type: 'move',
                path: source,
                movedTo: destination,
                contentBase64: base64Of(bytes),
              },
            ],
          })
        ).toEqual({ revertedFiles: 1 });
        await assertBytes(source, bytes);
        await expect(Bun.file(destination).exists()).resolves.toBe(false);
      }

      await assertCrossDeviceMove(rust, fixture);
    }
  );

  // root ignores the directory mode that denies the removal.
  it.skipIf(!hasCrossDeviceFixture || process.getuid?.() === 0)(
    'can retry a cross-device revert after source removal is denied',
    async () => {
      const fixture = await crossDeviceFixture('cross-device-retry');
      const bytes = Buffer.from('retained until the reverse move commits');

      async function assertRetry(client: RuntimeClient, paths: CrossDevicePaths): Promise<void> {
        const path = join(paths.sourceRoot, 'before.txt');
        const movedTo = join(paths.destinationRoot, 'after.txt');
        const sourceMode = (await stat(paths.destinationRoot)).mode & 0o7777;
        await writeFile(movedTo, bytes);
        const params: RuntimeSnapshotRevertParams = {
          chatId: 'cross-device-retry',
          expected: [
            { path, afterHash: RUNTIME_ABSENT_HASH, revertedHash: hashOf(bytes) },
            { path: movedTo, afterHash: hashOf(bytes), revertedHash: RUNTIME_ABSENT_HASH },
          ],
          operations: [{ type: 'move', path, movedTo, contentBase64: base64Of(bytes) }],
        };
        try {
          await chmod(paths.destinationRoot, 0o555);
          const error = await rejectionFrom(Error, () => client.snapshot.revert(params));
          expect(error.message).toMatch(/permission denied|EACCES/i);
          await assertBytes(movedTo, bytes);
          expect(await client.snapshot.capture({ path })).toEqual({ exists: false });
        } finally {
          await chmod(paths.destinationRoot, sourceMode);
        }
        expect(await client.snapshot.revert(params)).toEqual({ revertedFiles: 1 });
        await assertBytes(path, bytes);
        expect(await client.snapshot.capture({ path: movedTo })).toEqual({ exists: false });
      }

      await assertRetry(rust, fixture);
    }
  );

  it.skipIf(!hasCrossDeviceFixture)(
    'reports a taken name as a conflict in a cross-device revert',
    async () => {
      const fixture = await crossDeviceFixture('cross-device-collision');
      const movedBytes = Buffer.from('captured source');
      const occupiedBytes = Buffer.from('existing destination');

      async function assertCollision(
        client: RuntimeClient,
        paths: CrossDevicePaths
      ): Promise<void> {
        const path = join(paths.sourceRoot, 'occupied.txt');
        const movedTo = join(paths.destinationRoot, 'moved.txt');
        await writeFile(path, occupiedBytes);
        await writeFile(movedTo, movedBytes);
        const error = await rejectionFrom(Error, () =>
          client.snapshot.revert({
            chatId: 'cross-device-collision',
            expected: [
              { path, afterHash: hashOf(occupiedBytes) },
              { path: movedTo, afterHash: hashOf(movedBytes) },
            ],
            operations: [{ type: 'move', path, movedTo, contentBase64: base64Of(movedBytes) }],
          })
        );
        expect(error).toBeInstanceOf(RuntimeSnapshotConflictError);
        expect((error as RuntimeSnapshotConflictError).resolvedPath).toBe(path);
        await assertBytes(path, occupiedBytes);
        await assertBytes(movedTo, movedBytes);
      }

      await assertCollision(rust, fixture);
    }
  );

  it('treats an empty containment root as omitted during replay', async () => {
    const directory = await fixtureRoot('empty-containment');
    const bytes = Buffer.from('created');
    const path = join(directory, 'created.txt');
    await writeFile(path, bytes);
    expect(
      await rust.snapshot.revert({
        chatId: 'empty-containment',
        containmentRoot: '',
        expected: [{ path, afterHash: hashOf(bytes) }],
        operations: [{ type: 'create', path }],
      })
    ).toEqual({ revertedFiles: 1 });
    expect(await rust.snapshot.capture({ path })).toEqual({ exists: false });
  });

  it('refuses unpadded and malformed base64 strings, and restores into a missing parent', async () => {
    const afterBytes = Buffer.from('after\n');

    async function assertBase64Restore(client: RuntimeClient, root: string): Promise<void> {
      for (const [index, contentBase64] of [
        'Y2Fmw6k',
        'Y2Fmw6k=\n%',
        '%%%',
        '\u0154Q==',
        '\uff34Q==',
        '\ud83d\udc96TQ==',
        'T\u013dQ==',
      ].entries()) {
        const path = join(root, `base64-${index}.bin`);
        await writeFile(path, afterBytes);
        const refusal = await rejectionOf(
          client.snapshot.revert({
            chatId: 'snapshot-base64',
            expected: [{ path, afterHash: hashOf(afterBytes) }],
            operations: [{ type: 'restore', path, contentBase64 }],
          })
        );
        expect(refusal).toMatchObject({
          message: expect.stringContaining('expected standard base64'),
        });
        await assertBytes(path, afterBytes);
      }

      const missingParentPath = join(root, 'missing', 'parent', 'restored.bin');
      const restoredBytes = Buffer.from('created parent\n');
      expect(
        await client.snapshot.revert({
          chatId: 'snapshot-missing-parent',
          expected: [
            {
              path: missingParentPath,
              afterHash: RUNTIME_ABSENT_HASH,
              revertedHash: hashOf(restoredBytes),
            },
          ],
          operations: [
            {
              type: 'restore',
              path: missingParentPath,
              contentBase64: base64Of(restoredBytes),
            },
          ],
        })
      ).toEqual({ revertedFiles: 1 });
      await assertBytes(missingParentPath, restoredBytes);
    }

    await assertBase64Restore(rust, await fixtureRoot('base64'));
  });

  it('restores a moved file that is gone and never overwrites one on the way back', async () => {
    const movedBytes = Buffer.from('moved bytes\n');
    const collisionBytes = Buffer.from('do not overwrite\n');

    async function assertMoveEdges(client: RuntimeClient, root: string): Promise<void> {
      const missingSource = join(root, 'missing-source.txt');
      const missingDestination = join(root, 'missing-destination.txt');
      // Nothing is left to move back, but the content to restore is known.
      const restored = await client.snapshot.revert({
        chatId: 'snapshot-missing-move',
        expected: [
          {
            path: missingSource,
            afterHash: RUNTIME_ABSENT_HASH,
            revertedHash: hashOf(movedBytes),
          },
          {
            path: missingDestination,
            afterHash: RUNTIME_ABSENT_HASH,
            revertedHash: RUNTIME_ABSENT_HASH,
          },
        ],
        operations: [
          {
            type: 'move',
            path: missingSource,
            movedTo: missingDestination,
            contentBase64: base64Of(movedBytes),
          },
        ],
      });
      expect(restored).toEqual({ revertedFiles: 1 });
      await assertBytes(missingSource, movedBytes);
      await expect(Bun.file(missingDestination).exists()).resolves.toBe(false);

      const collisionPath = join(root, 'collision.txt');
      const destinationPath = join(root, 'moved.txt');
      await Promise.all([
        writeFile(collisionPath, collisionBytes),
        writeFile(destinationPath, movedBytes),
      ]);
      const collisionError = await rejectionFrom(Error, () =>
        client.snapshot.revert({
          chatId: 'snapshot-move-collision',
          expected: [
            { path: collisionPath, afterHash: hashOf(collisionBytes) },
            { path: destinationPath, afterHash: hashOf(movedBytes) },
          ],
          operations: [
            {
              type: 'move',
              path: collisionPath,
              movedTo: destinationPath,
              contentBase64: base64Of(movedBytes),
            },
          ],
        })
      );
      expect(collisionError).toBeInstanceOf(RuntimeSnapshotConflictError);
      expect((collisionError as RuntimeSnapshotConflictError).resolvedPath).toBe(collisionPath);
      await assertBytes(collisionPath, collisionBytes);
      await assertBytes(destinationPath, movedBytes);
    }

    await assertMoveEdges(rust, await fixtureRoot('move-edges'));
  });

  it('replays repeated paths to their earliest bytes and resumes only from a state the undo can leave', async () => {
    const before = Buffer.from('first \u{1F34A}\n', 'utf8');
    const middle = Buffer.from('second \u{1F352}\n', 'utf8');
    const after = Buffer.from('third \u{1FAD0}\n', 'utf8');

    async function assertRepeatedReplay(client: RuntimeClient, root: string): Promise<void> {
      const path = join(root, 'repeated.txt');
      await writeFile(path, after);
      const params = {
        chatId: 'snapshot-replay',
        expected: [{ path, afterHash: hashOf(after), revertedHash: hashOf(before) }],
        operations: [
          { type: 'restore' as const, path, contentBase64: base64Of(middle) },
          { type: 'restore' as const, path, contentBase64: base64Of(before) },
        ],
      };
      expect(await client.snapshot.revert(params)).toEqual({ revertedFiles: 1 });
      await assertBytes(path, before);
      expect(await client.snapshot.revert(params)).toEqual({ revertedFiles: 1 });
    }

    const directory = await fixtureRoot('replay');
    await assertRepeatedReplay(rust, directory);

    const restoredPath = join(directory, 'already-reverted.txt');
    const pendingPath = join(directory, 'still-pending.txt');
    const beforeBytes = Buffer.from('before\n');
    const afterBytes = Buffer.from('after\n');
    const mixedState = (operations: RuntimeSnapshotRevertParams['operations']) => ({
      chatId: 'snapshot-mixed-state',
      expected: [restoredPath, pendingPath].map((path) => ({
        path,
        afterHash: hashOf(afterBytes),
        revertedHash: hashOf(beforeBytes),
      })),
      operations,
    });
    await Promise.all([writeFile(restoredPath, beforeBytes), writeFile(pendingPath, afterBytes)]);

    // No step of undoing this move leaves these two contents together.
    const error = await rejectionFrom(Error, () =>
      rust.snapshot.revert(
        mixedState([
          {
            type: 'move',
            path: restoredPath,
            movedTo: pendingPath,
            contentBase64: base64Of(beforeBytes),
          },
        ])
      )
    );
    expect(error).toBeInstanceOf(RuntimeSnapshotConflictError);
    expect((error as RuntimeSnapshotConflictError).resolvedPath).toBe(restoredPath);
    await assertBytes(restoredPath, beforeBytes);
    await assertBytes(pendingPath, afterBytes);

    // Without one the files are independent, and the retry finishes the rest.
    const retry = mixedState([
      { type: 'restore', path: pendingPath, contentBase64: base64Of(beforeBytes) },
      { type: 'restore', path: restoredPath, contentBase64: base64Of(beforeBytes) },
    ]);
    expect(await rust.snapshot.revert(retry)).toEqual({ revertedFiles: 2 });
    await assertBytes(restoredPath, beforeBytes);
    await assertBytes(pendingPath, beforeBytes);
  });

  it('rejects symlink or junction escapes before a revert can modify outside files', async () => {
    const directory = await mkdtemp(join(root, 'containment-'));
    const outside = await mkdtemp(join(root, 'outside-'));
    const escapeLink = join(
      directory,
      process.platform === 'win32' ? 'outside-junction' : 'outside-link'
    );
    await symlink(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedPath = join(escapeLink, 'planted.txt');
    const params = {
      chatId: 'snapshot-containment',
      containmentRoot: directory,
      expected: [{ path: escapedPath, afterHash: RUNTIME_ABSENT_HASH }],
      operations: [{ type: 'create' as const, path: escapedPath }],
    };

    const actual = await rejectionFrom(PathAccessError, () => rust.snapshot.revert(params));
    expect({ name: actual.name, message: actual.message, kind: actual.kind }).toEqual({
      name: 'PathAccessError',
      message: `Path "${escapedPath}" is outside the chat working directory. Use a path inside "${directory}".`,
      kind: 'path_access',
    });
    await expect(Bun.file(escapedPath).exists()).resolves.toBe(false);
  });
});
