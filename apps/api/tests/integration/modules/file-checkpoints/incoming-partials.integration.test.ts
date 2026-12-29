/**
 * Partial blob streams a hub left behind (issue #762). A transfer that dies
 * between its first chunk and the rename to the content hash leaves a `.part`
 * file in `.incoming`. No row names it, so retention cannot see it: only a
 * sweep by age removes it.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../../src/db/database';
import { getConfig } from '../../../../src/lib/config';
import { enforceChatRetention } from '../../../../src/modules/file-checkpoints/application/enforce-chat-retention';
import {
  hashCheckpointBytes,
  INCOMING_STALE_AFTER_MS,
  storeCheckpointBlob,
  storeCheckpointBlobStream,
  sweepStaleIncomingBlobs,
} from '../../../../src/modules/file-checkpoints/infrastructure/checkpoint-blob-store';
import { insertCheckpointRow } from '../../../../src/modules/file-checkpoints/infrastructure/checkpoint-repository';
import { finishPendingRemovals } from '../../../../src/modules/removals/application/pending-removals';
import { insertTestChat, insertTestMessage, insertTestUser } from '../../../support/factories';
import { removeFixtureDir } from '../../../support/remove-fixture-dir';

let incomingDir: string;
let created: string[];

beforeEach(async () => {
  incomingDir = join(getConfig().checkpoints.dir, '.incoming');
  await mkdir(incomingDir, { recursive: true });
  created = [];
});

afterEach(async () => {
  await Promise.all(created.map((path) => rm(path, { force: true })));
});

/** Puts a file in `.incoming` last modified `ageMs` ago. */
async function plantIncoming(name: string, ageMs: number): Promise<string> {
  const path = join(incomingDir, name);
  await writeFile(path, 'partial bytes');
  const modifiedAt = new Date(Date.now() - ageMs);
  await utimes(path, modifiedAt, modifiedAt);
  created.push(path);
  return path;
}

describe('sweepStaleIncomingBlobs', () => {
  it('removes a partial stream untouched past the stale age and keeps a fresh one', async () => {
    const stale = await plantIncoming(`${randomUUID()}.part`, INCOMING_STALE_AFTER_MS + 60_000);
    const fresh = await plantIncoming(`${randomUUID()}.part`, INCOMING_STALE_AFTER_MS / 2);

    const removed = await sweepStaleIncomingBlobs(incomingDir, Date.now());

    expect(existsSync(stale), `expected stale partial removed | path: ${stale}`).toBe(false);
    expect(existsSync(fresh), `expected fresh partial kept | path: ${fresh}`).toBe(true);
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  it('leaves a file that is not a partial stream alone, however old', async () => {
    const other = await plantIncoming(`${randomUUID()}.keep`, 10 * INCOMING_STALE_AFTER_MS);

    await sweepStaleIncomingBlobs(incomingDir, Date.now());

    expect(existsSync(other), `expected non-.part file kept | path: ${other}`).toBe(true);
  });

  it('does nothing when the directory does not exist', async () => {
    expect(await sweepStaleIncomingBlobs(join(incomingDir, 'missing'), Date.now())).toBe(0);
  });
});

describe('a blob stream', () => {
  it('sweeps the partial streams an earlier hub abandoned', async () => {
    const stale = await plantIncoming(`${randomUUID()}.part`, 2 * INCOMING_STALE_AFTER_MS);

    await storeCheckpointBlobStream([new TextEncoder().encode('fresh blob')]);

    expect(existsSync(stale), `expected stale partial removed | path: ${stale}`).toBe(false);
  });

  it('does not remove its own file or a stored blob while sweeping', async () => {
    const blobKey = await storeCheckpointBlob(new TextEncoder().encode(randomUUID()));
    const blobPath = join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey);
    created.push(blobPath);
    const streamed = await storeCheckpointBlobStream([new TextEncoder().encode(randomUUID())]);
    const streamedPath = join(
      getConfig().checkpoints.dir,
      streamed.blobKey.slice(0, 2),
      streamed.blobKey
    );
    created.push(streamedPath);

    expect(existsSync(blobPath)).toBe(true);
    expect(existsSync(streamedPath)).toBe(true);
  });
});

describe('a truncated file under a blob name', () => {
  /** Leaves what a hub that died mid-write left: the right name, half the bytes. */
  async function plantTruncatedBlob(bytes: Uint8Array): Promise<string> {
    const blobKey = hashCheckpointBytes(bytes);
    const path = join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes.subarray(0, Math.floor(bytes.byteLength / 2)));
    created.push(path);
    return path;
  }

  it('is replaced when the same bytes are stored again', async () => {
    const bytes = new TextEncoder().encode(randomUUID());
    const path = await plantTruncatedBlob(bytes);

    await storeCheckpointBlob(bytes);

    expect(new Uint8Array(await readFile(path))).toEqual(bytes);
  });

  it('is replaced when the same bytes are streamed again', async () => {
    const bytes = new TextEncoder().encode(randomUUID());
    const path = await plantTruncatedBlob(bytes);

    await storeCheckpointBlobStream([bytes]);

    expect(new Uint8Array(await readFile(path))).toEqual(bytes);
  });
});

