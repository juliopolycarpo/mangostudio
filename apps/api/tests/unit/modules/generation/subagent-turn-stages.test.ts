import { describe, expect, test } from 'bun:test';

import type { AgentProfile } from '@mangostudio/shared/agents';
import type { AgentEvent } from '@mangostudio/shared/types';

import {
  assembleSubagentResult,
  createFailedResult,
  recoverSubagentSummary,
  runSubagentStreamLoop,
  type SubagentTurnSession,
} from '../../../../src/modules/generation/application/subagent-turn-stages';
import { normalizeProviderRuntimeSettings } from '../../../../src/services/providers/core/provider-settings-policy';
import type { AgentTurnRequest, GenerationConfig } from '../../../../src/services/providers/types';
import { registerTool } from '../../../../src/services/tools';
import { useIsolatedToolRegistry } from '../../../support/setup/tool-registry-baseline';

/**
 * A provider whose agent stream replays one scripted event list per turn, in
 * order. The stream loop asks for another turn only when the previous one left
 * tool calls pending, so a script with a `tool_call_started` event continues
 * into the next list.
 */
function createScriptedAgentSession(turns: AgentEvent[][]): SubagentTurnSession {
  let turnIndex = 0;
  return {
    input: {
      userId: 'user-subagent-stream',
      signal: new AbortController().signal,
      chatId: 'chat-subagent-trace',
      environmentId: 'env-subagent-trace',
      request: { agentId: 'agent-subagent-trace', task: 'Think out loud.' },
      settings: { defaultMaxTurns: 4 },
    },
    runtime: {
      profile: { id: 'agent-subagent-trace', name: 'Tracer' },
      effectiveSystemPrompt: undefined,
      runtimeSettings: {},
      toolSettingsByName: new Map(),
    },
    resolvedModel: {
      modelId: 'cursor-model',
      capabilities: { text: true, image: false, streaming: true },
    },
    provider: {
      providerType: 'cursor',
      generateAgentTurnStream: async function* () {
        await Promise.resolve();
        for (const event of turns[turnIndex++] ?? []) yield event;
      },
    },
    toolDefinitions: [],
    allowedToolNames: new Set(),
    prompt: 'Summarize this task.',
    transcript: [],
    tools: [],
    summary: '',
  } as unknown as SubagentTurnSession;
}

function reasoningDeltas(count: number): AgentEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    type: 'reasoning_delta' as const,
    text: `t${index} `,
  }));
}

