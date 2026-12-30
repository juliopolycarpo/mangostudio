/** `POST /generate`: what reaches the image provider, and which reference images are refused. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEFAULT_PROMPT_SETTINGS } from '@mangostudio/shared/app-settings';
import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import Value from 'typebox/value';

import { getDb } from '../../../src/db/database';
import { getConfig } from '../../../src/lib/config';
import { storeChatAttachment } from '../../../src/modules/attachments/application/store-chat-attachment';
import { generateRoutes } from '../../../src/modules/generation/http/generate-routes';
import type { AIProvider, ImageGenerationRequest } from '../../../src/services/providers/types';
import {
  insertTestChat,
  insertTestConnector,
  insertTestUser,
  type UserFixture,
} from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { useProviderOverride } from '../../support/providers/fake-agent-provider';
import { refuseAgentTurn } from '../../support/providers/refuse-agent-turn';

const FILE_TYPES = join(import.meta.dir, '../../support/fixtures/file-type');
const fixtureBytes = (name: string) => new Uint8Array(readFileSync(join(FILE_TYPES, name)));

/** An image provider that records each request and answers with a fixed image. */
class RecordingImageProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  readonly requests: ImageGenerationRequest[] = [];
  readonly generateAgentTurnStream = refuseAgentTurn;

  constructor(readonly referenceImageTypes?: readonly string[]) {}

  generateImage(request: ImageGenerationRequest): Promise<{ imageUrl: string }> {
    this.requests.push(request);
    return Promise.resolve({ imageUrl: '/images/result.png' });
  }

  generateText(): Promise<{ text: string }> {
    return Promise.resolve({ text: '' });
  }

  listModels(): Promise<[]> {
    return Promise.resolve([]);
  }

  healthcheck(): Promise<void> {
    return Promise.resolve();
  }
}

const installProvider = useProviderOverride();

let user: UserFixture;
let modelId: string;
let chatId: string;
let provider: RecordingImageProvider;
let harness: ReturnType<typeof createAuthenticatedApiTestApp>;
let writtenFiles: string[] = [];

beforeEach(async () => {
  user = await insertTestUser();
  modelId = `reference-image-model-${user.id}`;
  await insertTestConnector(user.id, { enabledModels: [modelId] });
  chatId = (await insertTestChat(user.id)).id;
  provider = new RecordingImageProvider(['image/png', 'image/jpeg']);
  installProvider(provider);
  harness = createAuthenticatedApiTestApp(user, generateRoutes);
});

afterEach(() => {
  harness.restore();
  for (const path of writtenFiles) rmSync(path, { force: true });
  writtenFiles = [];
});

/** Writes a file below the uploads directory (or beside it, with `..`) for one test. */
function writeUpload(relativePath: string, data: Uint8Array | string): void {
  const path = join(getConfig().uploads.dir, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  writtenFiles.push(path);
}

async function storeAttachmentOf(owner: UserFixture): Promise<string> {
  const chat = await insertTestChat(owner.id);
  const attachment = await storeChatAttachment(
    {
      data: fixtureBytes('fixture.png'),
      mimeType: 'image/png',
      originalName: 'photo.png',
      extension: 'png',
      kind: 'image',
    },
    { db: getDb(), userId: owner.id, chatId: chat.id, chatTitle: chat.title }
  );
  writtenFiles.push(join(getConfig().uploads.dir, attachment.url.replace('/uploads/', '')));
  return attachment.url;
}

function generate(body: Record<string, unknown>): Promise<Response> {
  return harness.app.handle(
    new Request('http://localhost/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, prompt: 'Paint mangoes', model: modelId, ...body }),
    })
  );
}

const generateWith = (referenceImageUrl: string) => generate({ referenceImageUrl });

async function expectRefused(response: Response, messagePart: string): Promise<void> {
  expect(`status ${response.status}, provider calls ${provider.requests.length}`).toBe(
    'status 422, provider calls 0'
  );
  const body: unknown = await response.json();
  expect(Value.Check(ApiErrorResponseSchema, body)).toBe(true);
  expect(body).toMatchObject({
    code: ERROR_CODES.VALIDATION,
    error: expect.stringContaining(messagePart),
  });
  const messages = await getDb()
    .selectFrom('messages')
    .select('id')
    .where('chatId', '=', chatId)
    .execute();
  expect(messages).toEqual([]);
}