describe('storing bytes', () => {
  it('leaves nothing under the blob name when the write is interrupted', async () => {
    const bytes = new TextEncoder().encode(randomUUID());
    const blobKey = hashCheckpointBytes(bytes);
    const path = join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey);
    created.push(path);
    // `.incoming` as a file refuses the temporary file, so the store fails
    // before its rename; a store that skips the temporary file would succeed.
    await removeFixtureDir({ role: 'incoming-partials', path: incomingDir });
    await writeFile(incomingDir, '');
    try {
      await expect(storeCheckpointBlob(bytes)).rejects.toThrow(/EEXIST|ENOTDIR/);
    } finally {
      await rm(incomingDir, { force: true });
    }

    expect(existsSync(path), `expected no blob after a failed store | path: ${path}`).toBe(false);
  });
});

describe('retention', () => {
  it('deletes the blobs it evicts and leaves a partial stream untouched', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const messageId = fixtures.uuid();
    await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
    // 300 MiB of sparse blob is past the 256 MiB per-chat budget, so retention evicts it.
    const blobKey = randomUUID().replaceAll('-', '').padEnd(64, '0');
    const blobPath = join(getConfig().checkpoints.dir, blobKey.slice(0, 2), blobKey);
    await mkdir(dirname(blobPath), { recursive: true });
    const handle = await open(blobPath, 'w');
    await handle.truncate(300 * 1024 * 1024);
    await handle.close();
    created.push(blobPath);
    await insertCheckpointRow(getDb(), {
      chatId: chat.id,
      messageId,
      environmentId: 'local',
      path: '/work/evicted.bin',
      op: 'edit',
      beforeHash: blobKey,
      afterHash: 'a'.repeat(64),
      movedTo: null,
      blobKey,
    });
    const partial = await plantIncoming(`${randomUUID()}.part`, 10 * INCOMING_STALE_AFTER_MS);

    await enforceChatRetention(getDb(), chat.id, () => false);

    expect(existsSync(blobPath), `expected retention to evict the blob | path: ${blobPath}`).toBe(
      false
    );
    expect(existsSync(partial), `expected retention to leave the partial | path: ${partial}`).toBe(
      true
    );
  });

  it('evicts the turn stored first, also after the clock is set back', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const messageIds: string[] = [];
    // One past the 50 messages a chat keeps, each stamped earlier than the one before.
    for (let index = 0; index < 51; index += 1) {
      const messageId = fixtures.uuid();
      messageIds.push(messageId);
      await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
      await insertCheckpointRow(getDb(), {
        chatId: chat.id,
        messageId,
        environmentId: 'local',
        path: `/work/${index}.txt`,
        op: 'edit',
        beforeHash: null,
        afterHash: 'a'.repeat(64),
        movedTo: null,
        blobKey: null,
      });
      await getDb()
        .updateTable('file_checkpoints')
        .set({ createdAt: 1_000 - index })
        .where('messageId', '=', messageId)
        .execute();
    }

    await enforceChatRetention(getDb(), chat.id, () => false);

    const kept = await getDb()
      .selectFrom('file_checkpoints')
      .select('messageId')
      .where('chatId', '=', chat.id)
      .execute();
    expect(kept.map((row) => row.messageId).sort()).toEqual(messageIds.slice(1).sort());
  });

  it('tries a blob it could not remove again', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    // Past the 50 messages a chat keeps, so the first one goes.
    const blobKeys: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const messageId = fixtures.uuid();
      await insertTestMessage(chat.id, { id: messageId, role: 'ai' });
      const blobKey = randomUUID().replaceAll('-', '').padEnd(64, '1');
      blobKeys.push(blobKey);
      await insertCheckpointRow(getDb(), {
        chatId: chat.id,
        messageId,
        environmentId: 'local',
        path: `/work/${index}.txt`,
        op: 'edit',
        beforeHash: blobKey,
        afterHash: 'a'.repeat(64),
        movedTo: null,
        blobKey,
      });
      await getDb()
        .updateTable('file_checkpoints')
        .set({ createdAt: index })
        .where('messageId', '=', messageId)
        .execute();
    }
    const [oldest = ''] = blobKeys;
    const blobPath = join(getConfig().checkpoints.dir, oldest.slice(0, 2), oldest);
    // A folder in its place is something `rm` refuses, on every platform.
    await mkdir(blobPath, { recursive: true });
    created.push(blobPath);

    await enforceChatRetention(getDb(), chat.id, () => false);
    const pending = await getDb().selectFrom('pending_removals').select('leftoversJson').execute();
    expect(JSON.stringify(pending), 'names still to remove').toContain(oldest);

    await removeFixtureDir({ role: 'blob-in-the-way', path: blobPath });
    await writeFile(blobPath, 'old contents');
    await finishPendingRemovals(getDb());

    expect(existsSync(blobPath), `expected a second try to remove | path: ${blobPath}`).toBe(false);
  });
});
