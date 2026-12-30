/** Who gets a stored file from `/uploads/*` and `/images/*`, over the composed app and real sessions. */
import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';

import { app } from '../../../src/app';
import { getApiKeyApi } from '../../../src/auth';
import { getDb } from '../../../src/db/database';
import { getConfig } from '../../../src/lib/config';
import { insertTestChat, insertTestMessage } from '../../support/factories';
import { listenOnEphemeralPort, stopEphemeralServer } from '../../support/listen-ephemeral';

const PASSWORD = 'correct-horse-battery-staple';
const BYTES = '0123456789';

interface Account {
  readonly id: string;
  readonly headers: Record<string, string>;
}

let owner: Account;
let stranger: Account;

beforeEach(async () => {
  owner = await signUp();
  stranger = await signUp();
});

async function signUp(): Promise<Account> {
  const response = await app.handle(
    new Request('http://localhost/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `${crypto.randomUUID()}@mangostudio.test`,
        password: PASSWORD,
        name: 'Reader',
      }),
    })
  );
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  return { id: user.id, headers: { cookie } };
}

async function store(directory: string, name: string): Promise<void> {
  const path = join(directory, name);
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, BYTES);
}

async function storeAttachment(): Promise<string> {
  const chat = await insertTestChat(owner.id);
  const relativePath = `Chat_${chat.id}/1710000000000/${crypto.randomUUID()}-note.txt`;
  const url = `/uploads/${relativePath}`;
  await store(getConfig().uploads.dir, relativePath);
  await getDb()
    .insertInto('chat_attachments')
    .values({
      id: crypto.randomUUID(),
      userId: owner.id,
      chatId: chat.id,
      messageId: null,
      originalName: 'note.txt',
      storedName: 'note.txt',
      relativePath,
      url,
      mimeType: 'text/plain',
      sizeBytes: BYTES.length,
      kind: 'text',
      createdAt: 1,
      updatedAt: 1,
    })
    .execute();
  return url;
}

async function storeGalleryImage(): Promise<string> {
  const chat = await insertTestChat(owner.id);
  const messageId = await insertTestMessage(chat.id);
  const imageUrl = await storeImageWithoutOwner();
  await getDb()
    .insertInto('generated_images')
    .values({
      id: crypto.randomUUID(),
      userId: owner.id,
      chatId: chat.id,
      messageId,
      toolCallId: null,
      prompt: 'a mango',
      imageUrl,
      modelName: null,
      generationTime: null,
      createdAt: 1,
      metadataJson: null,
    })
    .execute();
  return imageUrl;
}

async function storeImageWithoutOwner(): Promise<string> {
  const name = `generated-1710000000000-${crypto.randomUUID()}.png`;
  await store(getConfig().images.dir, name);
  return `/images/${name}`;
}

async function storeUploadWithoutOwner(): Promise<string> {
  const name = `1710000000000-${crypto.randomUUID()}.png`;
  await store(getConfig().uploads.dir, name);
  return `/uploads/${name}`;
}

const get = (url: string, headers: Record<string, string> = {}) =>
  app.handle(new Request(`http://localhost${url}`, { headers }));

async function statuses(url: string): Promise<string> {
  const [signedOut, other, mine] = [
    await get(url),
    await get(url, stranger.headers),
    await get(url, owner.headers),
  ];
  return `signed out ${signedOut.status}, stranger ${other.status}, owner ${mine.status}`;
}

describe('stored files', () => {
  it('serves a chat attachment and a gallery image to their owner only', async () => {
    const expected = 'signed out 401, stranger 404, owner 200';

    expect(await statuses(await storeAttachment())).toBe(expected);
    expect(await statuses(await storeGalleryImage())).toBe(expected);
  });

  it('serves a file without a recorded owner to any signed-in account', async () => {
    const expected = 'signed out 401, stranger 200, owner 200';

    expect(await statuses(await storeUploadWithoutOwner())).toBe(expected);
    expect(await statuses(await storeImageWithoutOwner())).toBe(expected);
  });

  it('knows the owner of an image under another name for the same file', async () => {
    // Stands in for a disk that ignores case, where `GENERATED-….PNG` opens the file too.
    const directory = getConfig().images.dir;
    const alias = `${crypto.randomUUID()}.png`;
    await symlink(join(directory, basename(await storeGalleryImage())), join(directory, alias));

    expect(await statuses(`/images/${alias}`)).toBe('signed out 401, stranger 404, owner 200');
  });

  it('refuses an attachment without a row, as the reference image of a generation does', async () => {
    const relativePath = `Chat_gone/1710000000000/${crypto.randomUUID()}.png`;
    await store(getConfig().uploads.dir, relativePath);

    expect(await statuses(`/uploads/${relativePath}`)).toBe(
      'signed out 401, stranger 404, owner 404'
    );
  });

  it('keeps files out of shared caches and revalidates the copy of a browser', async () => {
    for (const url of [await storeAttachment(), await storeGalleryImage()]) {
      const first = await get(url, owner.headers);
      const etag = first.headers.get('etag') ?? '';
      expect(first.headers.get('cache-control')).toBe('private, no-cache');

      const again = { 'if-none-match': etag };
      expect((await get(url, { ...owner.headers, ...again })).status).toBe(304);
      expect((await get(url, again)).status).toBe(401);
    }
  });

  it('serves the files of its account to an API key while the external API is on', async () => {
    const urls = [await storeAttachment(), await storeGalleryImage()];
    const { key } = await getApiKeyApi().createApiKey({
      body: { userId: owner.id, metadata: { scope: 'read-only' } },
    });
    const withKey = async () => {
      const answers = await Promise.all(urls.map((url) => get(url, { [API_KEY_HEADER]: key })));
      return answers.map((answer) => answer.status);
    };

    expect(await withKey()).toEqual([403, 403]);
    const enabled = await app.handle(
      new Request('http://localhost/api/settings/app', {
        method: 'PUT',
        headers: { ...owner.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ externalApiSettings: { enabled: true } }),
      })
    );
    expect(enabled.status).toBe(200);
    expect(await withKey()).toEqual([200, 200]);
  });

  it('answers a byte range', async () => {
    const port = await listenOnEphemeralPort(app);
    try {
      for (const url of [await storeAttachment(), await storeGalleryImage()]) {
        const response = await fetch(`http://127.0.0.1:${port}${url}`, {
          headers: { ...owner.headers, Range: 'bytes=2-4' },
        });
        expect(`${response.status} ${await response.text()}`).toBe('206 234');
      }
    } finally {
      await stopEphemeralServer(app);
    }
  });
});
