/**
 * An API key that ends takes what it started with it: its event streams close and
 * its replies stop, also one that runs without a stream. What the owner started in
 * the browser goes on. Runs over the real Better Auth and the real routes.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import { Elysia } from 'elysia';

import { getDb } from '../../../src/db/database';
import { sseResponse } from '../../../src/lib/sse-stream';
import { apiKeyRoutes } from '../../../src/modules/api-keys/http/api-key-routes';
import { appSettingsRoutes } from '../../../src/modules/app-settings/http/app-settings-routes';
import { listActiveTurns } from '../../../src/modules/generation/application/active-turn-registry';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { apiKeyGuard } from '../../../src/plugins/api-key-guard';
import { requireAuth } from '../../../src/plugins/auth-middleware';
import { authRoutes } from '../../../src/routes/auth';
import { invalidateProviderRoutingCache } from '../../../src/services/providers/core/provider-registry';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
} from '../../../src/services/providers/types';
import { createUsableApiKey, type TestApiKey } from '../../support/api-key-fixture';
import { insertTestChat, insertTestConnector } from '../../support/factories';
import { createApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import { useProviderOverride } from '../../support/providers/fake-agent-provider';
import { waitUntil } from '../../support/wait-until';

const TICK_MS = 10;
const MODEL = 'endless-model';

/** Writes a reply that only an abort ends. */
class EndlessProvider implements AIProvider {
  readonly providerType = 'openai-compatible' as const;
  generateText(): ReturnType<AIProvider['generateText']> {
    return Promise.resolve({ text: 'Title' });
  }
  listModels(): ReturnType<AIProvider['listModels']> {
    return Promise.resolve([]);
  }
  healthcheck() {
    return Promise.resolve();
  }
  async *generateAgentTurnStream({ signal }: AgentTurnRequest): AsyncIterable<AgentEvent> {
    while (!signal?.aborted) {
      yield { type: 'assistant_text_delta', text: 'more ' };
      await Bun.sleep(TICK_MS);
    }
    throw signal.reason;
  }
}

async function* ticks(): AsyncGenerator<{ type: 'tick' }> {
  for (;;) {
    yield { type: 'tick' };
    await Bun.sleep(TICK_MS);
  }
}

const app = createApiTestApp((root: Elysia) =>
  root.group('/api', (group) =>
    group
      .use(apiKeyGuard)
      .use(authRoutes)
      .use(apiKeyRoutes)
      .use(new Elysia().group('/settings', (settings) => settings.use(appSettingsRoutes)))
      .use(respondStreamRoutes)
      .use(
        new Elysia()
          .use(requireAuth)
          .get('/ticks', () => sseResponse(ticks(), 'Ticking stream failed.'))
      )
  )
);

type Credential = Record<string, string>;

function send(method: string, path: string, credential: Credential, body?: unknown) {
  const request = jsonRequest(`/api${path}`, method, body);
  for (const [name, value] of Object.entries(credential)) request.headers.set(name, value);
  return app.handle(request);
}

async function signUp(): Promise<{ userId: string; browser: Credential }> {
  const email = `key-owner-${crypto.randomUUID()}@mangostudio.test`;
  const body = { email, name: 'Key Owner', password: 'correct-horse-battery-staple' };
  const response = await send('POST', '/auth/sign-up/email', {}, body);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers.getSetCookie().map((value) => value.split(';', 1)[0]);
  return { userId: user.id, browser: { cookie: cookie.join('; ') } };
}

const abandoned: (() => Promise<unknown>)[] = [];

/** Reads an event stream in the background until the hub ends it. */
async function read(response: Response) {
  if (!response.body) throw new Error(`expected an event stream | received: ${response.status}`);
  const stream = { status: response.status, text: '', ended: false };
  const reader = response.body.getReader();
  abandoned.push(() => reader.cancel());
  const decoder = new TextDecoder();
  void (async () => {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      stream.text += decoder.decode(next.value as Uint8Array, { stream: true });
    }
    stream.ended = true;
  })();
  await waitUntil(() => stream.text !== '' || stream.ended, 'the first event');
  return stream;
}

async function startTurn(userId: string, credential: Credential, operationId?: string) {
  const chat = await insertTestChat(userId);
  const turn = { chatId: chat.id, prompt: 'Go on', model: MODEL, operationId };
  const response = await send('POST', '/respond/stream', credential, turn);
  return { chatId: chat.id, response };
}

function storedReply(chatId: string) {
  return getDb()
    .selectFrom('messages')
    .select(['isGenerating', 'text', 'parts'])
    .where('chatId', '=', chatId)
    .where('role', '=', 'ai')
    .executeTakeFirstOrThrow();
}

const isRunning = (chatId: string) => listActiveTurns().some((turn) => turn.chatId === chatId);

let owner: Awaited<ReturnType<typeof signUp>>;
let apiKey: TestApiKey;
let keyed: Credential;

beforeEach(async () => {
  installProvider(new EndlessProvider());
  owner = await signUp();
  await insertTestConnector(owner.userId, { enabledModels: [MODEL] });
  invalidateProviderRoutingCache(owner.userId);
  apiKey = await createUsableApiKey(owner.userId, 'full');
  keyed = { [API_KEY_HEADER]: apiKey.key };
});

