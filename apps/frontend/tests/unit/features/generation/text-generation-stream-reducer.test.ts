import { describe, expect, it } from 'bun:test';

import type { StreamChunk } from '@mangostudio/shared/streaming';
import type { MessagePart } from '@mangostudio/shared/types';

import {
  createTextGenerationStreamState,
  reduceTextGenerationStreamChunk,
  settleUnfinishedExternalTurn,
  settleUnfinishedImageParts,
} from '../../../../src/features/generation/text-generation-stream-reducer';

const REDUCER_OPTIONS = { pendingSubagentName: 'Pending subagent' };

const EXTERNAL_ACTIVITY_PREFIX: StreamChunk[] = [
  {
    type: 'external_session_started',
    sessionId: 'hub-session-1',
    targetId: 'codex',
    resumed: false,
    done: false,
  },
  {
    type: 'external_activity_started',
    callId: 'call-1',
    name: 'shell',
    kind: 'command',
    title: 'ls',
    done: false,
  },
  { type: 'external_reasoning_started', done: false },
];

function reduceChunks(chunks: StreamChunk[]) {
  return chunks.reduce(
    (state, chunk) => reduceTextGenerationStreamChunk(state, chunk, REDUCER_OPTIONS),
    createTextGenerationStreamState({
      userMessageId: 'optimistic-user-1',
      aiMessageId: 'optimistic-ai-1',
    })
  );
}

function getPartsByType<TType extends MessagePart['type']>(parts: MessagePart[], type: TType) {
  return parts.filter((part): part is Extract<MessagePart, { type: TType }> => part.type === type);
}

