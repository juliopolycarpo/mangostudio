/**
 * What a model accepts is read from an in-memory catalog that is empty after a
 * restart. A turn with an attachment, named model and all, must load it first
 * instead of telling the model that it takes no attachments.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getDb } from '../../../src/db/database';
import { getConfig } from '../../../src/lib/config';
import { storeChatAttachment } from '../../../src/modules/attachments/application/store-chat-attachment';
import { respondRoutes } from '../../../src/modules/generation/http/respond-routes';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { invalidateUnifiedCatalog } from '../../../src/services/providers/catalog';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ModelCapabilities,
  ModelInfo,
  TextGenerationRequest,
} from '../../../src/services/providers/types';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { reply, useProviderOverride } from '../../support/providers/fake-agent-provider';
import { removeFixtureDir } from '../../support/remove-fixture-dir';

const VISION_MODEL: ModelCapabilities = {
  text: true,
  image: false,
  streaming: true,
  imageInput: true,
};

/** Lists one vision model and records what each turn was told about it. */
class FakeVisionProvider implements AIProvider {
  readonly providerType = 'openai-compatible';
  readonly requests: Array<TextGenerationRequest | AgentTurnRequest> = [];

  constructor(private readonly modelId: string) {}

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve([
      {
        modelId: this.modelId,
        displayName: this.modelId,
        provider: this.providerType,
        capabilities: VISION_MODEL,
      },
    ]);
  }

  generateText(request: TextGenerationRequest): Promise<{ text: string }> {
    this.requests.push(request);
    return Promise.resolve({ text: 'A cat.' });
  }

  async *generateAgentTurnStream(request: AgentTurnRequest): AsyncIterable<AgentEvent> {
    this.requests.push(request);
    await Promise.resolve();
    yield* reply('A cat.');
  }

  healthcheck(): Promise<void> {
    return Promise.resolve();
  }
}

const installProvider = useProviderOverride();
let uploadsDir: string;
let previousUploadsDir: string;
let restoreAuth: () => void;

beforeEach(async () => {
  uploadsDir = await mkdtemp(join(tmpdir(), 'mango-attachments-restart-'));
  previousUploadsDir = getConfig().uploads.dir;
  getConfig().uploads.dir = uploadsDir;
});

afterEach(async () => {
  restoreAuth();
  invalidateUnifiedCatalog();
  getConfig().uploads.dir = previousUploadsDir;
  await removeFixtureDir({ role: 'uploads', path: uploadsDir });
});

describe('an attachment on the first turn after a restart', () => {
  it.each(['/respond', '/respond/stream'])('%s knows what the model accepts', async (path) => {
    const user = await insertTestUser();
    const { app, restore } = createAuthenticatedApiTestApp(
      user,
      respondRoutes,
      respondStreamRoutes
    );
    restoreAuth = restore;
    const chat = await insertTestChat(user.id);
    const modelId = `vision-model-${chat.id}`;
    await insertTestConnector(user.id, { enabledModels: [modelId] });
    const provider = new FakeVisionProvider(modelId);
    installProvider(provider);
    const attachment = await storeChatAttachment(
      {
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'image/png',
        originalName: 'cat.png',
        extension: 'png',
        kind: 'image',
      },
      { db: getDb(), userId: user.id, chatId: chat.id, chatTitle: chat.title }
    );
    invalidateUnifiedCatalog();

    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: chat.id,
          prompt: 'What is this?',
          model: modelId,
          attachmentIds: [attachment.id],
        }),
      })
    );
    const body = await response.text();

    expect(response.status, `expected 200 | received ${response.status}: ${body}`).toBe(200);
    expect(provider.requests).toHaveLength(1);
    expect(
      provider.requests[0]?.modelCapabilities,
      'expected the capabilities the provider lists | received none from the empty catalog'
    ).toEqual(VISION_MODEL);
  });
});
