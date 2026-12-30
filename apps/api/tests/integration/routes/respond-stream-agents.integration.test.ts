import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import type { AgentEvent, AgentTurnRequest } from '../../../src/services/providers/types';
import { insertTestUser, type UserFixture } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { moduleMockerFor } from '../../support/mocks/module-mocks';
import {
  AgentSettingsError,
  buildRespondStreamRequest,
  makeAgentProfile,
  mockAgentSettings,
  mockDbWithFullCapture,
  mockNoopTools,
  mockPassThroughDb,
  mockProviderRegistry,
  mockVerifiedChatOwnership,
  parsePersistedRecord,
  parseSseEvents,
  resetStreamTestState,
} from './_respond-stream-helpers';

const mockModule = moduleMockerFor(import.meta.dir);

let TEST_USER!: UserFixture;

beforeAll(async () => {
  TEST_USER = await insertTestUser();
});

let restoreAuth: (() => void) | null = null;

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
  resetStreamTestState();
});

/**
 * An agent stream that asks for a tool on every call, so the turn ends only at
 * its tool iteration limit. `configs` gets one entry per provider call.
 */
function askForToolsForever(configs: Array<AgentTurnRequest['generationConfig']>) {
  return async function* (req: AgentTurnRequest): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    configs.push(req.generationConfig);
    const callId = `call-${configs.length}`;
    yield { type: 'tool_call_started', callId, name: 'unknown_tool' };
    yield { type: 'tool_call_completed', callId, name: 'unknown_tool', arguments: '{}' };
    yield { type: 'turn_completed' };
  };
}