describe('text generation stream reducer', () => {
  it.each(['cancelled-by-user', 'runtime-disconnected'] as const)(
    'settles pending external activity on a local %s before a terminal chunk arrives',
    (reason) => {
      const state = reduceChunks(EXTERNAL_ACTIVITY_PREFIX);
      const settled = settleUnfinishedExternalTurn(state, reason);

      expect(settled.parts.map((part) => part.type)).toEqual([
        'external_turn',
        'external_activity',
      ]);
      expect(settled.parts[0]).toMatchObject({ status: 'terminal', terminalReason: reason });
      expect(settled.parts[1]).toMatchObject({
        status: reason === 'cancelled-by-user' ? 'cancelled' : 'failed',
      });
      expect(settled.aiMessageUpdate?.patch.parts).toBe(settled.parts);
      expect(settled.openExternalThinkingIndex).toBeNull();
      expect(settleUnfinishedExternalTurn(settled, 'completed')).toBe(settled);
    }
  );

  it('publishes settled external parts at terminal handling and keeps them through done', () => {
    const terminal = reduceChunks([
      ...EXTERNAL_ACTIVITY_PREFIX,
      { type: 'external_turn_completed', reason: 'completed', done: false },
    ]);

    expect(terminal.aiMessageUpdate?.patch.parts?.[1]).toMatchObject({ status: 'completed' });
    const done = reduceTextGenerationStreamChunk(
      terminal,
      { type: 'done', done: true, messageId: 'server-ai-1' },
      REDUCER_OPTIONS
    );
    expect(done.aiMessageUpdate?.patch).toMatchObject({
      isGenerating: false,
      parts: terminal.parts,
    });
    expect(done.parts).toBe(terminal.parts);
    expect(done.sealed).toBe(true);
  });

  describe('a turn waiting for the runtime to take it', () => {
    const waiting = (cause?: 'runtime-unreachable' | 'runtime-busy'): StreamChunk => ({
      type: 'external_turn_waiting',
      ...(cause ? { cause } : {}),
      done: false,
    });

    it('marks the turn record with the cause and clears it when the wait ends', () => {
      const waited = reduceChunks([...EXTERNAL_ACTIVITY_PREFIX, waiting('runtime-busy')]);
      expect(waited.parts[0], 'expected the turn record to carry the cause').toMatchObject({
        waiting: 'runtime-busy',
      });
      expect(waited.aiMessageUpdate?.patch.parts).toBe(waited.parts);

      const cleared = reduceTextGenerationStreamChunk(waited, waiting(), REDUCER_OPTIONS);
      expect(
        cleared.parts[0],
        'expected no waiting field after the clearing chunk'
      ).not.toHaveProperty('waiting');
    });

    it('drops the wait when the turn settles, so a settled turn never reads as waiting', () => {
      const settled = reduceChunks([
        ...EXTERNAL_ACTIVITY_PREFIX,
        waiting('runtime-unreachable'),
        { type: 'external_turn_completed', reason: 'cancelled-by-user', done: false },
      ]);

      expect(settled.parts[0]).toMatchObject({ status: 'terminal' });
      expect(settled.parts[0]).not.toHaveProperty('waiting');
    });

    it('drops the wait when a local stop settles the turn', () => {
      const state = reduceChunks([...EXTERNAL_ACTIVITY_PREFIX, waiting('runtime-busy')]);
      const settled = settleUnfinishedExternalTurn(state, 'runtime-disconnected');

      expect(settled.parts[0]).not.toHaveProperty('waiting');
    });

    it('ignores a late report once the turn is terminal', () => {
      const settled = reduceChunks([
        ...EXTERNAL_ACTIVITY_PREFIX,
        { type: 'external_turn_completed', reason: 'completed', done: false },
        waiting('runtime-busy'),
      ]);

      expect(settled.parts[0]).not.toHaveProperty('waiting');
    });
  });

  it('builds separate thinking segments across tool boundaries', () => {
    const state = reduceChunks([
      { type: 'thinking_start', done: false },
      { type: 'thinking', text: 'before tool', done: false },
      { type: 'tool_call_started', callId: 'tool-1', name: 'search', done: false },
      { type: 'thinking_start', done: false },
      { type: 'thinking', text: 'after tool', done: false },
      { type: 'text', text: 'answer', done: false },
    ]);

    expect(getPartsByType(state.parts, 'thinking')).toEqual([
      { type: 'thinking', text: 'before tool' },
      { type: 'thinking', text: 'after tool' },
    ]);
    expect(state.text).toBe('answer');
  });

  it('updates tool call parts and tolerates malformed argument payloads', () => {
    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-1', name: 'search', done: false },
      {
        type: 'tool_call_completed',
        callId: 'tool-1',
        name: 'search',
        arguments: '{not-json',
        done: false,
      },
      {
        type: 'tool_result',
        callId: 'tool-1',
        result: { hits: 2 },
        isError: false,
        done: false,
      },
    ]);

    expect(state.parts).toEqual([
      { type: 'tool_call', toolCallId: 'tool-1', name: 'search', args: {} },
      {
        type: 'tool_result',
        toolCallId: 'tool-1',
        content: JSON.stringify({ hits: 2 }),
        isError: false,
      },
    ]);
  });

  it('upserts lifecycle snapshots onto existing tool call parts', () => {
    const queued = {
      status: 'queued',
      source: 'builtin',
      queuedAt: 1_000,
    } as const;
    const succeeded = {
      status: 'succeeded',
      source: 'builtin',
      queuedAt: 1_000,
      startedAt: 1_001,
      finishedAt: 1_400,
      durationMs: 399,
    } as const;
    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-1', name: 'search', done: false },
      {
        type: 'tool_call_completed',
        callId: 'tool-1',
        name: 'search',
        arguments: '{"q":"x"}',
        done: false,
      },
      { type: 'tool_execution', callId: 'tool-1', name: 'search', execution: queued, done: false },
      {
        type: 'tool_execution',
        callId: 'tool-1',
        name: 'search',
        execution: succeeded,
        done: false,
      },
    ]);

    const toolCalls = getPartsByType(state.parts, 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].execution).toEqual(succeeded);
  });

  it('creates a tool call part when a lifecycle transition arrives without start events', () => {
    const cancelled = {
      status: 'cancelled',
      source: 'mcp',
      queuedAt: 1_000,
      finishedAt: 1_050,
      reasonCode: 'user_cancelled',
    } as const;
    const state = reduceChunks([
      {
        type: 'tool_execution',
        callId: 'tool-9',
        name: 'mcp__demo__slow',
        execution: cancelled,
        done: false,
      },
    ]);

    expect(state.parts).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'tool-9',
        name: 'mcp__demo__slow',
        args: {},
        execution: cancelled,
      },
    ]);
  });

  it('upserts generated image parts as image events progress', () => {
    const state = reduceChunks([
      {
        type: 'image_generation_started',
        imageId: 'image-1',
        toolCallId: 'tool-1',
        prompt: 'cat portrait',
        done: false,
      },
      {
        type: 'image_generation_completed',
        imageId: 'image-1',
        toolCallId: 'tool-1',
        prompt: 'cat portrait',
        imageUrl: 'https://example.com/cat.png',
        modelName: 'flux',
        generationTime: '1.3s',
        done: false,
      },
      {
        type: 'image_generation_started',
        imageId: 'image-2',
        toolCallId: 'tool-2',
        prompt: 'dog portrait',
        done: false,
      },
      {
        type: 'image_generation_failed',
        imageId: 'image-2',
        toolCallId: 'tool-2',
        prompt: 'dog portrait',
        error: 'provider failed',
        modelName: 'flux',
        generationTime: '2.1s',
        done: false,
      },
    ]);

    expect(getPartsByType(state.parts, 'generated_image')).toEqual([
      {
        type: 'generated_image',
        imageId: 'image-1',
        toolCallId: 'tool-1',
        status: 'completed',
        prompt: 'cat portrait',
        imageUrl: 'https://example.com/cat.png',
        modelName: 'flux',
        generationTime: '1.3s',
      },
      {
        type: 'generated_image',
        imageId: 'image-2',
        toolCallId: 'tool-2',
        status: 'error',
        prompt: 'dog portrait',
        error: 'provider failed',
        modelName: 'flux',
        generationTime: '2.1s',
      },
    ]);
  });

  // `errorCode` is what lets `GeneratedImagePart` localize an interrupted
  // abandon instead of showing the model-facing English text verbatim.
  it('carries errorCode from an image_generation_failed chunk onto the part', () => {
    const state = reduceChunks([
      {
        type: 'image_generation_failed',
        imageId: 'image-1',
        toolCallId: 'tool-1',
        prompt: 'cat portrait',
        error: 'The turn was interrupted before this image was generated.',
        errorCode: 'image_generation_interrupted',
        done: false,
      },
    ]);

    expect(getPartsByType(state.parts, 'generated_image')).toEqual([
      {
        type: 'generated_image',
        imageId: 'image-1',
        toolCallId: 'tool-1',
        status: 'error',
        prompt: 'cat portrait',
        error: 'The turn was interrupted before this image was generated.',
        errorCode: 'image_generation_interrupted',
      },
    ]);
  });

  it('merges subagent system and lifecycle events into the trace part', () => {
    const state = reduceChunks([
      {
        type: 'system_event',
        event: 'subagent_delegation_started',
        detail: 'call=delegate-1 target=explore',
        done: false,
      },
      {
        // The same event twice, as a replayed stream sends it, is one row.
        type: 'system_event',
        event: 'subagent_delegation_started',
        detail: 'call=delegate-1 target=explore',
        done: false,
      },
      {
        type: 'subagent_started',
        callId: 'delegate-1',
        agentId: 'explore',
        agentName: 'Explore',
        task: 'Inspect reducers.',
        done: false,
      },
      {
        type: 'subagent_text',
        callId: 'delegate-1',
        agentId: 'explore',
        text: 'Found ',
        done: false,
      },
      { type: 'subagent_text', callId: 'delegate-1', agentId: 'explore', text: 'it.', done: false },
      {
        type: 'subagent_tool_call_started',
        callId: 'delegate-1',
        agentId: 'explore',
        toolCallId: 'tool-9',
        name: 'grep',
        done: false,
      },
      {
        type: 'subagent_completed',
        callId: 'delegate-1',
        agentId: 'explore',
        agentName: 'Explore',
        summary: 'Reducer isolated.',
        toolCallCount: 1,
        done: false,
      },
    ]);

    expect(getPartsByType(state.parts, 'subagent_trace')).toEqual([
      expect.objectContaining({
        toolCallId: 'delegate-1',
        agentId: 'explore',
        agentName: 'Explore',
        status: 'completed',
        summary: 'Reducer isolated.',
        toolCallCount: 1,
        lastMessage: 'Reducer isolated.',
        messages: [{ role: 'assistant', text: 'Found it.' }],
        tools: [{ callId: 'tool-9', name: 'grep' }],
        events: [{ event: 'delegation_started', detail: 'call=delegate-1 target=explore' }],
      }),
    ]);
  });

  it('reconciles server message ids and terminal done updates', () => {
    const state = reduceChunks([
      { type: 'user_message_id', messageId: 'server-user-1', done: false },
      { type: 'text', text: 'hello', done: false },
      { type: 'done', done: true, messageId: 'server-ai-1', generationTime: '0.8s' },
    ]);

    expect(state.currentUserMessageId).toBe('server-user-1');
    expect(state.currentAiMessageId).toBe('server-ai-1');
    expect(state.receivedServerUserMessageId).toBe(true);
    expect(state.receivedServerAiMessageId).toBe(true);
    expect(state.aiMessageUpdate).toEqual({
      targetMessageId: 'optimistic-ai-1',
      patch: {
        id: 'server-ai-1',
        isGenerating: false,
        text: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        generationTime: '0.8s',
      },
    });
  });

  it('adopts the durable assistant id before content arrives', () => {
    const state = reduceChunks([
      { type: 'assistant_message_id', messageId: 'server-ai-early', done: false },
    ]);

    expect(state.currentAiMessageId).toBe('server-ai-early');
    expect(state.receivedServerAiMessageId).toBe(true);
    expect(state.aiMessageUpdate).toEqual({
      targetMessageId: 'optimistic-ai-1',
      patch: { id: 'server-ai-early' },
    });
  });

  it('appends MCP media parts once, deduplicated by tool call and url', () => {
    const mediaChunk = {
      type: 'mcp_media',
      toolCallId: 'tool-1',
      serverSlug: 'charts',
      toolName: 'render',
      kind: 'image',
      mimeType: 'image/png',
      url: '/images/mcp-1.png',
      done: false,
    } as const;

    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-1', name: 'mcp__charts__render', done: false },
      mediaChunk,
      mediaChunk,
      {
        ...mediaChunk,
        kind: 'resource',
        mimeType: 'application/pdf',
        url: '/uploads/r.pdf',
        uri: 'file:///r.pdf',
      },
    ]);

    expect(getPartsByType(state.parts, 'mcp_media')).toEqual([
      {
        type: 'mcp_media',
        toolCallId: 'tool-1',
        serverSlug: 'charts',
        toolName: 'render',
        kind: 'image',
        mimeType: 'image/png',
        url: '/images/mcp-1.png',
      },
      {
        type: 'mcp_media',
        toolCallId: 'tool-1',
        serverSlug: 'charts',
        toolName: 'render',
        kind: 'resource',
        mimeType: 'application/pdf',
        url: '/uploads/r.pdf',
        uri: 'file:///r.pdf',
      },
    ]);
  });

  it('appends question parts once, deduplicated by tool call id', () => {
    const questionChunk: Extract<StreamChunk, { type: 'question' }> = {
      type: 'question',
      toolCallId: 'tool-1',
      questions: [
        {
          question: 'Which deploy target?',
          header: 'Deploy target',
          options: [{ label: 'Staging' }, { label: 'Production' }],
        },
      ],
      done: false,
    };

    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-1', name: 'ask_user_question', done: false },
      questionChunk,
      questionChunk,
    ]);

    expect(getPartsByType(state.parts, 'question')).toEqual([
      {
        type: 'question',
        toolCallId: 'tool-1',
        questions: questionChunk.questions,
      },
    ]);
    expect(state.aiMessageUpdate?.patch.parts).toContainEqual({
      type: 'question',
      toolCallId: 'tool-1',
      questions: questionChunk.questions,
    });
  });

  it('appends mcp elicitation parts once, deduplicated by elicitation id', () => {
    const elicitationChunk: Extract<StreamChunk, { type: 'mcp_elicitation_request' }> = {
      type: 'mcp_elicitation_request',
      elicitationId: 'elicit-1',
      toolCallId: 'tool-mcp',
      serverSlug: 'demo',
      message: 'Choose a tier',
      fields: [
        {
          name: 'tier',
          required: true,
          kind: 'enum',
          options: [
            { value: 'free', label: 'Free' },
            { value: 'pro', label: 'Pro' },
          ],
        },
      ],
      status: 'pending',
      done: false,
    };

    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-mcp', name: 'mcp__demo__ask', done: false },
      elicitationChunk,
      elicitationChunk,
    ]);

    expect(getPartsByType(state.parts, 'mcp_elicitation')).toEqual([
      {
        type: 'mcp_elicitation',
        elicitationId: 'elicit-1',
        toolCallId: 'tool-mcp',
        serverSlug: 'demo',
        message: 'Choose a tier',
        fields: elicitationChunk.fields,
        status: 'pending',
      },
    ]);
  });

  it('moves an existing elicitation part to its first terminal status in place', () => {
    const requestChunk: Extract<StreamChunk, { type: 'mcp_elicitation_request' }> = {
      type: 'mcp_elicitation_request',
      elicitationId: 'elicit-1',
      toolCallId: 'tool-mcp',
      serverSlug: 'demo',
      message: 'Choose a tier',
      fields: [],
      status: 'pending',
      done: false,
    };
    const statusChunk: Extract<StreamChunk, { type: 'mcp_elicitation_status' }> = {
      type: 'mcp_elicitation_status',
      elicitationId: 'elicit-1',
      toolCallId: 'tool-mcp',
      status: 'cancelled',
      reason: 'tool_failed',
      done: false,
    };

    const state = reduceChunks([
      requestChunk,
      statusChunk,
      // Neither a late status nor a replayed pending request moves it back.
      { ...statusChunk, status: 'cancelled', reason: 'tool_finished' },
      requestChunk,
    ]);

    expect(getPartsByType(state.parts, 'mcp_elicitation')).toEqual([
      {
        type: 'mcp_elicitation',
        elicitationId: 'elicit-1',
        toolCallId: 'tool-mcp',
        serverSlug: 'demo',
        message: 'Choose a tier',
        fields: [],
        status: 'cancelled',
        reason: 'tool_failed',
      },
    ]);
    expect(state.aiMessageUpdate?.patch.parts).toContainEqual(
      expect.objectContaining({
        type: 'mcp_elicitation',
        status: 'cancelled',
        reason: 'tool_failed',
      })
    );
  });

  it('ignores a status event for an unknown elicitation id', () => {
    const state = reduceChunks([
      {
        type: 'mcp_elicitation_status',
        elicitationId: 'unknown',
        toolCallId: 'tool-mcp',
        status: 'cancelled',
        reason: 'turn_aborted',
        done: false,
      },
    ]);
    expect(getPartsByType(state.parts, 'mcp_elicitation')).toEqual([]);
  });

  it('appends todo parts once, deduplicated by tool call id', () => {
    const todoChunk: Extract<StreamChunk, { type: 'todo_update' }> = {
      type: 'todo_update',
      toolCallId: 'tool-1',
      todos: [
        { content: 'plan the work', status: 'completed' },
        { content: 'do the work', status: 'in_progress' },
      ],
      done: false,
    };

    const state = reduceChunks([
      { type: 'tool_call_started', callId: 'tool-1', name: 'todo_write', done: false },
      todoChunk,
      todoChunk,
    ]);

    expect(getPartsByType(state.parts, 'todo')).toEqual([
      {
        type: 'todo',
        toolCallId: 'tool-1',
        todos: todoChunk.todos,
      },
    ]);
    expect(state.aiMessageUpdate?.patch.parts).toContainEqual({
      type: 'todo',
      toolCallId: 'tool-1',
      todos: todoChunk.todos,
    });
  });

  it('appends a terminal error part without losing accumulated text', () => {
    const state = reduceChunks([
      { type: 'text', text: 'partial answer', done: false },
      { type: 'error', error: 'provider exploded', done: true },
    ]);

    expect(state.aiMessageUpdate).toEqual({
      targetMessageId: 'optimistic-ai-1',
      patch: {
        isGenerating: false,
        text: 'partial answer',
        parts: [
          { type: 'text', text: 'partial answer' },
          { type: 'error', text: 'provider exploded' },
        ],
      },
    });
  });
});

