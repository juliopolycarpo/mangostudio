/**
 * `POST /api/respond` saves the user message before it calls the provider. A
 * failed call must leave the transcript readable: the user message followed by an
 * assistant error part, the way `/api/respond/stream` records the same failure,
 * while the HTTP answer stays the mapped error.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ERROR_CODES } from '@mangostudio/shared/errors';
import { sql } from 'kysely';

import { getDb } from '../../../src/db/database';
import { respondRoutes } from '../../../src/modules/generation/http/respond-routes';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { errorHandler } from '../../../src/plugins/error-handler';
import { GenerationDeadlineError } from '../../../src/services/providers/core/generation-deadline';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { useProviderOverride } from '../../support/providers/fake-agent-provider';
import {
  KeyRejectingProviderFake,
  UPSTREAM_REJECTION_TEXT,
  type UpstreamError,
} from '../../support/providers/key-rejecting-providers';
import { refuseAgentTurn } from '../../support/providers/refuse-agent-turn';

const PROVIDER_DETAIL = 'secret-vendor-host text generation';

let restoreAuth: () => void;
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];
let chatId: string;
let modelId: string;

function registerRejectingProvider(failure: Error): void {
  installProvider({
    providerType: 'openai-compatible',
    warmup: () => Promise.resolve(),
    generateText: () => Promise.reject(failure),
    listModels: () => Promise.resolve([]),
    generateAgentTurnStream: refuseAgentTurn,
    healthcheck: () => Promise.resolve(),
  });
}

beforeEach(async () => {
  const user = await insertTestUser();
  const harness = createAuthenticatedApiTestApp(
    user,
    errorHandler,
    respondRoutes,
    respondStreamRoutes
  );
  app = harness.app;
  restoreAuth = harness.restore;

  const chat = await insertTestChat(user.id);
  chatId = chat.id;
  modelId = `respond-failed-turn-model-${chat.id}`;
  await insertTestConnector(user.id, { enabledModels: [modelId] });
});

afterEach(() => {
  restoreAuth();
});

const installProvider = useProviderOverride();

function postRespond(signal?: AbortSignal, path = '/respond'): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, prompt: 'Hello', model: modelId }),
    signal,
  });
}

/** A credential rejection names the adapter that raised it, which the fake's type differs from. */
function withoutProviderName(text: string | undefined): string | undefined {
  return text?.replace(/^The [\w-]+ provider/, 'The provider');
}

interface StoredPart {
  readonly type?: string;
  readonly text?: string;
  readonly status?: string;
  readonly reasonCode?: string;
}

async function readTranscript(): Promise<
  Array<{ role: string; text: string; parts: StoredPart[] }>
> {
  const rows = await getDb()
    .selectFrom('messages')
    .select(['role', 'text', 'parts'])
    .where('chatId', '=', chatId)
    .orderBy('timestamp', 'asc')
    .execute();
  return rows.map((row) => ({
    role: row.role,
    text: row.text,
    parts: row.parts ? (JSON.parse(row.parts) as StoredPart[]) : [],
  }));
}

