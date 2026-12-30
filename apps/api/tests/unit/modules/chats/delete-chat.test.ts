import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { KyselyPlugin } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { getConfig, loadConfigForTest } from '../../../../src/lib/config';
import {
  buildAttachmentStoragePath,
  writeAttachmentFile,
} from '../../../../src/modules/attachments/application/attachment-storage';
import { insertChatAttachment } from '../../../../src/modules/attachments/infrastructure/attachment-repository';
import { deleteChatUseCase } from '../../../../src/modules/chats/application/delete-chat';
import { finishPendingRemovals } from '../../../../src/modules/removals/application/pending-removals';
import { createChatWithFiles } from '../../../support/chat-files-fixture';
import { DiagnosticWarnCapture, expectHubLogEntry } from '../../../support/diagnostic-warn-capture';
import { insertTestChat, insertTestUser } from '../../../support/factories';
import {
  type GeneratedImageDirectory,
  insertImageMessage,
  insertImagePartCheckpointDelta,
  useGeneratedImageDirectory,
} from '../../../support/generated-image-fixtures';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

afterEach(() => {
  restoreRealtimeBus();
});

async function chatExists(chatId: string): Promise<boolean> {
  const row = await getDb()
    .selectFrom('chats')
    .select('id')
    .where('id', '=', chatId)
    .executeTakeFirst();
  return row !== undefined;
}

describe('deleteChatUseCase generated images', () => {
  let images: GeneratedImageDirectory;

  beforeEach(() => {
    images = useGeneratedImageDirectory();
  });

  afterEach(() => {
    images.cleanup();
  });

  it('removes the image files of the deleted chat and keeps files another chat still uses', async () => {
    const user = await insertTestUser();
    const doomed = await insertTestChat(user.id);
    const surviving = await insertTestChat(user.id);
    const doomedOnlyUrl = await images.save();
    const doomedPartUrl = await images.save();
    const sharedUrl = await images.save();
    const survivorUrl = await images.save();
    await insertImageMessage({
      chatId: doomed.id,
      userId: user.id,
      artifactImageUrl: doomedOnlyUrl,
    });
    await insertImageMessage({
      chatId: doomed.id,
      userId: user.id,
      parts: [{ type: 'generated_image', status: 'completed', imageUrl: doomedPartUrl }],
    });
    await insertImageMessage({ chatId: doomed.id, userId: user.id, artifactImageUrl: sharedUrl });
    // A message copied into another chat points at the same file.
    await insertImageMessage({ chatId: surviving.id, userId: user.id, legacyImageUrl: sharedUrl });
    await insertImageMessage({
      chatId: surviving.id,
      userId: user.id,
      artifactImageUrl: survivorUrl,
    });

    await deleteChatUseCase({ chatId: doomed.id, userId: user.id }, getDb());

    expect({
      doomedOnly: images.exists(doomedOnlyUrl),
      doomedPart: images.exists(doomedPartUrl),
      shared: images.exists(sharedUrl),
      survivor: images.exists(survivorUrl),
    }).toEqual({ doomedOnly: false, doomedPart: false, shared: true, survivor: true });
  });

  it('keeps every file when the caller does not own the chat', async () => {
    const owner = await insertTestUser();
    const intruder = await insertTestUser();
    const chat = await insertTestChat(owner.id);
    const imageUrl = await images.save();
    await insertImageMessage({ chatId: chat.id, userId: owner.id, artifactImageUrl: imageUrl });

    await deleteChatUseCase({ chatId: chat.id, userId: intruder.id }, getDb());

    expect({ chatExists: await chatExists(chat.id), fileKept: images.exists(imageUrl) }).toEqual({
      chatExists: true,
      fileKept: true,
    });
  });

  it('keeps a file another chat references only through a streaming checkpoint delta', async () => {
    const user = await insertTestUser();
    const doomed = await insertTestChat(user.id);
    const surviving = await insertTestChat(user.id);
    const sharedUrl = await images.save();
    await insertImageMessage({ chatId: doomed.id, userId: user.id, artifactImageUrl: sharedUrl });
    const streaming = await insertImageMessage({
      chatId: surviving.id,
      userId: user.id,
      isGenerating: true,
    });
    await insertImagePartCheckpointDelta({ messageId: streaming, seq: 1, imageUrl: sharedUrl });

    await deleteChatUseCase({ chatId: doomed.id, userId: user.id }, getDb());

    expect(images.exists(sharedUrl)).toBe(true);
  });

  it('logs finish_failed, completes the delete and keeps the names when the release throws', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const imageUrl = await images.save();
    await insertImageMessage({ chatId: chat.id, userId: user.id, artifactImageUrl: imageUrl });
    // Fails the image reference lookups that run once the chat rows are gone,
    // which is the file removal and nothing before it.
    let chatRowsDeleted = false;
    const failRelease: KyselyPlugin = {
      transformQuery(args) {
        if (args.node.kind === 'DeleteQueryNode') chatRowsDeleted = true;
        const compiled = getDb().getExecutor().compileQuery(args.node, args.queryId);
        const readsImageReferences = /generated_images|messages/.test(compiled.sql);
        if (chatRowsDeleted && args.node.kind !== 'DeleteQueryNode' && readsImageReferences) {
          throw new Error('image reference lookup unavailable');
        }
        return args.node;
      },
      transformResult: ({ result }) => Promise.resolve(result),
    };

    const lines = await new DiagnosticWarnCapture().during(() =>
      deleteChatUseCase({ chatId: chat.id, userId: user.id }, getDb().withPlugin(failRelease))
    );

    expect({ chatExists: await chatExists(chat.id), fileKept: images.exists(imageUrl) }).toEqual({
      chatExists: false,
      fileKept: true,
    });
    expectHubLogEntry(lines, 'finish_failed', {
      fields: {},
      fragment: 'image reference lookup unavailable',
    });

    await finishPendingRemovals(getDb());
    expect(images.exists(imageUrl)).toBe(false);
  });
});