describe('runSubagentStreamLoop reasoning transcript', () => {
  test('folds a run of reasoning deltas into one transcript entry', async () => {
    const deltaCount = 500;
    const session = createScriptedAgentSession([
      [...reasoningDeltas(deltaCount), { type: 'turn_completed' }],
    ]);

    await runSubagentStreamLoop(session);

    const expectedText = Array.from({ length: deltaCount }, (_, index) => `t${index} `).join('');
    expect(
      session.transcript,
      `(subagent transcript): expected 1 system entry after ${deltaCount} reasoning deltas | received ${session.transcript.length} entries`
    ).toEqual([{ role: 'system', text: expectedText }]);
  });

  test('assistant text between reasoning deltas starts a new entry', async () => {
    const session = createScriptedAgentSession([
      [
        { type: 'reasoning_delta', text: 'first ' },
        { type: 'reasoning_delta', text: 'thought' },
        { type: 'assistant_text_delta', text: 'answer' },
        { type: 'reasoning_delta', text: 'second ' },
        { type: 'reasoning_delta', text: 'thought' },
        { type: 'turn_completed' },
      ],
    ]);

    await runSubagentStreamLoop(session);

    expect(session.transcript).toEqual([
      { role: 'system', text: 'first thought' },
      { role: 'system', text: 'second thought' },
    ]);
  });

  test('a tool-call iteration between reasoning runs keeps them separate', async () => {
    const session = createScriptedAgentSession([
      [
        { type: 'reasoning_delta', text: 'plan ' },
        { type: 'reasoning_delta', text: 'a' },
        { type: 'tool_call_started', callId: 'call-1', name: 'tool_not_allowed' },
        {
          type: 'tool_call_completed',
          callId: 'call-1',
          name: 'tool_not_allowed',
          arguments: '{}',
        },
        { type: 'turn_completed' },
      ],
      [
        { type: 'reasoning_delta', text: 'plan ' },
        { type: 'reasoning_delta', text: 'b' },
        { type: 'turn_completed' },
      ],
    ]);

    await runSubagentStreamLoop(session);

    expect(session.transcript).toEqual([
      { role: 'system', text: 'plan a' },
      { role: 'system', text: 'plan b' },
    ]);
  });

  test('ignores empty reasoning deltas instead of opening an empty entry', async () => {
    const session = createScriptedAgentSession([
      [
        { type: 'reasoning_delta', text: '' },
        { type: 'reasoning_delta', text: 'real' },
        { type: 'turn_completed' },
      ],
    ]);

    await runSubagentStreamLoop(session);

    expect(session.transcript).toEqual([{ role: 'system', text: 'real' }]);
  });

  test('stored trace JSON tracks the reasoning text, not the delta count', async () => {
    // 500 short deltas. Before the fold this stored 501 entries, and every
    // entry added 28 bytes of `{"role":"system","text":""},` framing.
    const session = createScriptedAgentSession([
      [...reasoningDeltas(500), { type: 'turn_completed' }],
    ]);

    await runSubagentStreamLoop(session);
    const result = assembleSubagentResult(session, 1);
    const traceJsonBytes = JSON.stringify(result.trace).length;
    const reasoningText = session.transcript[0]?.text ?? '';

    expect(
      result.trace.messages.length,
      `(subagent trace): expected 2 entries (1 reasoning + 1 assistant) | received ${result.trace.messages.length}`
    ).toBe(2);
    // Fixed fields (agent, status, summary) cost a few hundred bytes; per-entry
    // framing is the only part that used to scale with the delta count.
    expect(
      traceJsonBytes,
      `(subagent trace): expected JSON under ${reasoningText.length + 500} bytes for ${reasoningText.length} reasoning characters | received ${traceJsonBytes}`
    ).toBeLessThan(reasoningText.length + 500);
  });

  test('the stored trace carries the folded entry and the closing assistant entry', async () => {
    const session = createScriptedAgentSession([
      [
        ...reasoningDeltas(50),
        { type: 'assistant_text_delta', text: 'All done.' },
        { type: 'turn_completed' },
      ],
    ]);

    await runSubagentStreamLoop(session);
    const result = assembleSubagentResult(session, 1);

    expect(result.trace.messages.map((message) => message.role)).toEqual(['system', 'assistant']);
    expect(result.trace.lastMessage).toBe('All done.');
  });
});

describe('subagent provider settings', () => {
  function captureConfigs() {
    const configs: Array<GenerationConfig | undefined> = [];
    const session = createScriptedAgentSession([]);
    Object.assign(session.runtime, {
      runtimeSettings: normalizeProviderRuntimeSettings('openai', {
        providerCompactionEnabled: false,
        parallelToolCallsEnabled: true,
      }),
    });
    session.provider.generateAgentTurnStream = async function* (req: AgentTurnRequest) {
      await Promise.resolve();
      configs.push(req.generationConfig);
      yield { type: 'turn_completed' };
    };
    return { configs, session };
  }

  test("the tool loop honours the provider's compaction setting", async () => {
    const { configs, session } = captureConfigs();

    await runSubagentStreamLoop(session);

    expect(configs).toHaveLength(1);
    expect(configs[0]?.enableProviderCompaction).toBe(false);
    expect(configs[0]?.parallelToolCallsEnabled).toBe(true);
  });

  test("the summarize turn honours the provider's compaction setting", async () => {
    const { configs, session } = captureConfigs();

    await recoverSubagentSummary(session, {
      providerState: null,
      unansweredToolResults: undefined,
    });

    expect(configs).toHaveLength(1);
    expect(configs[0]?.enableProviderCompaction).toBe(false);
    // It may not call tools, so the parallel-call setting does not apply.
    expect(configs[0]?.parallelToolCallsEnabled).toBe(false);
  });
});

