import { describe, expect, it } from 'bun:test';

import {
  type ChatCompletionsDelta,
  createChatCompletionsAccumulator,
} from '../../../../src/services/providers/core/chat-completions-accumulator';

type ToolCallDelta = NonNullable<ChatCompletionsDelta['tool_calls']>[number];

/** Feeds one tool-call delta per chunk and returns the calls the turn would run. */
function completeToolCallChunks(chunks: ToolCallDelta[]) {
  const accumulator = createChatCompletionsAccumulator({ extractReasoningChunks: () => [] });
  const events = [
    ...chunks.flatMap((toolCall) => accumulator.addDelta({ tool_calls: [toolCall] })),
    ...accumulator.finishToolCalls(),
  ];
  return {
    startedCallIds: events.flatMap((e) => (e.type === 'tool_call_started' ? [e.callId] : [])),
    completed: events.flatMap((e) =>
      e.type === 'tool_call_completed' ? [{ id: e.callId, name: e.name, args: e.arguments }] : []
    ),
  };
}

describe('createChatCompletionsAccumulator', () => {
  it('accumulates text, reasoning, and tool call events', () => {
    const accumulator = createChatCompletionsAccumulator({
      extractReasoningChunks: (delta) =>
        typeof delta.reasoning === 'string' && delta.reasoning ? [delta.reasoning] : [],
    });

    const events = [
      ...accumulator.addDelta({ reasoning: 'Think first', content: 'Answer' }),
      ...accumulator.addDelta({
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search', arguments: '{' } }],
      }),
      ...accumulator.addDelta({
        tool_calls: [{ index: 0, function: { arguments: '"query":"cats"}' } }],
      }),
      ...accumulator.finishToolCalls(),
    ];

    expect(events).toEqual([
      { type: 'reasoning_delta', text: 'Think first' },
      { type: 'assistant_text_delta', text: 'Answer' },
      { type: 'tool_call_started', callId: 'call_1', name: 'search' },
      { type: 'tool_call_arguments_delta', callId: 'call_1', delta: '{' },
      { type: 'tool_call_arguments_delta', callId: 'call_1', delta: '"query":"cats"}' },
      {
        type: 'tool_call_completed',
        callId: 'call_1',
        name: 'search',
        arguments: '{"query":"cats"}',
      },
    ]);

    expect(accumulator.buildAssistantMessage()).toEqual({
      role: 'assistant',
      content: 'Answer',
      reasoning_content: 'Think first',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'search', arguments: '{"query":"cats"}' },
        },
      ],
    });
  });

  it('omits reasoning_content when no tool calls were accumulated', () => {
    const accumulator = createChatCompletionsAccumulator({
      extractReasoningChunks: (delta) =>
        typeof delta.reasoning_content === 'string' && delta.reasoning_content
          ? [delta.reasoning_content]
          : [],
    });

    accumulator.addDelta({ reasoning_content: 'Private reasoning', content: 'Final answer' });

    expect(accumulator.buildAssistantMessage()).toEqual({
      role: 'assistant',
      content: 'Final answer',
    });
  });

  const readFileCall = { id: 'call_1', name: 'read_file', args: '{"path":"a.txt"}' };

  it.each<[string, Pick<ToolCallDelta, 'id' | 'index'>]>([
    ['no id', { index: 0 }],
    ['a null id', { index: 0, id: null }],
    ['an empty id', { index: 0, id: '' }],
    ['the same id', { index: 0, id: 'call_1' }],
    ['another generated id and no name', { index: 0, id: 'call_other' }],
    ['the same id and no index', { id: 'call_1' }],
    ['neither id nor index', {}],
  ])('keeps one call when follow-up chunks carry %s', (_shape, followUp) => {
    const { startedCallIds, completed } = completeToolCallChunks([
      { ...followUp, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } },
      { ...followUp, function: { name: '', arguments: '"a.txt"}' } },
    ]);

    expect(completed).toEqual([readFileCall]);
    expect(startedCallIds).toEqual(['call_1']);
  });

  it.each<[string, number | undefined, number | undefined]>([
    ['different indexes', 0, 1],
    ['no index', undefined, undefined],
    ['index 0 for every call', 0, 0],
  ])('keeps parallel calls apart with %s', (_shape, firstIndex, secondIndex) => {
    const { completed } = completeToolCallChunks([
      { index: firstIndex, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } },
      { index: firstIndex, id: '', function: { arguments: '"a.txt"}' } },
      { index: secondIndex, id: 'call_2', function: { name: 'list_dir', arguments: '{"path":' } },
      { index: secondIndex, id: '', function: { arguments: '"src"}' } },
    ]);

    expect(completed).toEqual([
      readFileCall,
      { id: 'call_2', name: 'list_dir', args: '{"path":"src"}' },
    ]);
  });

  it.each<[string, Pick<ToolCallDelta, 'id' | 'index'>]>([
    ['empty ids at index 0', { index: 0, id: '' }],
    ['empty ids and no index', { id: '' }],
    ['neither id nor index', {}],
  ])('keeps parallel calls apart with %s', (_shape, shape) => {
    const { completed } = completeToolCallChunks([
      { ...shape, function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
      { ...shape, function: { name: 'read_file', arguments: '{"path":' } },
      // A name on every chunk, also the last one, does not open a call of its own.
      { ...shape, function: { name: 'read_file', arguments: '"b.txt"}' } },
      { ...shape, function: { name: 'read_file', arguments: '' } },
    ]);

    expect(completed.map(({ name, args }) => [name, args])).toEqual([
      ['read_file', '{"path":"a.txt"}'],
      ['read_file', '{"path":"b.txt"}'],
    ]);
  });

  it('gives a call that never carries an id one stable id', () => {
    const { startedCallIds, completed } = completeToolCallChunks([
      { index: 0, id: '', function: { name: 'read_file', arguments: '{"path":' } },
      { index: 0, id: '', function: { arguments: '"a.txt"}' } },
    ]);

    expect(completed).toEqual([{ ...readFileCall, id: expect.stringMatching(/^call_\w{32}$/) }]);
    expect(startedCallIds).toEqual(completed.map((call) => call.id));
  });
});
