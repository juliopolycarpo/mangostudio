import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ChatDeletionPreviewSchema } from '@mangostudio/shared/chat';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { chatRoutes } from '../../../src/modules/chats/http/chat-routes';
import { insertGeneratedImageArtifact } from '../../../src/modules/generated-images/infrastructure/generated-image-repository';
import { listGalleryUseCase } from '../../../src/modules/messages/application/list-gallery';
import {
  insertTestChat,
  insertTestMessage,
  insertTestUser,
  type UserFixture,
} from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';

let user: UserFixture;
let restoreAuth: (() => void) | null = null;

beforeEach(async () => {
  user = await insertTestUser();
});

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

async function requestChat(asUser: UserFixture, path: string, method = 'GET') {
  restoreAuth?.();
  const { app, restore } = createAuthenticatedApiTestApp(asUser, chatRoutes);
  restoreAuth = restore;
  return app.handle(new Request(`http://localhost/chats/${path}`, { method }));
}

async function recordImage(chatId: string, messageId: string, imageUrl: string) {
  await insertGeneratedImageArtifact(
    {
      id: crypto.randomUUID(),
      userId: user.id,
      chatId,
      messageId,
      prompt: 'mango',
      imageUrl,
      createdAt: Date.now(),
    },
    getDb()
  );
}

async function galleryImageUrls(): Promise<string[]> {
  const page = await listGalleryUseCase({ userId: user.id }, getDb());
  return page.items.map((item) => item.imageUrl).sort();
}

describe('GET /chats/:id/deletion-preview', () => {
  it('counts exactly the gallery images that deleting the chat removes', async () => {
    const chat = await insertTestChat(user.id);
    const other = await insertTestChat(user.id);
    const reply = await insertTestMessage(chat.id, { role: 'ai' });
    await recordImage(chat.id, reply, '/images/tool-1.png');
    await recordImage(chat.id, reply, '/images/tool-2.png');
    // An image turn stores its image on the message and in the table: one gallery entry.
    const imageTurn = await insertTestMessage(chat.id, {
      role: 'ai',
      imageUrl: '/images/direct.png',
    });
    await recordImage(chat.id, imageTurn, '/images/direct.png');
    // From before the table.
    await insertTestMessage(chat.id, { role: 'ai', imageUrl: '/images/legacy.png' });
    const kept = await insertTestMessage(other.id, { role: 'ai' });
    await recordImage(other.id, kept, '/images/kept.png');
    expect(await galleryImageUrls()).toHaveLength(5);

    const response = await requestChat(user, `${chat.id}/deletion-preview`);
    const preview: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(Value.Check(ChatDeletionPreviewSchema, preview)).toBe(true);
    expect(preview).toEqual({ imageCount: 4 });

    await requestChat(user, chat.id, 'DELETE');
    expect(await galleryImageUrls()).toEqual(['/images/kept.png']);
  });

  it('answers zero for a chat that made no image', async () => {
    const chat = await insertTestChat(user.id);
    await insertTestMessage(chat.id, { role: 'ai', text: 'Hi' });

    const response = await requestChat(user, `${chat.id}/deletion-preview`);

    expect(await response.json()).toEqual({ imageCount: 0 });
  });

  it("answers another account's chat like a missing one", async () => {
    const chat = await insertTestChat(user.id);
    const stranger = await insertTestUser();

    const foreign = await requestChat(stranger, `${chat.id}/deletion-preview`);
    const missing = await requestChat(stranger, 'no-such-chat/deletion-preview');

    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
  });
});
