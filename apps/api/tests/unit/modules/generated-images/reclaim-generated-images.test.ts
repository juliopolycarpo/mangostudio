import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { type CompiledQuery, type KyselyPlugin } from 'kysely';

import { getDb } from '../../../../src/db/database';
import {
  listChatGeneratedImageFilenames,
  releaseGeneratedImageFiles,
} from '../../../../src/modules/generated-images/application/reclaim-generated-images';
import { listReferencedGeneratedImageFilenames } from '../../../../src/modules/generated-images/infrastructure/generated-image-references';
import { generatedImageFilenameFromUrl } from '../../../../src/services/generated-images/generated-image-storage';
import { insertTestChat, insertTestUser } from '../../../support/factories';
import {
  type GeneratedImageDirectory,
  insertImageMessage,
  insertImagePartCheckpointDelta,
  useGeneratedImageDirectory,
} from '../../../support/generated-image-fixtures';

let images: GeneratedImageDirectory;

/** A database handle that records every statement run through it. */
function recordStatements() {
  const statements: CompiledQuery[] = [];
  const plugin: KyselyPlugin = {
    transformQuery(args) {
      statements.push(getDb().getExecutor().compileQuery(args.node, args.queryId));
      return args.node;
    },
    transformResult({ result }) {
      return Promise.resolve(result);
    },
  };
  return { db: getDb().withPlugin(plugin), statements };
}

beforeEach(() => {
  images = useGeneratedImageDirectory();
});

afterEach(() => {
  images.cleanup();
});

function filenameOf(imageUrl: string): string {
  const filename = generatedImageFilenameFromUrl(imageUrl);
  if (!filename) throw new Error(`expected a generated image URL, received: ${imageUrl}`);
  return filename;
}

describe('listChatGeneratedImageFilenames', () => {
  it('finds images referenced by artifact rows, legacy columns and message parts, and only for that chat', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const otherChat = await insertTestChat(user.id);
    const artifactUrl = await images.save();
    const legacyUrl = await images.save();
    const partUrl = await images.save();
    const otherChatUrl = await images.save();
    await insertImageMessage({ chatId: chat.id, userId: user.id, artifactImageUrl: artifactUrl });
    await insertImageMessage({ chatId: chat.id, userId: user.id, legacyImageUrl: legacyUrl });
    await insertImageMessage({
      chatId: chat.id,
      userId: user.id,
      parts: [{ type: 'generated_image', status: 'completed', imageUrl: partUrl }],
    });
    await insertImageMessage({
      chatId: otherChat.id,
      userId: user.id,
      artifactImageUrl: otherChatUrl,
    });

    const found = await listChatGeneratedImageFilenames(getDb(), chat.id);

    expect([...found].sort()).toEqual([artifactUrl, legacyUrl, partUrl].map(filenameOf).sort());
  });

  it('finds an image only a message expandedText references, and only for that chat', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const otherChat = await insertTestChat(user.id);
    const expandedUrl = await images.save();
    const otherExpandedUrl = await images.save();
    for (const [chatId, url] of [
      [chat.id, expandedUrl],
      [otherChat.id, otherExpandedUrl],
    ] as const) {
      const messageId = await insertImageMessage({ chatId, userId: user.id });
      await getDb()
        .updateTable('messages')
        .set({ expandedText: `expanded ${url}` })
        .where('id', '=', messageId)
        .execute();
    }

    const found = await listChatGeneratedImageFilenames(getDb(), chat.id);

    expect([...found]).toEqual([filenameOf(expandedUrl)]);
  });

  it('finds an image only a streaming checkpoint delta references, and only for that chat', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const otherChat = await insertTestChat(user.id);
    const deltaUrl = await images.save();
    const otherDeltaUrl = await images.save();
    const streaming = await insertImageMessage({
      chatId: chat.id,
      userId: user.id,
      isGenerating: true,
    });
    const otherStreaming = await insertImageMessage({
      chatId: otherChat.id,
      userId: user.id,
      isGenerating: true,
    });
    await insertImagePartCheckpointDelta({ messageId: streaming, seq: 1, imageUrl: deltaUrl });
    await insertImagePartCheckpointDelta({
      messageId: otherStreaming,
      seq: 1,
      imageUrl: otherDeltaUrl,
    });

    const found = await listChatGeneratedImageFilenames(getDb(), chat.id);

    expect([...found]).toEqual([filenameOf(deltaUrl)]);
  });
});