describe('POST /respond when the provider call fails', () => {
  it('answers 504 for a deadline and persists the error part without the provider detail', async () => {
    registerRejectingProvider(new GenerationDeadlineError(PROVIDER_DETAIL, 120_000));

    const response = await app.handle(postRespond());

    expect(
      response.status,
      `expected 504 for a generation deadline | received ${response.status}`
    ).toBe(504);
    const transcript = await readTranscript();
    expect(
      transcript.map((entry) => entry.role),
      'expected the user message followed by an assistant reply | received an orphaned prompt'
    ).toEqual(['user', 'ai']);
    const reply = transcript[1];
    expect(reply?.parts).toContainEqual({
      type: 'error',
      text: 'The model took too long to respond',
    });
    expect(
      JSON.stringify(reply),
      'expected the transcript to hide the provider detail the deadline error carries'
    ).not.toContain(PROVIDER_DETAIL);
  });

  it('answers 502 with the reason of another failure and persists its error part', async () => {
    registerRejectingProvider(new Error('vendor exploded'));

    const response = await app.handle(postRespond());

    expect(response.status, `expected 502 | received ${response.status}`).toBe(502);
    expect(await response.json()).toEqual({
      error: 'vendor exploded',
      code: ERROR_CODES.PROVIDER_ERROR,
    });
    const reply = (await readTranscript())[1];
    expect(reply?.parts).toContainEqual({ type: 'error', text: 'vendor exploded' });
  });

  it.each<[string, number, UpstreamError | undefined, string]>([
    ['a rejected key', 401, undefined, ERROR_CODES.PROVIDER_CREDENTIAL_REJECTED],
    [
      'a rate limit',
      429,
      { code: 'rate_limit_exceeded', message: 'Rate limit reached. Try again in 20s.' },
      ERROR_CODES.PROVIDER_ERROR,
    ],
    [
      'a gateway that quotes a key',
      400,
      { code: 'bad_gateway', message: 'sk-revoked-0000 refused by http://10.0.0.5:4000/v1' },
      ERROR_CODES.PROVIDER_ERROR,
    ],
  ])('gives the reason /respond/stream gives for %s', async (_case, status, upstream, code) => {
    for (const providerType of ['openai-compatible', 'deepseek'] as const) {
      const fake = new KeyRejectingProviderFake(providerType, status, upstream);
      // Registered as the connector's type; the adapter behind it is the vendor's own.
      installProvider({ ...fake.asAIProvider(), providerType: 'openai-compatible' });

      const streamed = await (await app.handle(postRespond(undefined, '/respond/stream'))).text();
      const streamError = streamed
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as { type: string; error?: string })
        .find((event) => event.type === 'error')?.error;
      const response = await app.handle(postRespond());
      const body = (await response.json()) as { error: string; code?: string };

      expect(response.status, `(${providerType}): ${JSON.stringify(body)}`).toBe(502);
      expect(body.code).toBe(code);
      expect(withoutProviderName(body.error)).toBe(withoutProviderName(streamError));
      const stored = JSON.stringify(await readTranscript());
      for (const secret of [UPSTREAM_REJECTION_TEXT, 'sk-revoked']) {
        expect(body.error).not.toContain(secret);
        expect(stored).not.toContain(secret);
      }
      if (status === 429) expect(body.error).toContain('Try again in 20s.');
    }
  });

  it('keeps a fault of the hub out of the answer', async () => {
    installProvider({
      providerType: 'openai-compatible',
      warmup: () => Promise.resolve(),
      generateText: () => Promise.resolve({ text: 'a reply the hub cannot store' }),
      listModels: () => Promise.resolve([]),
      generateAgentTurnStream: refuseAgentTurn,
      healthcheck: () => Promise.resolve(),
    });

    const db = getDb();
    await sql`CREATE TRIGGER refuse_reply BEFORE INSERT ON messages WHEN NEW.role = 'ai' BEGIN SELECT RAISE(ABORT, 'reply refused by the database'); END`.execute(
      db
    );
    let response: Response;
    try {
      response = await app.handle(postRespond());
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_reply`.execute(db);
    }

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'Text generation failed. Please try again.',
      code: ERROR_CODES.PROVIDER_ERROR,
    });
  });

  it('records a client disconnect as a client_disconnect interruption', async () => {
    const clientDisconnect = new AbortController();
    installProvider({
      providerType: 'openai-compatible',
      warmup: () => Promise.resolve(),
      generateText: (request) =>
        new Promise((_resolve, reject) => {
          // The client hangs up once the provider call is in flight.
          queueMicrotask(() => clientDisconnect.abort());
          request.signal?.addEventListener('abort', () => reject(new Error('aborted by client')), {
            once: true,
          });
        }),
      listModels: () => Promise.resolve([]),
      generateAgentTurnStream: refuseAgentTurn,
      healthcheck: () => Promise.resolve(),
    });

    await app.handle(postRespond(clientDisconnect.signal));

    const reply = (await readTranscript())[1];
    expect(reply?.role, 'expected an assistant row after the client hung up').toBe('ai');
    expect(reply?.parts.find((part) => part.type === 'turn_checkpoint')).toMatchObject({
      status: 'interrupted',
      reasonCode: 'client_disconnect',
    });
  });
});
