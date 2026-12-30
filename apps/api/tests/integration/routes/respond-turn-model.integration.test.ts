/**
 * Which model answers a chat when the request names none: the chat's own, then
 * the agent's, then the one the chat last used. A model no connector serves any
 * more is refused, never swapped for another provider's.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../src/db/database';
import { updateAgentProfile } from '../../../src/modules/agents/application/agent-settings-service';
import { summarizeToNewChatUseCase } from '../../../src/modules/chats/application/context-compaction';
import { respondRoutes } from '../../../src/modules/generation/http/respond-routes';
import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import { errorHandler } from '../../../src/plugins/error-handler';
import { insertTestChat, insertTestConnector, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import {
  FakeAgentProvider,
  reply,
  useProviderOverride,
} from '../../support/providers/fake-agent-provider';

/** Records the model of every text call; the streaming calls are in `requests`. */
class ModelRecordingProvider extends FakeAgentProvider {
  readonly textModels: string[] = [];

  constructor() {
    super(() => reply('done'));
  }

  override generateText(request?: { modelName: string }): Promise<{ text: string }> {
    if (request) this.textModels.push(request.modelName);
    return Promise.resolve({ text: 'done' });
  }
}

const installProvider = useProviderOverride();

let restoreAuth: () => void;
let app: ReturnType<typeof createAuthenticatedApiTestApp>['app'];
let provider: ModelRecordingProvider;
let userId: string;
let chatId: string;
let chatModel: string;
let agentModel: string;
let usedModel: string;

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  const harness = createAuthenticatedApiTestApp(
    user,
    errorHandler,
    respondRoutes,
    respondStreamRoutes
  );
  app = harness.app;
  restoreAuth = harness.restore;
  chatId = (await insertTestChat(userId)).id;
  chatModel = `chat-model-${chatId}`;
  agentModel = `agent-model-${chatId}`;
  usedModel = `used-model-${chatId}`;
  await insertTestConnector(userId, { enabledModels: [chatModel, agentModel, usedModel] });
  provider = new ModelRecordingProvider();
  installProvider(provider);
});

afterEach(() => {
  restoreAuth();
});

async function setChatModel(textModel: string): Promise<void> {
  await getDb().updateTable('chats').set({ textModel }).where('id', '=', chatId).execute();
}

async function pinDefaultAgentModel(model: string): Promise<void> {
  await updateAgentProfile(getDb(), userId, 'default', {
    name: 'Default',
    description: 'General work.',
    role: 'primary',
    systemPrompt: 'Help.',
    model,
    toolNames: [],
    toolsEnabled: false,
    subagentIds: [],
    metadata: {},
  });
}

function post(path: string): Promise<Response> {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, prompt: 'Hello' }),
    })
  );
}

/** Runs one turn on `path` and returns the models the provider was asked for. */
async function modelsAsked(path: string): Promise<string[]> {
  provider.textModels.length = 0;
  provider.requests.length = 0;
  const response = await post(path);
  const body = await response.text();
  expect(`${response.status} ${response.status === 200 ? '' : body}`).toBe('200 ');
  return [...provider.textModels, ...provider.requests.map((request) => request.modelName)];
}

/** One earlier reply on `modelName`, as a turn would have stored it. */
async function insertReply(modelName: string): Promise<void> {
  await getDb()
    .insertInto('messages')
    .values({
      id: `reply-${chatId}`,
      chatId,
      role: 'ai',
      text: 'Earlier answer',
      timestamp: Date.now() - 1000,
      isGenerating: 0,
      modelName,
      interactionMode: 'agent',
    })
    .execute();
}

for (const path of ['/respond', '/respond/stream']) {
  describe(`${path} without a model`, () => {
    it('answers with the model chosen for the chat, over the agent model', async () => {
      await setChatModel(chatModel);
      await pinDefaultAgentModel(agentModel);
      expect(await modelsAsked(path)).toEqual([chatModel]);
    });

    it('answers with the agent model when the chat chose none, over the last used', async () => {
      await insertReply(usedModel);
      await pinDefaultAgentModel(agentModel);
      expect(await modelsAsked(path)).toEqual([agentModel]);
    });

    it('answers with the model the chat last used', async () => {
      await insertReply(usedModel);
      expect(await modelsAsked(path)).toEqual([usedModel]);
    });

    it('refuses when the chat model is served by no connector', async () => {
      await setChatModel(`gone-model-${chatId}`);
      const response = await post(path);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        details: { reason: 'model-removed', modelId: `gone-model-${chatId}` },
      });
      expect([...provider.textModels, ...provider.requests]).toEqual([]);
    });
  });
}

describe('continuing in a new chat', () => {
  it('keeps the model the source chat last used', async () => {
    await insertReply(usedModel);
    const result = await summarizeToNewChatUseCase({ chatId, userId }, getDb());
    const next = await getDb()
      .selectFrom('chats')
      .select('textModel')
      .where('id', '=', result.chatId)
      .executeTakeFirstOrThrow();
    expect(next.textModel).toBe(usedModel);
    expect(provider.textModels).toEqual([usedModel]);
  });

  it('leaves the model to the agent that sets one', async () => {
    await insertReply(usedModel);
    await pinDefaultAgentModel(agentModel);
    const result = await summarizeToNewChatUseCase({ chatId, userId }, getDb());
    const next = await getDb()
      .selectFrom('chats')
      .select('textModel')
      .where('id', '=', result.chatId)
      .executeTakeFirstOrThrow();
    expect(next.textModel).toBeNull();
    expect(provider.textModels).toEqual([agentModel]);
  });
});