describe('subagent tool results at the end of the loop', () => {
  const TOOL_ROUND: AgentEvent[] = [
    { type: 'tool_call_started', callId: 'call-1', name: 'tool_not_allowed' },
    { type: 'tool_call_completed', callId: 'call-1', name: 'tool_not_allowed', arguments: '{}' },
    { type: 'turn_completed', providerState: 'state-with-call-1' },
  ];

  test('hands back the results the model did not see before the turn limit', async () => {
    const session = createScriptedAgentSession([TOOL_ROUND]);
    Object.assign(session.input.settings, { defaultMaxTurns: 1 });

    expect(await runSubagentStreamLoop(session)).toEqual({
      providerState: 'state-with-call-1',
      unansweredToolResults: [
        expect.objectContaining({ callId: 'call-1', name: 'tool_not_allowed', isError: true }),
      ],
    });
  });

  test('hands back none once the model has answered them', async () => {
    const session = createScriptedAgentSession([
      TOOL_ROUND,
      [{ type: 'turn_completed', providerState: 'state-after-results' }],
    ]);

    expect(await runSubagentStreamLoop(session)).toEqual({
      providerState: 'state-after-results',
      unansweredToolResults: undefined,
    });
  });

  test('words a failed summary turn as the chat does', async () => {
    const session = createScriptedAgentSession([
      [
        { type: 'assistant_text_delta', text: 'half' },
        { type: 'turn_error', error: 'Key sk-live-1234 refused' },
      ],
    ]);

    expect(
      await recoverSubagentSummary(session, {
        providerState: null,
        unansweredToolResults: undefined,
      })
    ).toEqual({ text: 'half', error: 'Key [key] refused' });
  });

  test('a stop during the summary turn does not count as a finished run', async () => {
    const stop = new AbortController();
    const session = createScriptedAgentSession([]);
    Object.assign(session.input, { signal: stop.signal });
    session.provider.generateAgentTurnStream = async function* () {
      await Promise.resolve();
      stop.abort();
      yield { type: 'assistant_text_delta', text: 'half' };
    };

    const recovery = recoverSubagentSummary(session, {
      providerState: null,
      unansweredToolResults: undefined,
    });

    expect(await recovery.catch((error: unknown) => error)).toMatchObject({ code: 'ABORTED' });
  });
});

describe('createFailedResult', () => {
  const failure = {
    profile: { id: 'agent-subagent-trace', name: 'Tracer' } as unknown as AgentProfile,
    status: 'timeout',
    code: 'TIMEOUT',
    message: 'Out of time.',
    durationMs: 1,
  } as const;

  test('does not change when the abandoned child goes on', () => {
    const session = createScriptedAgentSession([]);
    session.tools.push({ callId: 'call-1', name: 'slow_tool' });
    session.transcript.push({ role: 'system', text: 'thinking' });
    const result = createFailedResult({ ...failure, session });

    Object.assign(session.tools[0] ?? {}, { isError: true });
    session.tools.push({ callId: 'call-2', name: 'late_tool' });
    session.transcript.push({ role: 'system', text: 'late thought' });

    expect(result.tools).toEqual([{ callId: 'call-1', name: 'slow_tool' }]);
    expect(result.toolCallCount).toBe(1);
    expect(result.messages).toEqual([
      { role: 'system', text: 'thinking' },
      { role: 'assistant', text: 'Out of time.\nTools executed: slow_tool.' },
    ]);
  });

  test('gives only the reason when the run failed before its first model call', () => {
    const result = createFailedResult(failure);

    expect(result).toMatchObject({ summary: 'Out of time.', toolCallCount: 0, tools: [] });
  });
});

describe('the tools of a session', () => {
  useIsolatedToolRegistry();

  test('include a call that is still running, which a time limit can cut off', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    registerTool({
      definition: { name: 'slow_tool', description: 'Waits.', parameters: { type: 'object' } },
      settings: {
        title: 'Slow tool',
        description: 'Waits.',
        category: 'system',
        enabledByDefault: true,
        canDisable: true,
        retrySafety: 'unknown',
        defaultParameters: {},
        parameterDescriptors: [],
      },
      execute: async () => {
        started.resolve();
        await release.promise;
        return 'done';
      },
    });
    const session = createScriptedAgentSession([
      [
        { type: 'tool_call_completed', callId: 'call-1', name: 'slow_tool', arguments: '{}' },
        { type: 'turn_completed' },
      ],
    ]);
    session.allowedToolNames.add('slow_tool');

    const loop = runSubagentStreamLoop(session);
    await started.promise;
    expect(session.tools).toEqual([{ callId: 'call-1', name: 'slow_tool' }]);
    release.resolve();
    await loop;
  });
});