afterEach(async () => {
  for (const abandon of abandoned.splice(0)) await abandon();
  await waitUntil(() => listActiveTurns().length === 0, 'every turn of the test to stop');
});

const installProvider = useProviderOverride();

const ENDINGS: { name: string; end: () => Promise<unknown> }[] = [
  {
    name: 'its owner revokes it',
    end: async () => {
      const revoked = await send('DELETE', `/api-keys/${apiKey.id}`, owner.browser);
      expect(revoked.status, '(DELETE /api-keys): expected status 204').toBe(204);
    },
  },
  {
    name: 'its owner turns external API access off',
    end: async () => {
      const off = { externalApiSettings: { enabled: false } };
      const saved = await send('PUT', '/settings/app', owner.browser, off);
      expect(saved.status, '(PUT /settings/app): expected status 200').toBe(200);
    },
  },
];

describe('an API key ends because', () => {
  for (const { name, end } of ENDINGS) {
    it(`${name}: its streams close and its turns stop`, async () => {
      const ticking = await read(await send('GET', '/ticks', keyed));
      const streamed = await startTurn(owner.userId, keyed);
      const reply = await read(streamed.response);
      // Answers with a receipt; the turn runs on without a connection.
      const detached = await startTurn(owner.userId, keyed, 'detached-turn');
      expect(detached.response.status).toBe(200);
      const browsers = await startTurn(owner.userId, owner.browser);
      const browserReply = await read(browsers.response);
      await waitUntil(() => isRunning(detached.chatId), 'the detached turn to run');

      await end();

      await waitUntil(() => ticking.ended && reply.ended, 'the streams of the key to end', 3_000);
      for (const { text } of [ticking, reply]) {
        const last = text.trimEnd().split('\n\n').at(-1) ?? '';
        expect(JSON.parse(last.replace(/^data: /, ''))).toEqual({
          type: 'error',
          error: 'The API key is no longer valid.',
          code: ERROR_CODES.UNAUTHORIZED,
          done: true,
        });
      }
      await waitUntil(
        () => !isRunning(streamed.chatId) && !isRunning(detached.chatId),
        'the turns of the key to stop',
        3_000
      );

      for (const { chatId } of [streamed, detached]) {
        await waitUntil(async () => !(await storedReply(chatId)).isGenerating, 'the stored reply');
        const stored = await storedReply(chatId);
        expect(stored.text).toStartWith('more ');
        expect(stored.parts).toContain('user_cancelled');
      }

      const received = browserReply.text.length;
      await waitUntil(() => browserReply.text.length > received, 'the browser reply to go on');
      expect(isRunning(browsers.chatId)).toBe(true);
    });
  }
});

async function expireIn(milliseconds: number): Promise<void> {
  const expiresAt = new Date(Date.now() + milliseconds).toISOString();
  await getDb().updateTable('apikey').set({ expiresAt }).where('id', '=', apiKey.id).execute();
}

it('ends the stream and the turn of a key when it expires', async () => {
  await expireIn(1_500);
  const streamed = await startTurn(owner.userId, keyed);
  const reply = await read(streamed.response);
  expect(reply.ended).toBe(false);

  await waitUntil(() => reply.ended && !isRunning(streamed.chatId), 'the turn to stop', 5_000);
  expect(reply.text).toContain('The API key is no longer valid.');
  await waitUntil(
    async () => !(await storedReply(streamed.chatId)).isGenerating,
    'the stored reply'
  );
  expect((await storedReply(streamed.chatId)).parts).toContain('user_cancelled');
});

it('lets a key stream again after access was turned off and on', async () => {
  for (const enabled of [false, true]) {
    await send('PUT', '/settings/app', owner.browser, { externalApiSettings: { enabled } });
  }

  const ticking = await read(await send('GET', '/ticks', keyed));
  const received = ticking.text.length;
  await waitUntil(() => ticking.text.length > received + 200, 'the stream to go on');
  expect(ticking.ended).toBe(false);
});

it.each([
  ['/api-key/create', { name: 'Second way' }],
  ['/api-key/update', { enabled: false }],
  ['/api-key/delete', {}],
])(
  "refuses Better Auth's own POST %s, which would leave the key's turns running",
  async (path, fields) => {
    const { chatId, response } = await startTurn(owner.userId, keyed);
    await read(response);
    const storedKeys = () =>
      getDb().selectFrom('apikey').select(['id', 'enabled', 'name']).execute();
    const before = await storedKeys();
    const body = path === '/api-key/create' ? fields : { keyId: apiKey.id, ...fields };

    const refused = await send('POST', `/auth${path}`, owner.browser, body);

    expect(refused.status, `(POST ${path}): expected status 404`).toBe(404);
    expect(await refused.json()).toMatchObject({
      error: 'Manage API keys through /api/api-keys.',
      code: ERROR_CODES.NOT_FOUND,
    });
    expect(await storedKeys()).toEqual(before);
    expect(isRunning(chatId)).toBe(true);
  }
);
