import { afterEach, describe, expect, it } from 'bun:test';

import { type ChatActivityList, ChatActivityListSchema } from '@mangostudio/shared/chat';
import Value from 'typebox/value';

import { chatRoutes } from '../../../src/modules/chats/http/chat-routes';
import { registerActiveTurn } from '../../../src/modules/generation/application/active-turn-registry';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { SseRecorder } from '../../support/harness/sse-recorder';
import {
  FakeAgentProvider,
  useProviderOverride,
} from '../../support/providers/fake-agent-provider';
import { buildRespondStreamRequest } from './_respond-stream-helpers';

const MODEL_ID = 'chat-activity-model';

let restoreAuth: (() => void) | null = null;
let releases: (() => void)[] = [];

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  for (const release of releases) release();
  releases = [];
});

const overrideProvider = useProviderOverride();

async function signedInApp() {
  const user = await insertTestUser();
  const { app, restore } = createAuthenticatedApiTestApp(user, chatRoutes, respondStreamRoutes);
  restoreAuth = restore;
  const activity = async (): Promise<ChatActivityList['items']> => {
    const response = await app.handle(new Request('http://localhost/chats/activity'));
    const body: unknown = await response.json();
    expect(response.status, `expected 200 | received: ${JSON.stringify(body)}`).toBe(200);
    expect(Value.Check(ChatActivityListSchema, body)).toBe(true);
    return (body as ChatActivityList).items;
  };
  return { user, app, activity };
}

describe('GET /chats/activity', () => {
  it('names only the caller’s live chats', async () => {
    const { user, activity } = await signedInApp();
    for (const [chatId, userId] of [
      ['mine', user.id],
      ['theirs', `other-${user.id}`],
    ] as const) {
      releases.push(
        registerActiveTurn(`message-${crypto.randomUUID()}`, { userId, chatId, abort: () => {} })
      );
    }

    expect(await activity()).toEqual([{ chatId: 'mine', state: 'answering' }]);
  });

  it('lists a streamed turn while it runs and drops it when the provider fails', async () => {
    const { user, app, activity } = await signedInApp();
    const chat = await insertTestChat(user.id);
    await insertTestConnector(user.id, { enabledModels: [MODEL_ID] });
    const failure = Promise.withResolvers<never>();
    overrideProvider(
      new FakeAgentProvider(async function* () {
        yield { type: 'assistant_text_delta', text: 'half' };
        await failure.promise;
      })
    );

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: chat.id, prompt: 'Hello', model: MODEL_ID })
    );
    const recorder = new SseRecorder(response);
    await recorder.readUntil((event) => event.type === 'text');
    expect(await activity()).toEqual([{ chatId: chat.id, state: 'answering' }]);

    failure.reject(new Error('the provider went away'));
    await recorder.finish();
    expect(await activity()).toEqual([]);
  });
});