describe('deleteChatUseCase attachments', () => {
  let root: string;
  let uploadsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mango-delete-chat-attachments-'));
    uploadsDir = join(root, 'uploads');
    loadConfigForTest({ uploads: { dir: uploadsDir } });
  });

  afterEach(() => {
    removeFixtureDirSync({ role: 'delete-chat-attachments', path: root });
  });

  /** Stores a file and its row as an upload does; `relativePath` overrides only the row. */
  async function attach(
    chat: { id: string; userId: string },
    relativePath?: string
  ): Promise<string> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    const stored = buildAttachmentStoragePath({
      chatId: chat.id,
      chatTitle: 'Notes',
      attachmentId: id,
      originalName: 'notes.txt',
      extension: 'txt',
      uploadedAt: createdAt,
    });
    await writeAttachmentFile(stored.absolutePath, new TextEncoder().encode('notes').buffer);
    await insertChatAttachment(
      {
        id,
        userId: chat.userId,
        chatId: chat.id,
        originalName: 'notes.txt',
        storedName: stored.storedName,
        relativePath: relativePath ?? stored.relativePath,
        url: stored.url,
        mimeType: 'text/plain',
        sizeBytes: 5,
        kind: 'text',
        createdAt,
      },
      getDb()
    );
    return stored.absolutePath;
  }

  it('removes the files and empty folders of the deleted chat only', async () => {
    const user = await insertTestUser();
    const doomed = await insertTestChat(user.id);
    const surviving = await insertTestChat(user.id);
    const doomedFiles = [await attach(doomed), await attach(doomed)];
    const survivingFile = await attach(surviving);

    await deleteChatUseCase({ chatId: doomed.id, userId: user.id }, getDb());

    expect(doomedFiles.filter((path) => existsSync(path))).toEqual([]);
    expect(existsSync(survivingFile)).toBe(true);
    expect(readdirSync(uploadsDir)).toHaveLength(1);
  });

  it('keeps the files when the caller does not own the chat', async () => {
    const owner = await insertTestUser();
    const intruder = await insertTestUser();
    const chat = await insertTestChat(owner.id);
    const file = await attach(chat);

    await deleteChatUseCase({ chatId: chat.id, userId: intruder.id }, getDb());

    expect(existsSync(file)).toBe(true);
  });

  it('never removes a file outside the uploads directory, and says so', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const outside = join(root, 'outside.txt');
    await Bun.write(outside, 'keep');
    await attach(chat, '../outside.txt');

    const lines = await new DiagnosticWarnCapture().during(() =>
      deleteChatUseCase({ chatId: chat.id, userId: user.id }, getDb())
    );

    expect(existsSync(outside)).toBe(true);
    expectHubLogEntry(lines, 'release_refused', {
      fields: { relativePath: '../outside.txt' },
      fragment: 'outside.txt',
    });
  });
});

