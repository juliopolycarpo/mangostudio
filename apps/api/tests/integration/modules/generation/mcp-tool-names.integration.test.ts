/**
 * An MCP server may name a tool in a way no vendor accepts, and a vendor refuses
 * the whole request over it. These turns run against a provider that checks every
 * name the way the vendors do.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments';

import { getDb } from '../../../../src/db/database';
import {
  type StreamEvent,
  streamTextTurn,
} from '../../../../src/modules/generation/application/stream-text-turn';
import { upsertToolSettings } from '../../../../src/modules/tool-settings/infrastructure/tool-settings-repository';
import {
  closeAllMcpClients,
  setMcpClientConnectorForTest,
} from '../../../../src/services/mcp/connection-manager';
import { createContinuationEnvelope } from '../../../../src/services/providers/core/continuation-envelope';
import type { AgentEvent, AgentTurnRequest } from '../../../../src/services/providers/types';
import { makeAgentProfile } from '../../../integration/routes/_respond-stream-helpers';
import { insertTestChat, insertTestUser, type UserFixture } from '../../../support/factories';
import { makeFakeMcpHandle } from '../../../support/fixtures/mcp/fake-handle';
import {
  FakeAgentProvider,
  toolCall,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';

const TOOL = 'admin.tools.list';
const HUB_NAME = `mcp__srv__${TOOL}`;
const LONG_TOOL = 'l'.repeat(80);
const VENDOR_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const installProvider = useProviderOverride();

let user: UserFixture;
let chatId: string;
let calledTools: string[];

/** Refuses a whole request over one name, as Anthropic and OpenAI do. */
function refusedName(request: AgentTurnRequest): string | undefined {
  const names = [
    ...(request.toolDefinitions ?? []).map((tool) => tool.name),
    ...(request.toolResults ?? []).map((result) => result.name),
    ...request.history.flatMap((turn) =>
      (turn.parts ?? []).flatMap((part) => (part.type === 'tool_call' ? part.name : []))
    ),
  ];
  return names.find((name) => !VENDOR_NAME_PATTERN.test(name));
}

function completed(request: AgentTurnRequest, cursor: string): AgentEvent {
  return {
    type: 'turn_completed',
    providerState: JSON.stringify(
      createContinuationEnvelope('openai', 'responses', request, cursor)
    ),
  };
}

/** Calls the tool whose description names `tool` in the first round, then answers. */
function vendorCalling(tool: string | null): FakeAgentProvider {
  return new FakeAgentProvider(function* (request, round) {
    const refused = refusedName(request);
    if (refused !== undefined) {
      yield { type: 'turn_error', error: `400 invalid tool name: ${refused}` };
      return;
    }
    if (tool !== null && round === 1) {
      const definition = request.toolDefinitions?.find((item) => item.description.endsWith(tool));
      yield* toolCall('call-1', definition?.name ?? 'not-offered', {});
    } else {
      yield { type: 'assistant_text_delta', text: 'done' };
    }
    yield completed(request, `resp_${round}`);
  }, 'openai');
}

async function runTurn(
  provider: FakeAgentProvider,
  toolNames: string[] = [HUB_NAME]
): Promise<StreamEvent[]> {
  installProvider(provider);
  const events: StreamEvent[] = [];
  for await (const event of streamTextTurn(
    {
      chatId,
      userId: user.id,
      prompt: 'List the tools.',
      resolvedModel: {
        modelId: 'mcp-names-model',
        providerType: 'openai',
        capabilities: { text: true, image: false, streaming: true, tools: true },
      },
      resolvedAgentProfile: makeAgentProfile({ toolNames, toolsEnabled: true, role: 'both' }),
    },
    getDb()
  )) {
    events.push(event);
  }
  return events;
}

function failures(events: StreamEvent[]): unknown[] {
  return events.filter((event) => event.type === 'error');
}

beforeEach(async () => {
  user = await insertTestUser();
  chatId = (await insertTestChat(user.id)).id;
  calledTools = [];
  const now = Date.now();
  await getDb()
    .insertInto('mcp_servers')
    .values({
      id: `${user.id}-srv`,
      userId: user.id,
      name: 'Srv',
      slug: 'srv',
      transport: 'stdio',
      environmentId: LOCAL_ENVIRONMENT_ID,
      command: 'fake',
      argsJson: '[]',
      envJson: '{}',
      url: null,
      enabled: 1,
      timeoutMs: null,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  setMcpClientConnectorForTest(() =>
    Promise.resolve(
      makeFakeMcpHandle({
        listTools: () =>
          Promise.resolve(
            [TOOL, LONG_TOOL].map((name) => ({
              name,
              description: name,
              inputSchema: { type: 'object' },
            }))
          ),
        callTool: (name) => {
          calledTools.push(name);
          return Promise.resolve({
            contentText: 'three tools',
            isError: false,
            rawContentKinds: ['text'],
            content: [],
          });
        },
      })
    )
  );
});

afterEach(async () => {
  setMcpClientConnectorForTest(null);
  await closeAllMcpClients();
});

describe('MCP tools named in a way vendors refuse', () => {
  it('runs the tool under its own name and shows and stores that name', async () => {
    const events = await runTurn(vendorCalling(TOOL));

    expect(failures(events)).toEqual([]);
    expect(calledTools).toEqual([TOOL]);
    const shown = events.flatMap((event) =>
      event.type === 'tool_call_started' || event.type === 'tool_execution' ? event.name : []
    );
    expect(new Set(shown)).toEqual(new Set([HUB_NAME]));

    const row = await getDb()
      .selectFrom('messages')
      .select('parts')
      .where('chatId', '=', chatId)
      .where('role', '=', 'ai')
      .executeTakeFirstOrThrow();
    expect(JSON.parse(String(row.parts))).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: HUB_NAME })
    );
  });

  it('continues the vendor’s conversation on the next turn', async () => {
    await runTurn(vendorCalling(TOOL));
    const next = vendorCalling(null);
    const events = await runTurn(next);

    expect(failures(events)).toEqual([]);
    const cursor = JSON.parse(next.requests[0]?.providerState ?? '{}').cursor;
    expect(cursor, 'expected the cursor of the previous turn, not a replay').toBe('resp_2');
  });

  it('replays the earlier call after the tool left the agent’s list', async () => {
    await runTurn(vendorCalling(TOOL));
    const next = vendorCalling(null);
    const events = await runTurn(next, []);

    expect(failures(events)).toEqual([]);
    expect(next.requests[0]?.providerState ?? null).toBeNull();
    const replayed = next.requests[0]?.history.flatMap((turn) =>
      (turn.parts ?? []).filter((part) => part.type === 'tool_call')
    );
    expect(replayed, 'expected the earlier tool call in the replay').toHaveLength(1);
  });

  it('offers and runs a tool whose name is too long for a vendor', async () => {
    const events = await runTurn(vendorCalling(LONG_TOOL), ['mcp__srv__*']);

    expect(failures(events)).toEqual([]);
    expect(calledTools).toEqual([LONG_TOOL]);
  });

  it('honors a saved "off" for such a tool', async () => {
    await upsertToolSettings(getDb(), user.id, HUB_NAME, { enabled: false, parameters: {} });
    const provider = vendorCalling(null);
    await runTurn(provider);

    expect(provider.requests[0]?.toolDefinitions ?? []).toEqual([]);
  });
});
