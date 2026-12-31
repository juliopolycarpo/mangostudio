import { afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { respondStreamRoutes } from '../../../src/modules/generation/http/respond-stream-routes';
import type { AgentTurnRequest } from '../../../src/services/providers/types';
import type { RegisteredTool } from '../../../src/services/tools/types';
import { insertTestUser, type UserFixture } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { moduleMockerFor } from '../../support/mocks/module-mocks';
import {
  buildRespondStreamRequest,
  createTestStreamDb,
  makeRegisteredTool,
  mockDbWithMessageCapture,
  mockMultiAgentAppSettings,
  mockPassThroughDb,
  mockProviderRegistry,
  mockSubagentAgentSettings,
  mockSubagentRunner,
  mockToolsModule,
  mockVerifiedChatOwnership,
  parsePersistedParts,
  parseSseEvents,
  realGetTool,
  resetStreamTestState,
} from './_respond-stream-helpers';

const mockModule = moduleMockerFor(import.meta.dir);

async function mockSubagentTools(): Promise<void> {
  await mockToolsModule([
    makeRegisteredTool('noop', 'no-op', () => Promise.resolve({ ok: true })),
    makeRegisteredTool('delegate_to_agent', 'delegate', () => Promise.resolve({})),
  ]);
}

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

describe('POST /respond/stream — subagent delegation', () => {
  it.each(['on', 'off'] as const)(
    'streams subagent lifecycle events and persists a delegation trace with cards %s',
    async (traceVisibility) => {
      const dbMock = mockDbWithMessageCapture(TEST_USER.id);
      const parentToolResults: string[] = [];

      await mockVerifiedChatOwnership();
      await mockMultiAgentAppSettings({ traceVisibility });
      mockSubagentAgentSettings();

      await mockProviderRegistry(async function* streamDelegationLifecycle(req: AgentTurnRequest) {
        await Promise.resolve();
        if (req.agentId === 'user:explorer') {
          yield { type: 'assistant_text_delta', text: 'Found the relevant files.' };
          yield { type: 'turn_completed', providerState: null };
          return;
        }

        if (req.toolResults) {
          parentToolResults.push(req.toolResults[0]?.result ?? '');
          yield { type: 'assistant_text_delta', text: 'Used Explore.' };
          yield { type: 'turn_completed', providerState: null };
          return;
        }

        yield { type: 'tool_call_started', callId: 'delegate-1', name: 'delegate_to_agent' };
        yield {
          type: 'tool_call_completed',
          callId: 'delegate-1',
          name: 'delegate_to_agent',
          arguments: JSON.stringify({
            agentId: 'user:explorer',
            task: 'Find the relevant files for this feature.',
            expectedOutput: 'Concise file summary.',
          }),
        };
        yield { type: 'turn_completed', providerState: null };
      });

      await mockModule('../../../src/db/database', dbMock.moduleFactory);

      const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
      restoreAuth = restore;

      const response = await app.handle(
        buildRespondStreamRequest({
          chatId: 'test-chat',
          prompt: 'Use an explorer.',
          model: 'test-model',
          agentMode: 'agent',
          agentId: 'default',
        })
      );

      expect(response.status).toBe(200);
      const sseEvents = parseSseEvents(await response.text());

      expect(sseEvents.map((event) => event.type)).toContain('subagent_started');
      expect(sseEvents.map((event) => event.type)).toContain('subagent_text');
      expect(sseEvents.map((event) => event.type)).toContain('subagent_completed');
      expect(parentToolResults[0]).toContain('Found the relevant files.');

      const aiMessage = dbMock.insertedMessages.find((message) => message.role === 'ai');
      expect(aiMessage).toBeDefined();
      const parts = parsePersistedParts(aiMessage?.parts);
      expect(parts.find((part) => part.type === 'subagent_trace')).toMatchObject({
        type: 'subagent_trace',
        toolCallId: 'delegate-1',
        agentId: 'user:explorer',
        status: 'completed',
        summary: 'Found the relevant files.',
      });
    }
  );

  it("shows a subagent's image in the parent message and lists it in the gallery", async () => {
    const insertedMessages: Array<Record<string, unknown>> = [];
    const galleryRows: Array<Record<string, unknown>> = [];
    const childToolResults: string[] = [];

    await mockVerifiedChatOwnership();
    mockSubagentAgentSettings({
      subagentOverrides: { toolNames: ['generate_image'], toolsEnabled: true },
    });
    await mockProviderRegistry(
      async function* streamSubagentImage(req: AgentTurnRequest) {
        await Promise.resolve();
        if (req.toolResults) {
          if (req.agentId === 'user:explorer') {
            childToolResults.push(req.toolResults[0]?.result ?? '');
          }
          yield { type: 'assistant_text_delta', text: 'I made the logo.' };
          yield { type: 'turn_completed', providerState: null };
          return;
        }
        const [callId, name, args] =
          req.agentId === 'user:explorer'
            ? ['image-1', 'generate_image', { prompt: 'A mango logo', model: 'test-image-model' }]
            : ['delegate-1', 'delegate_to_agent', { agentId: 'user:explorer', task: 'Logo.' }];
        yield { type: 'tool_call_completed', callId, name, arguments: JSON.stringify(args) };
        yield { type: 'turn_completed', providerState: null };
      },
      { generateImage: () => Promise.resolve({ imageUrl: '/images/subagent-logo.png' }) }
    );
    const db = createTestStreamDb({
      userId: TEST_USER.id,
      insertedMessages,
      onInsert: (table, values) => {
        if (table === 'generated_images') galleryRows.push({ ...values });
      },
    });
    await mockModule('../../../src/db/database', () => ({ getDb: () => db }));
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Have a logo made.',
        model: 'test-model',
        agentMode: 'agent',
        agentId: 'default',
      })
    );
    const events = parseSseEvents(await response.text());

    expect(childToolResults[0]).toContain('/images/subagent-logo.png');
    const image = {
      toolCallId: 'delegate-1',
      prompt: 'A mango logo',
      imageUrl: '/images/subagent-logo.png',
      modelName: 'test-image-model',
    };
    expect(events.filter(({ type }) => type === 'image_generation_completed')).toMatchObject([
      image,
    ]);
    const aiMessage = insertedMessages.find((message) => message.role === 'ai');
    const imageParts = parsePersistedParts(aiMessage?.parts).filter(
      (part) => part.type === 'generated_image'
    );
    expect(imageParts).toMatchObject([{ ...image, status: 'completed' }]);
    expect(galleryRows).toMatchObject([
      { ...image, userId: TEST_USER.id, metadataJson: '{"quality":"1K"}' },
    ]);
  });

  it("tells the subagent's model and trace that its image call missed an image", async () => {
    let providerCalls = 0;
    const childToolResults: AgentTurnRequest['toolResults'] = [];
    const insertedMessages: Array<Record<string, unknown>> = [];

    await mockVerifiedChatOwnership();
    mockSubagentAgentSettings({
      subagentOverrides: { toolNames: ['generate_image'], toolsEnabled: true },
    });
    await mockProviderRegistry(
      async function* streamFailedSubagentImage(req: AgentTurnRequest) {
        await Promise.resolve();
        if (req.toolResults) {
          if (req.agentId === 'user:explorer') childToolResults.push(...req.toolResults);
          yield { type: 'assistant_text_delta', text: 'No logo.' };
          yield { type: 'turn_completed', providerState: null };
          return;
        }
        const [callId, name, args] =
          req.agentId === 'user:explorer'
            ? [
                'image-1',
                'generate_image',
                { prompt: 'A mango logo', model: 'test-image-model', count: 2 },
              ]
            : ['delegate-1', 'delegate_to_agent', { agentId: 'user:explorer', task: 'Logo.' }];
        yield { type: 'tool_call_completed', callId, name, arguments: JSON.stringify(args) };
        yield { type: 'turn_completed', providerState: null };
      },
      {
        generateImage: () => {
          providerCalls += 1;
          return providerCalls === 1
            ? Promise.resolve({ imageUrl: '/images/subagent-logo.png' })
            : Promise.reject(new Error('image quota exhausted'));
        },
      }
    );
    const db = createTestStreamDb({ userId: TEST_USER.id, insertedMessages });
    await mockModule('../../../src/db/database', () => ({ getDb: () => db }));
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Have a logo made.',
        model: 'test-model',
        agentMode: 'agent',
        agentId: 'default',
      })
    );
    await response.text();

    expect(childToolResults).toMatchObject([{ callId: 'image-1', isError: true }]);
    expect(childToolResults[0]?.result).toContain('image quota exhausted');
    expect(childToolResults[0]?.result).toContain('Made 1 of 2 images');
    const aiMessage = insertedMessages.find((message) => message.role === 'ai');
    const trace = parsePersistedParts(aiMessage?.parts).find(
      (part) => part.type === 'subagent_trace'
    );
    expect(trace).toMatchObject({ tools: [{ callId: 'image-1', isError: true }] });
  });

  it("ends a subagent's image call at the tool's configured time limit", async () => {
    const childToolResults: AgentTurnRequest['toolResults'] = [];
    let providerSignal: AbortSignal | undefined;
    // The real tool with a limit below the 5s a user can save, so the test is quick.
    const imageTool = realGetTool('generate_image') as RegisteredTool;

    await mockVerifiedChatOwnership();
    // Far longer than the tool's limit, so only that limit can end the call in time.
    await mockMultiAgentAppSettings({ timeoutMs: 3_000 });
    mockSubagentAgentSettings({
      subagentOverrides: { toolNames: ['generate_image'], toolsEnabled: true },
    });
    await mockToolsModule([
      {
        ...imageTool,
        settings: {
          ...imageTool.settings,
          defaultParameters: { ...imageTool.settings.defaultParameters, timeoutSeconds: 0.05 },
          parameterDescriptors: imageTool.settings.parameterDescriptors.map((descriptor) =>
            descriptor.name === 'timeoutSeconds' ? { ...descriptor, min: 0 } : descriptor
          ),
        },
      },
      makeRegisteredTool('delegate_to_agent', 'delegate', () => Promise.resolve({})),
    ]);
    await mockProviderRegistry(
      async function* streamSlowSubagentImage(req: AgentTurnRequest) {
        await Promise.resolve();
        if (req.toolResults) {
          if (req.agentId === 'user:explorer') childToolResults.push(...req.toolResults);
          yield { type: 'assistant_text_delta', text: 'It took too long.' };
          yield { type: 'turn_completed', providerState: null };
          return;
        }
        const [callId, name, args] =
          req.agentId === 'user:explorer'
            ? ['image-1', 'generate_image', { prompt: 'A mango logo', model: 'test-image-model' }]
            : ['delegate-1', 'delegate_to_agent', { agentId: 'user:explorer', task: 'Logo.' }];
        yield { type: 'tool_call_completed', callId, name, arguments: JSON.stringify(args) };
        yield { type: 'turn_completed', providerState: null };
      },
      {
        generateImage: (request) => {
          providerSignal = request.signal as AbortSignal;
          return new Promise<never>(() => undefined);
        },
      }
    );
    const db = createTestStreamDb({ userId: TEST_USER.id, insertedMessages: [] });
    await mockModule('../../../src/db/database', () => ({ getDb: () => db }));
    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Have a logo made.',
        model: 'test-model',
        agentMode: 'agent',
        agentId: 'default',
      })
    );
    await response.text();

    expect(childToolResults).toMatchObject([{ callId: 'image-1', isError: true }]);
    expect(childToolResults[0]?.result).toContain('timed out after 50ms');
    expect(providerSignal?.aborted).toBe(true);
  });

  it('forces a summarize follow-up turn when the subagent runs tools but never streams text', async () => {
    const parentToolResults: string[] = [];
    let summarizeTurnCount = 0;

    await mockVerifiedChatOwnership();
    mockSubagentAgentSettings({
      subagentOverrides: { toolNames: ['noop'], toolsEnabled: true },
    });

    await mockSubagentTools();

    await mockProviderRegistry(async function* streamSummarizeFallback(req: AgentTurnRequest) {
      await Promise.resolve();
      if (req.agentId === 'user:explorer') {
        yield* streamExplorerToolTurn(req, () => {
          summarizeTurnCount += 1;
        });
        return;
      }

      if (req.toolResults) {
        parentToolResults.push(req.toolResults[0]?.result ?? '');
        yield { type: 'assistant_text_delta', text: 'OK' };
        yield { type: 'turn_completed', providerState: null };
        return;
      }

      yield { type: 'tool_call_started', callId: 'delegate-1', name: 'delegate_to_agent' };
      yield {
        type: 'tool_call_completed',
        callId: 'delegate-1',
        name: 'delegate_to_agent',
        arguments: JSON.stringify({
          agentId: 'user:explorer',
          task: 'Run tools without producing text.',
        }),
      };
      yield { type: 'turn_completed', providerState: null };
    });

    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Use an explorer.',
        model: 'test-model',
        agentMode: 'agent',
        agentId: 'default',
      })
    );

    expect(response.status).toBe(200);
    const sseEvents = parseSseEvents(await response.text());
    expect(sseEvents.map((event) => event.type)).toContain('subagent_text');
    expect(parentToolResults[0]).toContain('I explored the files.');
    expect(summarizeTurnCount).toBe(1);
  });

  it.each([
    {
      outcome: 'writes its summary',
      summaryTurn: [
        { type: 'assistant_text_delta', text: 'Two files matter.' },
        { type: 'turn_completed', providerState: null },
      ],
      finalEvent: 'subagent_completed',
      parentReads: {
        status: 'completed',
        summary: 'Let me look.\n\nTwo files matter.',
        toolCallCount: 1,
      },
    },
    {
      outcome: 'is refused by the provider',
      summaryTurn: [{ type: 'turn_error', error: 'HTTP 529 overloaded' }],
      finalEvent: 'subagent_failed',
      parentReads: {
        status: 'failed',
        error: 'HTTP 529 overloaded',
        summary:
          'Subagent could not write its final summary: HTTP 529 overloaded\nTools executed: noop.\nText before the failure:\nLet me look.',
        toolCallCount: 1,
      },
    },
  ])(
    'answers the last tool call at the turn limit when the subagent $outcome',
    async ({ summaryTurn, finalEvent, parentReads }) => {
      const parentToolResults: string[] = [];
      const explorerRequests: AgentTurnRequest[] = [];
      await mockVerifiedChatOwnership();
      mockSubagentAgentSettings({
        subagentOverrides: { toolNames: ['noop'], toolsEnabled: true },
      });
      await mockSubagentTools();
      await mockProviderRegistry(async function* streamTurnLimit(req: AgentTurnRequest) {
        await Promise.resolve();
        if (req.agentId === 'user:explorer') {
          explorerRequests.push(req);
          if (explorerRequests.length > 1) {
            yield* summaryTurn;
            return;
          }
          yield { type: 'assistant_text_delta', text: 'Let me look.' };
          yield { type: 'tool_call_started', callId: 'noop-1', name: 'noop' };
          yield { type: 'tool_call_completed', callId: 'noop-1', name: 'noop', arguments: '{}' };
          yield { type: 'turn_completed', providerState: 'state-with-noop-1' };
          return;
        }
        if (req.toolResults) {
          parentToolResults.push(req.toolResults[0]?.result ?? '');
          yield { type: 'turn_completed', providerState: null };
          return;
        }
        yield { type: 'tool_call_started', callId: 'delegate-1', name: 'delegate_to_agent' };
        yield {
          type: 'tool_call_completed',
          callId: 'delegate-1',
          name: 'delegate_to_agent',
          arguments: JSON.stringify({ agentId: 'user:explorer', task: 'Look.', maxTurns: 1 }),
        };
        yield { type: 'turn_completed', providerState: null };
      });
      await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));
      const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
      restoreAuth = restore;

      const response = await app.handle(
        buildRespondStreamRequest({
          chatId: 'test-chat',
          prompt: 'Use an explorer.',
          model: 'test-model',
          agentMode: 'agent',
          agentId: 'default',
        })
      );
      const eventTypes = parseSseEvents(await response.text()).map((event) => event.type);

      expect(JSON.parse(parentToolResults[0] ?? 'null')).toMatchObject(parentReads);
      expect(explorerRequests).toHaveLength(2);
      expect(explorerRequests[1]).toMatchObject({
        providerState: 'state-with-noop-1',
        toolResults: [{ callId: 'noop-1', name: 'noop' }],
        toolDefinitions: [{ name: 'noop' }],
        toolChoice: 'none',
      });
      expect(eventTypes).toContain(finalEvent);
    }
  );

  it('gives the parent a timeout result when the subagent never answers', async () => {
    const parentToolResults: string[] = [];

    await mockVerifiedChatOwnership();
    await mockMultiAgentAppSettings({ timeoutMs: 25 });
    mockSubagentAgentSettings();

    await mockSubagentTools();

    await mockProviderRegistry(async function* streamTimeoutFallback(req: AgentTurnRequest) {
      await Promise.resolve();
      if (req.agentId === 'user:explorer') await new Promise(() => undefined);
      if (req.toolResults) {
        parentToolResults.push(req.toolResults[0]?.result ?? '');
        yield { type: 'assistant_text_delta', text: 'OK' };
        yield { type: 'turn_completed', providerState: null };
        return;
      }

      yield { type: 'tool_call_started', callId: 'delegate-1', name: 'delegate_to_agent' };
      yield {
        type: 'tool_call_completed',
        callId: 'delegate-1',
        name: 'delegate_to_agent',
        arguments: JSON.stringify({ agentId: 'user:explorer', task: 'Hang forever.' }),
      };
      yield { type: 'turn_completed', providerState: null };
    });

    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    const response = await app.handle(
      buildRespondStreamRequest({
        chatId: 'test-chat',
        prompt: 'Use an explorer.',
        model: 'test-model',
        agentMode: 'agent',
        agentId: 'default',
      })
    );

    expect(response.status).toBe(200);
    await response.text();
    expect(parentToolResults[0]).toContain('"status":"timeout"');
    expect(parentToolResults[0]).toContain('Subagent timed out after 25ms.');
  });

  it('runs 1000+ delegation cycles with 0% empty tool results', async () => {
    let delegationIndex = 0;
    let validatedToolResults = 0;

    await mockVerifiedChatOwnership();
    await mockMultiAgentAppSettings({ traceVisibility: 'off', maxSubagentCalls: 10 });
    mockSubagentAgentSettings();

    mockSubagentRunner(() => ({
      runSubagentTurn: () =>
        Promise.resolve({
          agentId: 'user:explorer',
          agentName: 'Explore',
          status: 'completed',
          summary: 'OK',
          messages: [{ role: 'assistant', text: 'OK' }],
          toolCallCount: 0,
          tools: [],
          durationMs: 1,
          trace: {
            type: 'subagent_trace',
            toolCallId: '',
            agentId: 'user:explorer',
            agentName: 'Explore',
            status: 'completed',
            summary: 'OK',
            toolCallCount: 0,
            lastMessage: 'OK',
            messages: [{ role: 'assistant', text: 'OK' }],
            tools: [],
          },
        }),
    }));

    await mockSubagentTools();

    await mockProviderRegistry(async function* streamManyDelegations(req: AgentTurnRequest) {
      await Promise.resolve();
      if (req.toolResults) {
        const raw = req.toolResults[0]?.result ?? '';
        const parsed = JSON.parse(raw) as { summary?: unknown; tools?: unknown };
        if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
          throw new Error(`Empty subagent summary detected: ${raw.slice(0, 200)}`);
        }
        expect(parsed.tools).toBeUndefined();
        validatedToolResults += 1;
        yield { type: 'assistant_text_delta', text: 'OK' };
        yield { type: 'turn_completed', providerState: null };
        return;
      }

      delegationIndex += 1;
      const callId = `delegate-${delegationIndex}`;
      yield { type: 'tool_call_started', callId, name: 'delegate_to_agent' };
      yield {
        type: 'tool_call_completed',
        callId,
        name: 'delegate_to_agent',
        arguments: JSON.stringify({ agentId: 'user:explorer', task: `Cycle ${callId}` }),
      };
      yield { type: 'turn_completed', providerState: null };
    });

    await mockModule('../../../src/db/database', mockPassThroughDb(TEST_USER.id));

    const { app, restore } = createAuthenticatedApiTestApp(TEST_USER, respondStreamRoutes);
    restoreAuth = restore;

    for (let i = 0; i < 1000; i++) {
      const response = await app.handle(
        buildRespondStreamRequest({
          chatId: 'test-chat',
          prompt: `Cycle ${i}`,
          model: 'test-model',
          agentMode: 'agent',
          agentId: 'default',
        })
      );
      expect(response.status).toBe(200);
      // A throw inside the fake provider reaches the client as an event on this 200.
      const failures = parseSseEvents(await response.text()).filter(
        (event) => event.type === 'error'
      );
      expect(failures, `(delegation cycle ${i}): expected no error event`).toEqual([]);
    }

    expect(validatedToolResults).toBe(1000);
  }, 60_000);
});

async function* streamExplorerToolTurn(
  req: AgentTurnRequest,
  onSummarizeTurn: () => void
): AsyncIterable<Record<string, unknown>> {
  await Promise.resolve();
  if (isExplorerSummarizeTurn(req)) {
    onSummarizeTurn();
    yield { type: 'assistant_text_delta', text: 'I explored the files.' };
    yield { type: 'turn_completed', providerState: null };
    return;
  }

  if (req.toolResults) {
    yield { type: 'turn_completed', providerState: null };
    return;
  }

  yield { type: 'tool_call_started', callId: 'noop-1', name: 'noop' };
  yield { type: 'tool_call_completed', callId: 'noop-1', name: 'noop', arguments: '{}' };
  yield { type: 'tool_call_started', callId: 'noop-2', name: 'noop' };
  yield { type: 'tool_call_completed', callId: 'noop-2', name: 'noop', arguments: '{}' };
  yield { type: 'turn_completed', providerState: null };
}

function isExplorerSummarizeTurn(req: AgentTurnRequest): boolean {
  return req.toolChoice === 'none' && typeof req.prompt === 'string' && req.prompt.length > 0;
}