describe('an error chunk that says why an external agent could not start', () => {
  it('keeps the reason and the remedy on the error part, with the English text as fallback', () => {
    const state = reduceChunks([
      {
        type: 'error',
        error: 'The external agent turn could not be started.',
        unavailableReason: 'signed-out',
        remedy: { kind: 'sign-in', command: 'cursor-agent login' },
        done: true,
      },
    ]);

    expect(state.aiMessageUpdate?.patch.parts).toEqual([
      {
        type: 'error',
        text: 'The external agent turn could not be started.',
        unavailableReason: 'signed-out',
        remedy: { kind: 'sign-in', command: 'cursor-agent login' },
      },
    ]);
  });
});

describe('an error chunk that names the build an outdated agent needs', () => {
  it('keeps the required version on the error part beside the reason and remedy', () => {
    const state = reduceChunks([
      {
        type: 'error',
        error: 'The external agent turn could not be started.',
        unavailableReason: 'version-unsupported',
        remedy: { kind: 'update' },
        requiredVersion: '0.153.4',
        done: true,
      },
    ]);

    expect(state.aiMessageUpdate?.patch.parts).toEqual([
      {
        type: 'error',
        text: 'The external agent turn could not be started.',
        unavailableReason: 'version-unsupported',
        remedy: { kind: 'update' },
        requiredVersion: '0.153.4',
      },
    ]);
  });
});

