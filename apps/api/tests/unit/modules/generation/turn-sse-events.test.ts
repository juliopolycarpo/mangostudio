/**
 * The wire payload of every turn event, spelled out: the browser's stream reader
 * parses these exact shapes.
 */
import { describe, expect, it } from 'bun:test';

import { sseEvent } from '../../../../src/lib/sse-stream';
import type { StreamEvent } from '../../../../src/modules/generation/application/stream-text-turn-types';
import { toSsePayload } from '../../../../src/modules/generation/http/turn-sse-events';

type EventOf<Type extends StreamEvent['type']> = Extract<StreamEvent, { type: Type }>;

/** Events whose fields go out as they are; `done: false` is all the wire adds. */
const PASSED_THROUGH = {
  user_message_id: { type: 'user_message_id', messageId: 'm1' },
  assistant_message_id: { type: 'assistant_message_id', messageId: 'm2' },
  thinking_start: { type: 'thinking_start' },
  thinking: { type: 'thinking', text: 'hm' },
  text: { type: 'text', text: 'hi' },
  tool_call_started: { type: 'tool_call_started', callId: 'c1', name: 'read_file' },
  tool_call_completed: {
    type: 'tool_call_completed',
    callId: 'c1',
    name: 'read_file',
    arguments: '{}',
  },
  tool_result: {
    type: 'tool_result',
    callId: 'c1',
    name: 'read_file',
    result: { ok: true },
    isError: false,
  },
  tool_execution: {
    type: 'tool_execution',
    callId: 'c1',
    name: 'read_file',
    execution: { status: 'queued', source: 'builtin', queuedAt: 1 },
  },
  subagent_started: {
    type: 'subagent_started',
    callId: 'c1',
    agentId: 'explore',
    agentName: 'Explore',
    task: 'Look',
  },
  subagent_text: { type: 'subagent_text', callId: 'c1', agentId: 'explore', text: 'found' },
  subagent_tool_call_started: {
    type: 'subagent_tool_call_started',
    callId: 'c1',
    agentId: 'explore',
    toolCallId: 't1',
    name: 'grep',
  },
  subagent_completed: {
    type: 'subagent_completed',
    callId: 'c1',
    agentId: 'explore',
    agentName: 'Explore',
    summary: 'Done',
    toolCallCount: 2,
  },
  subagent_failed: {
    type: 'subagent_failed',
    callId: 'c1',
    agentId: 'explore',
    agentName: 'Explore',
    error: 'boom',
  },
  image_generation_started: {
    type: 'image_generation_started',
    imageId: 'i1',
    toolCallId: 'c1',
    prompt: 'a mango',
  },
  image_generation_completed: {
    type: 'image_generation_completed',
    imageId: 'i1',
    toolCallId: 'c1',
    prompt: 'a mango',
    imageUrl: '/i1.png',
    modelName: 'image-model',
    generationTime: '1.0s',
  },
  image_generation_failed: {
    type: 'image_generation_failed',
    imageId: 'i1',
    toolCallId: 'c1',
    prompt: 'a mango',
    error: 'refused',
    modelName: 'image-model',
    generationTime: '1.0s',
  },
  mcp_elicitation_status: {
    type: 'mcp_elicitation_status',
    elicitationId: 'e1',
    toolCallId: 'c1',
    status: 'cancelled',
    reason: 'tool_timeout',
  },
  fallback_notice: { type: 'fallback_notice', from: 'stateful', to: 'replay', reason: 'expired' },
  continuation_transition: {
    type: 'continuation_transition',
    provider: 'openai',
    modelName: 'm',
    fromProvider: 'anthropic',
    fromMode: 'stateful',
    toMode: 'replay',
    reasonCode: 'provider_changed',
    detail: 'stateful to replay',
  },
  system_event: { type: 'system_event', event: 'tool_loop_exhausted', detail: 'limit' },
  context_info: {
    type: 'context_info',
    estimatedInputTokens: 10,
    contextLimit: 100,
    estimatedUsageRatio: 0.1,
    mode: 'replay',
    severity: 'normal',
  },
} satisfies {
  [Type in Exclude<StreamEvent['type'], keyof typeof RESHAPED>]: EventOf<Type>;
};

const RESHAPED = {
  question: {
    event: { type: 'question', part: { type: 'question', toolCallId: 'c1', questions: [] } },
    payload: { type: 'question', toolCallId: 'c1', questions: [], done: false },
  },
  mcp_elicitation: {
    event: {
      type: 'mcp_elicitation',
      part: {
        type: 'mcp_elicitation',
        elicitationId: 'e1',
        toolCallId: 'c1',
        serverSlug: 'demo',
        message: 'Which one?',
        fields: [],
        status: 'pending',
      },
    },
    payload: {
      type: 'mcp_elicitation_request',
      elicitationId: 'e1',
      toolCallId: 'c1',
      serverSlug: 'demo',
      message: 'Which one?',
      fields: [],
      status: 'pending',
      done: false,
    },
  },
  todo_update: {
    event: { type: 'todo_update', part: { type: 'todo', toolCallId: 'c1', todos: [] } },
    payload: { type: 'todo_update', toolCallId: 'c1', todos: [], done: false },
  },
  mcp_media: {
    event: {
      type: 'mcp_media',
      part: {
        type: 'mcp_media',
        toolCallId: 'c1',
        serverSlug: 'demo',
        toolName: 'shot',
        kind: 'image',
        mimeType: 'image/png',
        url: '/media/1',
      },
    },
    payload: {
      type: 'mcp_media',
      toolCallId: 'c1',
      serverSlug: 'demo',
      toolName: 'shot',
      kind: 'image',
      mimeType: 'image/png',
      url: '/media/1',
      done: false,
    },
  },
  done: {
    event: { type: 'done', messageId: 'm2', generationTime: '1.0s' },
    payload: { type: 'done', messageId: 'm2', generationTime: '1.0s', done: true },
  },
  error: {
    event: { type: 'error', error: 'boom', code: 'INTERNAL' },
    payload: { type: 'error', error: 'boom', code: 'INTERNAL', done: true },
  },
} satisfies { [Type in StreamEvent['type']]?: { event: EventOf<Type>; payload: object } };

/** What the browser parses, so a key set to `undefined` counts as absent. */
function onTheWire(event: StreamEvent): unknown {
  const frame = new TextDecoder().decode(sseEvent(toSsePayload(event)));
  return JSON.parse(frame.replace(/^data: /, ''));
}

describe('toSsePayload', () => {
  it.each(Object.values(PASSED_THROUGH))('sends $type as it is, not done', (event) => {
    expect(onTheWire(event)).toStrictEqual({ ...event, done: false });
  });

  it.each(Object.values(RESHAPED))('reshapes $event.type', ({ event, payload }) => {
    expect(onTheWire(event)).toStrictEqual(payload);
  });

  it('leaves out the code of an error that has none', () => {
    expect(onTheWire({ type: 'error', error: 'boom' })).toStrictEqual({
      type: 'error',
      error: 'boom',
      done: true,
    });
  });
});
