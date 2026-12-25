import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../src/db/database';
import { openAICompatibleProvider } from '../../../src/services/providers/openai-compatible/index';
import { insertTestConnector, insertTestUser } from '../../support/factories';
import { useAppSecretStore } from '../../support/mocks/app-secret-store';

/** A self-hosted images endpoint that keeps the requests it gets. */
class FakeImageServer {
  readonly requests: Array<{ path: string; body: unknown }> = [];
  readonly #server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      this.requests.push({ path: new URL(request.url).pathname, body: await request.json() });
      return Response.json({ created: 1, data: [{ b64_json: 'QUJD' }] });
    },
  });

  get baseUrl(): string {
    return `http://127.0.0.1:${this.#server.port}/v1`;
  }

  stop(): Promise<void> {
    return this.#server.stop(true);
  }
}

const keychain = useAppSecretStore();
let server: FakeImageServer;

beforeEach(() => {
  server = new FakeImageServer();
});
afterEach(() => server.stop());

describe('an image from an OpenAI-compatible server', () => {
  // OpenAI itself draws this model in 2048x2048; only the name says so, not the server.
  it('is asked for in the one size every server takes, whatever the model is called', async () => {
    const modelName = 'gpt-image-2';
    const user = await insertTestUser();
    const { id } = await insertTestConnector(user.id, {
      source: 'bun-secrets',
      enabledModels: [modelName],
    });
    await getDb()
      .updateTable('secret_metadata')
      .set({ baseUrl: server.baseUrl })
      .where('id', '=', id)
      .execute();
    await keychain().setSecret(
      { service: 'mangostudio', name: `openai-compatible-api-key:${id}` },
      'local-key'
    );

    const image = await openAICompatibleProvider.generateImage?.({
      userId: user.id,
      modelName,
      prompt: 'a mango',
      imageSize: '2K',
    });

    expect(server.requests).toEqual([
      {
        path: '/v1/images/generations',
        body: { model: modelName, prompt: 'a mango', size: '1024x1024' },
      },
    ]);
    expect(image?.usedImageSize).toBe('1K');
  });
});