describe('an error chunk that names a runtime at its session cap', () => {
  it('keeps the code on the error part, with the English text as fallback', () => {
    const state = reduceChunks([
      {
        type: 'error',
        error: 'The external agent turn could not be started.',
        code: 'external_agent_capacity',
        done: true,
      },
    ]);

    expect(state.aiMessageUpdate?.patch.parts).toEqual([
      {
        type: 'error',
        text: 'The external agent turn could not be started.',
        code: 'external_agent_capacity',
      },
    ]);
  });
});

describe('settleUnfinishedImageParts', () => {
  const pendingImage: MessagePart = {
    type: 'generated_image',
    imageId: 'img-1',
    toolCallId: 'image-call-1',
    status: 'generating',
    prompt: 'Paint mangoes',
  };

  it('moves every pending card onto error and leaves settled ones alone', () => {
    const settledImage: MessagePart = {
      type: 'generated_image',
      imageId: 'img-0',
      toolCallId: 'image-call-1',
      status: 'completed',
      prompt: 'Paint mangoes',
      imageUrl: '/images/generated-1.png',
    };
    const parts: MessagePart[] = [settledImage, pendingImage, { type: 'text', text: 'here goes' }];

    expect(settleUnfinishedImageParts(parts, 'stopped')).toEqual([
      settledImage,
      { ...pendingImage, status: 'error', error: 'stopped' },
      { type: 'text', text: 'here goes' },
    ]);
  });

  // Identity, not equality: the caller reads it to decide whether the update it
  // is about to send needs a `parts` key at all.
  it('hands back the same array when nothing is pending', () => {
    const parts: MessagePart[] = [{ type: 'text', text: 'no pictures here' }];

    expect(settleUnfinishedImageParts(parts, 'stopped')).toBe(parts);
  });
});

