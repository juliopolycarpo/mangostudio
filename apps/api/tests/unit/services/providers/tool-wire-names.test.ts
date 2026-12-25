import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import {
  streamAgentTurn,
  toWireToolDefinitions,
} from '../../../../src/services/providers/core/tool-wire-names';
import type {
  AgentEvent,
  AgentTurnRequest,
  ToolDefinition,
} from '../../../../src/services/providers/types';
import { FakeAgentProvider, reply, toolCall } from '../../../support/providers/fake-agent-provider';

const VENDOR_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DOTTED = 'mcp__srv__admin.tools.list';

function definitions(...names: string[]): ToolDefinition[] {
  return names.map((name) => ({ name, description: name, parameters: { type: 'object' } }));
}

/** Wire name by real name; `definitions` keeps the real name as the description. */
function wireNames(...names: string[]): Record<string, string> {
  return Object.fromEntries(
    toWireToolDefinitions(definitions(...names)).map((tool) => [tool.description, tool.name])
  );
}

function request(overrides: Partial<AgentTurnRequest>): AgentTurnRequest {
  return { userId: 'user-1', modelName: 'model-1', history: [], ...overrides };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

describe('tool wire names', () => {
  it.each(['read_file', 'mcp__github-tools__create_issue', `mcp__srv__${'x'.repeat(54)}`])(
    'sends the accepted name %s as it is',
    (name) => {
      expect(wireNames(name)).toEqual({ [name]: name });
    }
  );

  it.each([
    DOTTED,
    'mcp__srv__files/read',
    'mcp__srv__ação',
    'mcp__srv__two words',
    `mcp__srv__${'x'.repeat(80)}`,
    `mcp__${'s'.repeat(64)}__ping`,
  ])('sends %s in a form every vendor accepts', (name) => {
    const sent = wireNames(name)[name] ?? '';
    expect(sent, `(tool "${name}"): expected a name matching ${VENDOR_NAME_PATTERN}`).toMatch(
      VENDOR_NAME_PATTERN
    );
  });

  it('keeps tools apart that differ only in characters it replaces or cuts', () => {
    const long = `mcp__srv__${'x'.repeat(80)}`;
    const names = ['mcp__srv__a.b', 'mcp__srv__a/b', 'mcp__srv__a_b', `${long}1`, `${long}2`];
    expect(new Set(Object.values(wireNames(...names))).size).toBe(names.length);
  });

  it('gives a tool the same name whatever else is listed, in any order', () => {
    const alone = wireNames(DOTTED)[DOTTED];
    expect(wireNames('mcp__srv__admin_tools_list', 'mcp__srv__a.b', DOTTED)[DOTTED]).toBe(alone);
    expect(wireNames(DOTTED, 'mcp__srv__a.b')[DOTTED]).toBe(alone);
  });

  it('never lets a tool listed under another tool’s wire form take its calls', async () => {
    const taken = wireNames(DOTTED)[DOTTED] ?? '';
    const forward = wireNames(DOTTED, taken);
    expect(forward[taken]).toBe(taken);
    expect(forward[DOTTED]).toMatch(VENDOR_NAME_PATTERN);
    expect(forward[DOTTED]).not.toBe(taken);
    expect(wireNames(taken, DOTTED)).toEqual(forward);

    const provider = new FakeAgentProvider(function* () {
      yield* toolCall('call-1', taken, {});
      yield* toolCall('call-2', forward[DOTTED] ?? '', {});
    });
    const events = await collect(
      streamAgentTurn(provider, request({ toolDefinitions: definitions(DOTTED, taken) }))
    );
    expect(
      events.flatMap((event) => (event.type === 'tool_call_completed' ? event.name : []))
    ).toEqual([taken, DOTTED]);
  });

  it('renames replayed calls and tool results, and gives the caller the real name back', async () => {
    const wire = wireNames(DOTTED)[DOTTED] ?? '';
    const provider = new FakeAgentProvider(function* () {
      yield* toolCall('call-2', wire, {});
      yield* reply('done');
    });
    const sent = request({
      toolDefinitions: definitions(DOTTED),
      toolResults: [{ callId: 'call-1', name: DOTTED, result: '"ok"' }],
      history: [
        {
          id: 'message-1',
          role: 'ai',
          text: '',
          parts: [
            { type: 'tool_call', toolCallId: 'call-1', name: DOTTED, args: {} },
            { type: 'tool_call', toolCallId: 'call-0', name: 'mcp__gone__old.tool', args: {} },
          ],
        },
      ],
    });
    const before = structuredClone(sent);

    const events = await collect(streamAgentTurn(provider, sent));

    const received = provider.requests[0];
    const replayed = (received?.history[0]?.parts ?? []).map((part) =>
      part.type === 'tool_call' ? part.name : part.type
    );
    expect(replayed[0]).toBe(wire);
    expect(replayed[1]).toMatch(VENDOR_NAME_PATTERN);
    expect(received?.toolResults?.[0]?.name).toBe(wire);
    expect(
      events.flatMap((event) =>
        event.type === 'tool_call_started' || event.type === 'tool_call_completed' ? event.name : []
      )
    ).toEqual([DOTTED, DOTTED]);
    // The caller keeps using its request for the next round and for the stored message.
    expect(sent).toEqual(before);
  });

  it('is the only way the modules start an agent turn', async () => {
    const source = join(import.meta.dir, '../../../../src');
    const direct: string[] = [];
    for await (const file of new Bun.Glob('modules/**/*.ts').scan(source)) {
      if ((await Bun.file(join(source, file)).text()).includes('.generateAgentTurnStream(')) {
        direct.push(file);
      }
    }
    expect(direct, 'expected these files to call streamAgentTurn instead').toEqual([]);
  });
});
