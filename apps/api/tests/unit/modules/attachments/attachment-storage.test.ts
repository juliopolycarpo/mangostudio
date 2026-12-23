import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../../src/db/database';
import { getConfig, loadConfigForTest } from '../../../../src/lib/config';
import {
  buildAttachmentStoragePath,
  releaseAttachmentFiles,
  sanitizePathSegment,
} from '../../../../src/modules/attachments/application/attachment-storage';
import { storeChatAttachment } from '../../../../src/modules/attachments/application/store-chat-attachment';
import { insertTestChat, insertTestUser } from '../../../support/factories';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

describe('attachment storage paths', () => {
  it('sanitizes unsafe path segments for upload paths', () => {
    expect(sanitizePathSegment('../Café chat / user\0 drop?.png')).toBe('Cafe-chat-user-drop.png');
  });

  it('builds nested paths below the configured uploads directory', () => {
    const uploadedAt = 1710000000000;
    const result = buildAttachmentStoragePath({
      chatId: 'chat/path:123',
      chatTitle: 'Design Review',
      attachmentId: 'attachment-storage-1',
      originalName: '../Reference Image?.png',
      extension: '.png',
      uploadedAt,
    });

    expect(result.storedName).toBe('attachment-storage-1-Reference-Image.png');
    expect(result.relativePath).toBe(
      'Design-Review_chat-path123/1710000000000/attachment-storage-1-Reference-Image.png'
    );
    expect(result.url).toBe(`/uploads/${result.relativePath}`);
    // `relativePath` is the URL form (always `/`); the absolute path is native.
    expect(result.absolutePath).toBe(join(getConfig().uploads.dir, result.relativePath));
  });
});

describe('attachment files on disk', () => {
  let uploadsDir: string;

  beforeEach(() => {
    uploadsDir = mkdtempSync(join(tmpdir(), 'attachment-storage-'));
    loadConfigForTest({ uploads: { dir: uploadsDir } });
  });

  afterEach(() => {
    removeFixtureDirSync({ role: 'attachment-storage', path: uploadsDir });
  });

  it('removes the emptied folder of a file that is already gone', async () => {
    mkdirSync(join(uploadsDir, 'chat', '1'), { recursive: true });

    await releaseAttachmentFiles(['chat/1/gone.txt']);

    expect(readdirSync(uploadsDir)).toEqual([]);
  });

  it('carries on past a path that is not a file', async () => {
    mkdirSync(join(uploadsDir, 'chat', 'folder'), { recursive: true });
    writeFileSync(join(uploadsDir, 'chat', 'notes.txt'), 'notes');

    await releaseAttachmentFiles(['chat/folder', 'chat/notes.txt']);

    expect(readdirSync(join(uploadsDir, 'chat'))).toEqual(['folder']);
  });

  it('stores exactly the bytes of a view into a larger buffer', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const data = new TextEncoder().encode('before|notes|after').subarray(7, 12);

    const attachment = await storeChatAttachment(
      { data, mimeType: 'text/plain', originalName: 'notes.txt', extension: 'txt', kind: 'text' },
      { db: getDb(), userId: user.id, chatId: chat.id, chatTitle: 'Notes' }
    );

    expect(attachment).toMatchObject({ originalName: 'notes.txt', sizeBytes: 5, kind: 'text' });
    const stored = join(uploadsDir, attachment.url.replace('/uploads/', ''));
    expect(await Bun.file(stored).text()).toBe('notes');
  });

  it('leaves nothing behind when the row cannot be written', async () => {
    const user = await insertTestUser();
    const file = {
      data: new TextEncoder().encode('notes'),
      mimeType: 'text/plain',
      originalName: 'notes.txt',
      extension: 'txt',
      kind: 'text' as const,
    };

    await expect(
      storeChatAttachment(file, {
        db: getDb(),
        userId: user.id,
        chatId: 'deleted-chat',
        chatTitle: 'Notes',
      })
    ).rejects.toThrow('FOREIGN KEY constraint failed');

    expect(readdirSync(uploadsDir)).toEqual([]);
  });
});