describe('stream state sealing', () => {
  it('is unsealed while the turn is still producing', () => {
    const state = reduceChunks([
      { type: 'assistant_message_id', messageId: 'server-ai', done: false },
      { type: 'text', text: 'partial answer', done: false },
    ]);

    expect(state.sealed).toBe(false);
  });

  it('seals on done', () => {
    const state = reduceChunks([
      { type: 'text', text: 'answer', done: false },
      { type: 'done', done: true, generationTime: '0.5s' },
    ]);

    expect(state.sealed).toBe(true);
  });

  // Read off the patch, so a terminal chunk that is not `done` seals too.
  it('seals on a terminal error chunk', () => {
    const state = reduceChunks([{ type: 'error', error: 'provider exploded', done: true }]);

    expect(state.sealed).toBe(true);
  });

  // The Stop path: every one of these leaves the row generating, which is why
  // the caller has to seal it once the stream returns.
  it('stays unsealed through a cancelled image turn', () => {
    const state = reduceChunks([
      { type: 'assistant_message_id', messageId: 'server-ai', done: false },
      {
        type: 'image_generation_started',
        imageId: 'img-1',
        toolCallId: 'image-call-1',
        prompt: 'Paint mangoes',
        done: false,
      },
      {
        type: 'image_generation_failed',
        imageId: 'img-1',
        toolCallId: 'image-call-1',
        prompt: 'Paint mangoes',
        error: 'interrupted',
        done: false,
      },
    ]);

    expect(state.sealed).toBe(false);
  });

  /**
   * The turn header names the model the hub actually resolved (#816).
   *
   * Without this the client can only guess from what it *requested*, which is
   * nothing when the user never opened the picker — so the live view said
   * "Claude Code" and the same turn said a model id after a reload.
   */
  it('names the model the hub announced for an external turn', () => {
    const state = reduceChunks([
      {
        type: 'external_session_started',
        sessionId: 'hub-session-1',
        targetId: 'claude',
        resumed: false,
        model: 'opus',
        done: false,
      },
    ]);

    // Asserted on the chunk that carries it: `aiMessageUpdate` is the patch for
    // one chunk, not an accumulation, and the consumer applies each in turn.
    expect(state.aiMessageUpdate?.patch.modelName).toBe('opus');
  });

  it('leaves the header alone when the hub announced no model', () => {
    // The vendor's own default, which the hub does not name either. The header
    // renders the bare target id as the vendor's localized name, so inventing
    // one here would be worse than saying nothing.
    const state = reduceChunks([
      {
        type: 'external_session_started',
        sessionId: 'hub-session-1',
        targetId: 'claude',
        resumed: false,
        done: false,
      },
    ]);

    expect(state.aiMessageUpdate?.patch.modelName).toBeUndefined();
  });
});