describe('POST /respond/stream — agent resolution', () => {
  it('defaults to the Default agent when no agentId is given', async () => {
    const requestedAgentIds: string[] = [];
    await mockVerifiedChatOwnership();
    mockAgentSettings(() => ({
      getAgentProfile: (_db: unknown, _userId: string, agentId: string) => {
        requestedAgentIds.push(agentId);
        return Promise.resolve({ id: 'default' });
      },
    }));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'chat-1', prompt: 'Hello' })
    );

    expect(requestedAgentIds).toEqual(['default']);
    expect(response.headers.get('content-type') ?? '').not.toContain('text/event-stream');
  });

  it('returns 404 for an unknown agent before SSE starts', async () => {
    await mockVerifiedChatOwnership();
    mockAgentSettings(() => ({
      getAgentProfile: () =>
        Promise.reject(new AgentSettingsError('Agent not found.', 404, 'NOT_FOUND')),
    }));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'chat-1',
        prompt: 'Hello',
        agentId: 'user:missing-agent',
      })
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type') ?? '').not.toContain('text/event-stream');
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('Agent not found');
  });

  // Migration 044 carries a dangling `user:<slug>` selection through, and an
  // agent can be deleted out from under a chat at any time. That chat is still
  // usable, so its turns fall back rather than 404 until someone repicks.
  it("falls back to Default when the chat's persisted runner names a deleted agent", async () => {
    const requestedAgentIds: string[] = [];
    await mockVerifiedChatOwnership(null, { kind: 'mangostudio', agentId: 'user:deleted' });
    mockAgentSettings(() => ({
      getAgentProfile: (_db: unknown, _userId: string, agentId: string) => {
        requestedAgentIds.push(agentId);
        if (agentId !== 'default') {
          return Promise.reject(new AgentSettingsError('Agent not found.', 404, 'NOT_FOUND'));
        }
        return Promise.resolve({ id: 'default' });
      },
    }));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'chat-1', prompt: 'Hello' })
    );

    expect(requestedAgentIds).toEqual(['user:deleted', 'default']);
    expect(response.status).not.toBe(404);
  });

  // The page always sends the chat's stored agent, so naming it is not an override.
  it("falls back to Default when the request names the chat's own deleted agent", async () => {
    const requestedAgentIds: string[] = [];
    await mockVerifiedChatOwnership(null, { kind: 'mangostudio', agentId: 'user:deleted' });
    mockAgentSettings(() => ({
      getAgentProfile: (_db: unknown, _userId: string, agentId: string) => {
        requestedAgentIds.push(agentId);
        if (agentId !== 'default') {
          return Promise.reject(new AgentSettingsError('Agent not found.', 404, 'NOT_FOUND'));
        }
        return Promise.resolve({ id: 'default' });
      },
    }));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'chat-1', prompt: 'Hello', agentId: 'user:deleted' })
    );

    expect(requestedAgentIds).toEqual(['user:deleted', 'default']);
    expect(response.status).not.toBe(404);
  });

  it('returns 404 for a missing agent other than the one stored on the chat', async () => {
    await mockVerifiedChatOwnership(null, { kind: 'mangostudio', agentId: 'user:deleted' });
    mockAgentSettings(() => ({
      getAgentProfile: () =>
        Promise.reject(new AgentSettingsError('Agent not found.', 404, 'NOT_FOUND')),
    }));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'chat-1', prompt: 'Hello', agentId: 'user:other' })
    );

    expect(response.status).toBe(404);
  });

  it('sends the selected agent system prompt to the provider', async () => {
    let capturedSystemPrompt: string | undefined;
    let capturedPrompt: string | undefined;
    let capturedToolCount = -1;

    await mockVerifiedChatOwnership();
    mockAgentSettings(() => ({
      getAgentProfile: () =>
        Promise.resolve(
          makeAgentProfile({
            id: 'user:runtime-agent',
            name: 'Runtime Agent',
            kind: 'user',
            role: 'primary',
            source: { type: 'markdown', path: '/tmp/runtime-agent.md' },
            systemPrompt: 'Use the runtime agent system prompt.',
          })
        ),
    }));
    await mockProviderRegistry(async function* streamAgentTurn(req: AgentTurnRequest) {
      await Promise.resolve();
      capturedSystemPrompt = req.systemPrompt;
      capturedPrompt = req.prompt;
      capturedToolCount = req.toolDefinitions?.length ?? 0;
      yield { type: 'assistant_text_delta', text: 'Agent response' };
      yield { type: 'turn_completed', providerState: null };
    });
    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'chat-1',
        prompt: 'Hello',
        model: 'test-model',
        systemPrompt: 'Frontend system prompt must be ignored.',
        agentId: 'user:runtime-agent',
        promptSettings: {
          textSystemPrompt: 'Legacy settings prompt must be ignored.',
          imageSystemPrompt: '',
          agentsMd: {
            id: 'agentsMd',
            label: 'AGENTS.md',
            path: '~/.mango/AGENTS.md',
            enabled: true,
            injectionRole: 'system',
            sendFrequency: 'every-turn',
          },
          claudeMd: {
            id: 'claudeMd',
            label: 'CLAUDE.md',
            path: '~/.claude/CLAUDE.md',
            enabled: true,
            injectionRole: 'system',
            sendFrequency: 'every-turn',
          },
          customRules: [],
        },
      })
    );
    await response.text();

    expect(response.status).toBe(200);
    expect(capturedSystemPrompt).toBe('Use the runtime agent system prompt.');
    expect(capturedPrompt).toBe('Hello');
    expect(capturedToolCount).toBe(0);
  });

  it('does not persist stateless-loop providerState to the database', async () => {
    const dbMock = mockDbWithFullCapture(TEST_USER.id);

    const STATELESS_LOOP_STATE = JSON.stringify({
      schemaVersion: 1,
      provider: 'openai-compatible',
      mode: 'stateless-loop',
      modelName: 'test-model',
      systemPromptHash: 'none',
      toolsetHash: 'abc123',
      loopMessages: [{ role: 'user', content: 'Hello' }],
    });

    await mockVerifiedChatOwnership();

    await mockProviderRegistry(async function* streamStatelessLoop() {
      await Promise.resolve();
      yield { type: 'assistant_text_delta', text: 'Hi' };
      yield { type: 'turn_completed', providerState: STATELESS_LOOP_STATE };
    });

    await mockNoopTools();

    await mockModule('../../../src/db/database', dbMock.moduleFactory);

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'test-chat', prompt: 'Hello', model: 'test-model' })
    );

    const rawText = await response.text();
    const sseEvents = parseSseEvents(rawText);

    const aiMessage = dbMock.insertedMessages.find((m) => m.role === 'ai');
    expect(aiMessage).toBeDefined();
    expect(aiMessage?.providerState).toBeNull();

    const durableUpdate = dbMock.chatSetCalls.find(
      (u) => 'lastProviderState' in u && u.lastProviderState !== null
    );
    expect(durableUpdate).toBeUndefined();

    const contextInfo = sseEvents.find((e) => e.type === 'context_info');
    expect(contextInfo).toMatchObject({ type: 'context_info', mode: 'replay' });
    expect(typeof contextInfo?.estimatedInputTokens).toBe('number');

    const contextUpdate = dbMock.chatSetCalls.find((u) => typeof u.lastContextState === 'string');
    expect(contextUpdate).toBeDefined();

    const persistedContext = parsePersistedRecord(contextUpdate?.lastContextState);
    expect(persistedContext).toMatchObject({ mode: 'replay', severity: 'normal' });
    expect(typeof persistedContext.estimatedInputTokens).toBe('number');
  });

  it('uses selected agent runtime settings when request fields are absent', async () => {
    const configs: Array<AgentTurnRequest['generationConfig']> = [];

    await mockVerifiedChatOwnership();

    await mockModule(
      '../../../src/modules/provider-settings/infrastructure/provider-settings-repository',
      () => ({
        getProviderSettings: () =>
          Promise.resolve({
            provider: 'deepseek',
            thinkingEnabled: true,
            reasoningEffort: 'max',
            maxToolIterations: 3,
          }),
      })
    );
    mockAgentSettings(() => ({
      getAgentProfile: () =>
        Promise.resolve(
          makeAgentProfile({
            id: 'default',
            systemPrompt: 'Chat runtime prompt.',
            thinkingEnabled: true,
            reasoningEffort: 'max',
            maxToolIterations: 3,
          })
        ),
    }));

    await mockProviderRegistry(askForToolsForever(configs), { providerType: 'deepseek' });

    await mockNoopTools();

    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({ chatId: 'test-chat', prompt: 'Hello', model: 'deepseek-chat' })
    );
    await response.text();

    expect(response.status).toBe(200);
    expect(configs[0]).toMatchObject({ thinkingEnabled: true, reasoningEffort: 'max' });
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(3);
  });

  it('lets agent runtime settings override request settings for one turn', async () => {
    const configs: Array<AgentTurnRequest['generationConfig']> = [];

    await mockVerifiedChatOwnership();

    await mockModule(
      '../../../src/modules/provider-settings/infrastructure/provider-settings-repository',
      () => ({
        getProviderSettings: () =>
          Promise.resolve({
            provider: 'deepseek',
            thinkingEnabled: true,
            reasoningEffort: 'max',
            maxToolIterations: 7,
          }),
      })
    );
    mockAgentSettings(() => ({
      getAgentProfile: () =>
        Promise.resolve(
          makeAgentProfile({
            id: 'default',
            systemPrompt: 'Chat runtime prompt.',
            thinkingEnabled: true,
            reasoningEffort: 'max',
            maxToolIterations: 4,
          })
        ),
    }));

    await mockProviderRegistry(askForToolsForever(configs), { providerType: 'deepseek' });

    await mockNoopTools();

    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Hello',
        model: 'deepseek-chat',
        thinkingEnabled: false,
        reasoningEffort: 'high',
        maxToolIterations: 2,
      })
    );
    await response.text();

    expect(response.status).toBe(200);
    expect(configs[0]).toMatchObject({ thinkingEnabled: true, reasoningEffort: 'max' });
    expect(configs, 'provider calls until the tool iteration limit').toHaveLength(4);
  });
});
