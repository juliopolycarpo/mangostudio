import { describe, expect, it } from 'bun:test';

import { DEEPSEEK_ATTACHMENTS } from '../../../../src/services/providers/deepseek/attachments';
import { streamStatelessChatTurn } from '../../../../src/services/providers/openai/stateless-chat-turn';
import type { AgentTurnRequest } from '../../../../src/services/providers/types';
import { collectAgentEvents } from '../../../support/providers/agent-event-collector';
import {
  chainChunks,
  createFakeChatCompletionsClient,
  stopChunk,
  textDeltaChunk,
} from '../../../support/providers/fake-chat-completions';

const HISTORY: AgentTurnRequest['history'] = [
  { id: '1', role: 'user', text: 'What is the weather?', parts: [] },
  { id: '2', role: 'ai', text: 'The weather is sunny.', parts: [] },
];

const TOOL_RESULT = { callId: 'call_1', name: 'get_weather', result: '{"temp":22}' };

/** Runs one iteration and returns what was sent and the messages it handed back. */
async function runTurn(req: Partial<AgentTurnRequest>, extraBody: Record<string, unknown> = {}) {
  let sent: Record<string, unknown> | undefined;
  const client = createFakeChatCompletionsClient((args) => {
    sent = args;
    return Promise.resolve(chainChunks(textDeltaChunk('Done.'), stopChunk()));
  });
  const events = await collectAgentEvents(
    streamStatelessChatTurn({
      provider: 'deepseek',
      client: client as never,
      attachments: DEEPSEEK_ATTACHMENTS,
      req: { userId: 'u1', modelName: 'chat-model', history: [], ...req },
      extraBody,
      fallbackErrorMessage: 'request failed',
    })
  );
  const completed = events.find((event) => event.type === 'turn_completed');
  if (!sent || !completed?.providerState) {
    throw new Error(
      `expected a request and turn_completed | received: ${events.map((event) => event.type).join(', ')}`
    );
  }
  const { loopMessages } = JSON.parse(completed.providerState) as { loopMessages: unknown[] };
  return { sent, loopMessages };
}

describe('streamStatelessChatTurn', () => {
  it('sends the system prompt, the history, then the prompt', async () => {
    const { sent, loopMessages } = await runTurn({
      systemPrompt: 'Be brief.',
      history: HISTORY,
      prompt: 'And tomorrow?',
    });

    expect(sent).toEqual({
      model: 'chat-model',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'What is the weather?' },
        { role: 'assistant', content: 'The weather is sunny.' },
        { role: 'user', content: 'And tomorrow?' },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(loopMessages).toEqual([
      { role: 'user', content: 'And tomorrow?' },
      { role: 'assistant', content: 'Done.' },
    ]);
  });

  it('answers a tool call with its result instead of the prompt, after the earlier messages', async () => {
    const earlier = [
      { role: 'user', content: 'What is the weather?' },
      { role: 'assistant', content: null, tool_calls: [] },
    ];
    const { sent, loopMessages } = await runTurn({
      toolResults: [TOOL_RESULT],
      providerState: JSON.stringify({ provider: 'deepseek', loopMessages: earlier }),
    });

    const answered = [...earlier, { role: 'tool', tool_call_id: 'call_1', content: '{"temp":22}' }];
    expect(sent.messages).toEqual(answered);
    expect(loopMessages).toEqual([...answered, { role: 'assistant', content: 'Done.' }]);
  });

  it.each([
    { label: 'absent', providerState: null },
    { label: 'not JSON', providerState: 'not-json' },
    {
      label: "another provider's",
      providerState: JSON.stringify({ provider: 'openai-compatible', loopMessages: [{}] }),
    },
    {
      label: 'without a message list',
      providerState: JSON.stringify({ provider: 'deepseek', loopMessages: 'not-array' }),
    },
  ])('starts the turn afresh when its state is $label', async ({ providerState }) => {
    const { sent } = await runTurn({ prompt: 'Hello', providerState });

    expect(sent.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });

  it('sends tools only when there are any, and the extra fields of the provider', async () => {
    const withTools = await runTurn(
      {
        prompt: 'Hello',
        toolDefinitions: [{ name: 'get_weather', description: 'Get weather', parameters: {} }],
      },
      { thinking: { type: 'enabled' } }
    );
    const withoutTools = await runTurn({ prompt: 'Hello', toolDefinitions: [] });

    expect(withTools.sent).toMatchObject({
      tool_choice: 'auto',
      thinking: { type: 'enabled' },
    });
    expect(withTools.sent.tools).toHaveLength(1);
    expect(withoutTools.sent).not.toHaveProperty('tools');
    expect(withoutTools.sent).not.toHaveProperty('tool_choice');
  });
});