describe('an external session announced again after a reopen', () => {
  const FIRST: StreamChunk = {
    type: 'external_session_started',
    sessionId: 'hub-session-1',
    targetId: 'claude',
    resumed: false,
    done: false,
  };
  const turnOf = (state: ReturnType<typeof reduceChunks>) =>
    state.parts.find((part) => part.type === 'external_turn');

  it('names the session that ran the turn and keeps what the turn already holds', () => {
    const state = reduceChunks([
      FIRST,
      { type: 'external_text', text: 'partial', done: false },
      { ...FIRST, sessionId: 'hub-session-2' } as StreamChunk,
    ]);

    expect(
      {
        sessionId: turnOf(state)?.sessionId,
        text: state.text,
        turns: state.parts.filter((p) => p.type === 'external_turn').length,
      },
      'expected one external_turn part naming hub-session-2 with the streamed text kept'
    ).toEqual({ sessionId: 'hub-session-2', text: 'partial', turns: 1 });
  });

  it('shows the reset the second announcement carries, and drops one that no longer applies', () => {
    const reset = reduceChunks([
      FIRST,
      { ...FIRST, sessionId: 'hub-session-2', conversationReset: 'nonresumable' } as StreamChunk,
    ]);
    const cleared = reduceChunks([
      { ...FIRST, conversationReset: 'unavailable' } as StreamChunk,
      { ...FIRST, sessionId: 'hub-session-2' } as StreamChunk,
    ]);

    expect({
      reset: turnOf(reset)?.conversationReset,
      cleared: turnOf(cleared)?.conversationReset,
    }).toEqual({ reset: 'nonresumable', cleared: undefined });
  });
});