describe('listReferencedGeneratedImageFilenames paging', () => {
  it('finds every reference when the rows span several pages, reading one bounded page at a time', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const partUrls: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const url = await images.save();
      partUrls.push(url);
      await insertImageMessage({
        chatId: chat.id,
        userId: user.id,
        parts: [{ type: 'generated_image', status: 'completed', imageUrl: url }],
      });
    }
    const deltaUrls: string[] = [];
    for (let seq = 1; seq <= 3; seq += 1) {
      const url = await images.save();
      deltaUrls.push(url);
      const streaming = await insertImageMessage({
        chatId: chat.id,
        userId: user.id,
        isGenerating: true,
      });
      await insertImagePartCheckpointDelta({ messageId: streaming, seq, imageUrl: url });
    }
    const recorded = recordStatements();

    const found = await listReferencedGeneratedImageFilenames(recorded.db, {
      chatId: chat.id,
      pageSize: 2,
    });

    const unbounded = recorded.statements
      .map((statement) => statement.sql)
      .filter((sqlText) => !/\blimit\b/i.test(sqlText));
    expect({ found: [...found].sort(), unboundedStatements: unbounded }).toEqual({
      found: [...partUrls, ...deltaUrls].map(filenameOf).sort(),
      unboundedStatements: [],
    });
  });

  it('only reports the names it was asked to keep, so a delete never holds every reference', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const wantedUrl = await images.save();
    const otherUrl = await images.save();
    await insertImageMessage({ chatId: chat.id, userId: user.id, artifactImageUrl: wantedUrl });
    await insertImageMessage({ chatId: chat.id, userId: user.id, artifactImageUrl: otherUrl });

    const found = await listReferencedGeneratedImageFilenames(getDb(), {
      chatId: chat.id,
      among: new Set([filenameOf(wantedUrl)]),
    });

    expect([...found]).toEqual([filenameOf(wantedUrl)]);
  });
});

describe('releaseGeneratedImageFiles', () => {
  it('removes a file nothing references and keeps one another chat still references', async () => {
    const user = await insertTestUser();
    const keeperChat = await insertTestChat(user.id);
    const orphanUrl = await images.save();
    const sharedUrl = await images.save();
    await insertImageMessage({
      chatId: keeperChat.id,
      userId: user.id,
      artifactImageUrl: sharedUrl,
    });

    const left = await releaseGeneratedImageFiles(
      getDb(),
      new Set([orphanUrl, sharedUrl].map(filenameOf))
    );

    expect({ left, orphan: images.exists(orphanUrl), shared: images.exists(sharedUrl) }).toEqual({
      left: [],
      orphan: false,
      shared: true,
    });
  });

  it('does nothing for an empty set', async () => {
    expect(await releaseGeneratedImageFiles(getDb(), new Set())).toEqual([]);
  });

  it('keeps a file a streaming turn of another chat references only through a checkpoint delta', async () => {
    const user = await insertTestUser();
    const keeperChat = await insertTestChat(user.id);
    const sharedUrl = await images.save();
    const orphanUrl = await images.save();
    const streaming = await insertImageMessage({
      chatId: keeperChat.id,
      userId: user.id,
      isGenerating: true,
    });
    await insertImagePartCheckpointDelta({ messageId: streaming, seq: 1, imageUrl: sharedUrl });

    const left = await releaseGeneratedImageFiles(
      getDb(),
      new Set([orphanUrl, sharedUrl].map(filenameOf))
    );

    expect({ left, orphan: images.exists(orphanUrl), shared: images.exists(sharedUrl) }).toEqual({
      left: [],
      orphan: false,
      shared: true,
    });
  });

  it('keeps files that only the text, expanded text, reference image, provider state or chat state of another chat names', async () => {
    const user = await insertTestUser();
    const keeperChat = await insertTestChat(user.id);
    const sharedUrls = {
      text: await images.save(),
      expandedText: await images.save(),
      referenceImage: await images.save(),
      providerState: await images.save(),
      chatState: await images.save(),
    };
    const messageId = await insertImageMessage({
      chatId: keeperChat.id,
      userId: user.id,
      text: `see ${sharedUrls.text}`,
      providerState: JSON.stringify({ toolResult: sharedUrls.providerState }),
    });
    await getDb()
      .updateTable('messages')
      .set({
        expandedText: `Review this: ${sharedUrls.expandedText}`,
        referenceImage: sharedUrls.referenceImage,
      })
      .where('id', '=', messageId)
      .execute();
    await getDb()
      .updateTable('chats')
      .set({ lastProviderState: JSON.stringify({ image: sharedUrls.chatState }) })
      .where('id', '=', keeperChat.id)
      .execute();

    await releaseGeneratedImageFiles(getDb(), new Set(Object.values(sharedUrls).map(filenameOf)));

    const removed = Object.entries(sharedUrls).flatMap(([column, url]) =>
      images.exists(url) ? [] : column
    );
    expect(removed).toEqual([]);
  });

  it('reads references a bounded page at a time instead of loading them all', async () => {
    const user = await insertTestUser();
    const keeperChat = await insertTestChat(user.id);
    const sharedUrl = await images.save();
    const orphanUrl = await images.save();
    await insertImageMessage({
      chatId: keeperChat.id,
      userId: user.id,
      parts: [{ type: 'generated_image', status: 'completed', imageUrl: sharedUrl }],
    });
    const released = [orphanUrl, sharedUrl].map(filenameOf);
    const recorded = recordStatements();

    await releaseGeneratedImageFiles(recorded.db, new Set(released));

    const unboundedStatements = recorded.statements
      .map((statement) => statement.sql)
      .filter((sqlText) => !/\blimit\b/i.test(sqlText));
    expect(unboundedStatements).toEqual([]);
  });
});