describe('POST /generate refused by the provider', () => {
  it('answers 502 with the sentence of the provider and stores nothing', async () => {
    const answer = {
      error: { code: 400, message: 'The prompt was blocked for safety.', status: 'INVALID' },
    };
    provider.generateImage = () => Promise.reject(new Error(JSON.stringify(answer)));

    const response = await generate({});

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'The prompt was blocked for safety.',
      code: ERROR_CODES.PROVIDER_ERROR,
    });
    const messages = await getDb()
      .selectFrom('messages')
      .select('id')
      .where('chatId', '=', chatId)
      .execute();
    expect(messages).toEqual([]);
  });
});

describe('POST /generate with prompt settings', () => {
  it('sends the system prompt and the enabled rule files to the provider', async () => {
    writeUpload('rules/image-rules.md', 'Always paint in watercolour.');

    const response = await generate({
      systemPrompt: 'Keep the background plain.',
      promptSettings: {
        ...DEFAULT_PROMPT_SETTINGS,
        customRules: [
          {
            id: 'image-rules',
            label: 'Image rules',
            path: join(getConfig().uploads.dir, 'rules/image-rules.md'),
            enabled: true,
            injectionRole: 'system',
            sendFrequency: 'every-turn',
          },
        ],
      },
    });

    expect(`status ${response.status}`).toBe('status 200');
    const [request] = provider.requests;
    expect(request?.systemPrompt).toContain('Keep the background plain.');
    expect(request?.systemPrompt).toContain('Always paint in watercolour.');
  });
});

describe('POST /generate with a reference image', () => {
  it('sends an uploaded image under the type its bytes have, not its extension', async () => {
    const jpeg = fixtureBytes('fixture.jpg');
    writeUpload('1700000000000-1.png', jpeg);

    const response = await generateWith('/uploads/1700000000000-1.png');

    expect(`status ${response.status}`).toBe('status 200');
    expect(provider.requests.map((request) => request.referenceImage)).toEqual([
      { mimeType: 'image/jpeg', base64: Buffer.from(jpeg).toString('base64') },
    ]);
    expect(await response.json()).toMatchObject({
      userMessage: { referenceImage: '/uploads/1700000000000-1.png' },
    });
  });

  it('sends an image given as a data URL', async () => {
    // Signature and header chunk of a 1x1 PNG: enough to detect, short enough for the URL limit.
    const base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

    const response = await generateWith(`data:image/jpeg;base64,${base64}`);

    expect(`status ${response.status}`).toBe('status 200');
    expect(provider.requests.map((request) => request.referenceImage)).toEqual([
      { mimeType: 'image/png', base64 },
    ]);
  });

  it("sends the caller's own chat attachment", async () => {
    const response = await generateWith(await storeAttachmentOf(user));

    expect(`status ${response.status}, provider calls ${provider.requests.length}`).toBe(
      'status 200, provider calls 1'
    );
  });

  it("refuses another user's chat attachment", async () => {
    const url = await storeAttachmentOf(await insertTestUser());
    await expectRefused(await generateWith(url), 'referenceImageUrl');
  });

  it('refuses a path outside the uploads directory', async () => {
    writeUpload('../outside-uploads.png', fixtureBytes('fixture.png'));
    await expectRefused(await generateWith('/uploads/../outside-uploads.png'), 'referenceImageUrl');
  });

  it.each([
    ['a missing upload', '/uploads/1700000000000-404.png'],
    ['a remote URL', 'https://example.com/ref.png'],
    ['a data URL that is not an image', 'data:image/png;base64,aGVsbG8='],
  ])('refuses %s', async (_label, url) => {
    await expectRefused(await generateWith(url), url);
  });

  it('refuses an upload that is not an image', async () => {
    writeUpload('1700000000000-2.png', 'plain text');
    await expectRefused(await generateWith('/uploads/1700000000000-2.png'), 'referenceImageUrl');
  });

  it('names the accepted types when the provider does not take this one', async () => {
    writeUpload('1700000000000-3.gif', fixtureBytes('fixture.gif'));
    await expectRefused(
      await generateWith('/uploads/1700000000000-3.gif'),
      'expected: image/png, image/jpeg | received: image/gif'
    );
  });

  it('refuses any reference when the provider takes none', async () => {
    provider = new RecordingImageProvider();
    installProvider(provider);
    writeUpload('1700000000000-4.png', fixtureBytes('fixture.png'));
    await expectRefused(
      await generateWith('/uploads/1700000000000-4.png'),
      'does not support reference images'
    );
  });
});