describe('deleteChatUseCase files that stay or come later', () => {
  let images: GeneratedImageDirectory;
  let root: string;

  beforeEach(() => {
    images = useGeneratedImageDirectory();
    root = mkdtempSync(join(tmpdir(), 'mango-delete-chat-files-'));
    loadConfigForTest({
      images: { dir: images.dir },
      uploads: { dir: join(root, 'uploads') },
      checkpoints: { ...getConfig().checkpoints, dir: join(root, 'checkpoints') },
    });
  });

  afterEach(() => {
    images.cleanup();
    removeFixtureDirSync({ role: 'delete-chat-files', path: root });
  });

  /** A non-empty directory in the file's place, which no platform removes as a file. */
  function block(path: string): void {
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, 'held'), 'held');
  }

  function unblock(path: string): void {
    removeFixtureDirSync({ role: 'delete-chat-blocked-file', path });
    writeFileSync(path, 'free again');
  }

  for (const kind of ['attachment', 'image', 'checkpointBlob'] as const) {
    it(`removes the ${kind} that could not be removed with the next deletion`, async () => {
      const user = await insertTestUser();
      const doomed = await createChatWithFiles(user.id);
      const next = await insertTestChat(user.id);
      block(doomed[kind]);

      await deleteChatUseCase({ chatId: doomed.chatId, userId: user.id }, getDb());
      expect(await chatExists(doomed.chatId)).toBe(false);
      expect(existsSync(doomed[kind])).toBe(true);
      unblock(doomed[kind]);
      await deleteChatUseCase({ chatId: next.id, userId: user.id }, getDb());

      expect(existsSync(doomed[kind])).toBe(false);
    });
  }

  it('keeps a checkpoint blob that another chat shares until that chat is deleted too', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const doomed = await createChatWithFiles(user.id, 'same content');
    const surviving = await createChatWithFiles(other.id, 'same content');

    await deleteChatUseCase({ chatId: doomed.chatId, userId: user.id }, getDb());

    expect([surviving.attachment, surviving.image, surviving.checkpointBlob]).toEqual(
      [surviving.attachment, surviving.image, surviving.checkpointBlob].filter(existsSync)
    );
    await deleteChatUseCase({ chatId: surviving.chatId, userId: other.id }, getDb());
    expect(existsSync(surviving.checkpointBlob)).toBe(false);
  });

  it('records and removes nothing when the chat could not be deleted', async () => {
    const user = await insertTestUser();
    const chat = await createChatWithFiles(user.id);
    const refuseDelete: KyselyPlugin = {
      transformQuery({ node }) {
        if (node.kind === 'DeleteQueryNode') throw new Error('database is read-only');
        return node;
      },
      transformResult: ({ result }) => Promise.resolve(result),
    };

    await expect(
      deleteChatUseCase({ chatId: chat.chatId, userId: user.id }, getDb().withPlugin(refuseDelete))
    ).rejects.toThrow('database is read-only');
    await finishPendingRemovals(getDb());

    expect(await chatExists(chat.chatId)).toBe(true);
    const files = [chat.attachment, chat.image, chat.checkpointBlob];
    expect(files.filter(existsSync)).toEqual(files);
  });
});

describe('deleteChatUseCase realtime invalidation', () => {
  it('sends one chats frame to the owner once the chat is deleted', async () => {
    // Other tabs keep listing a deleted chat until a frame tells them the list
    // is stale; neither the activity nor the chats topic carried one before.
    const bus = installRecordingRealtimeBus();
    const user = await insertTestUser();
    const other = await insertTestUser();
    const chat = await insertTestChat(user.id);

    await deleteChatUseCase({ chatId: chat.id, userId: user.id }, getDb());

    expect(await chatExists(chat.id)).toBe(false);
    expect(bus.chatListFramesFor(user.id)).toHaveLength(1);
    expect(bus.chatListFramesFor(other.id)).toHaveLength(0);
    expect(bus.activityFramesFor(user.id)).toHaveLength(0);
  });

  it('sends nothing when the caller does not own the chat, and leaves the chat alone', async () => {
    const bus = installRecordingRealtimeBus();
    const owner = await insertTestUser();
    const intruder = await insertTestUser();
    const chat = await insertTestChat(owner.id);

    await deleteChatUseCase({ chatId: chat.id, userId: intruder.id }, getDb());

    expect(await chatExists(chat.id)).toBe(true);
    expect(bus.published).toHaveLength(0);
  });
});
