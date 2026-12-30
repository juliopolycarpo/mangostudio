import { describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import {
  insertGeneratedImageArtifact,
  isLegacyGalleryImage,
} from '../../../../src/modules/generated-images/infrastructure/generated-image-repository';
import { insertTestChat, insertTestMessage, insertTestUser } from '../../../support/factories';

describe('isLegacyGalleryImage', () => {
  it('matches only an ai message whose image has no gallery row', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const legacy = await insertTestMessage(chat.id, { role: 'ai', imageUrl: '/legacy.png' });
    await insertTestMessage(chat.id, { role: 'ai' });
    await insertTestMessage(chat.id, { role: 'user', imageUrl: '/upload.png' });
    const recorded = await insertTestMessage(chat.id, { role: 'ai', imageUrl: '/recorded.png' });
    await insertGeneratedImageArtifact(
      {
        id: crypto.randomUUID(),
        userId: user.id,
        chatId: chat.id,
        messageId: recorded,
        prompt: 'A mango',
        imageUrl: '/recorded.png',
        createdAt: Date.now(),
      },
      getDb()
    );

    const rows = await getDb()
      .selectFrom('messages as ai')
      .select('ai.id')
      .where('ai.chatId', '=', chat.id)
      .where(isLegacyGalleryImage)
      .execute();

    expect(rows, '(rows matched as legacy gallery images)').toEqual([{ id: legacy }]);
  });
});
