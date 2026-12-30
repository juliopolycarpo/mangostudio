/**
 * The provider cursor (`chats.lastProviderState`) names a conversation the
 * provider holds. It may continue the chat only while that conversation says
 * the same as the transcript, so each case asserts what the NEXT turn sends:
 * the cursor, or none and the full history.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import { getDb } from '../../../../src/db/database';
import { streamTextTurn } from '../../../../src/modules/generation/application/stream-text-turn';
import {
  reserveToolCallRetry,
  runToolCallRetry,
} from '../../../../src/modules/generation/application/tool-call-retry';
import { updateMessage } from '../../../../src/modules/messages/infrastructure/message-repository';
import { createContinuationEnvelope } from '../../../../src/services/providers/core/continuation-envelope';
import type { AgentEvent, AgentTurnRequest } from '../../../../src/services/providers/types';
import { makeAgentProfile } from '../../../integration/routes/_respond-stream-helpers';
import {
  insertTestChat,
  insertTestMessage,
  insertTestUser,
  type UserFixture,
} from '../../../support/factories';
import {
  FakeAgentProvider,
  toolCall,
  useProviderOverride,
} from '../../../support/providers/fake-agent-provider';

const RESOLVED_MODEL = {
  modelId: 'provider-cursor-model',
  providerType: 'openai' as const,
  capabilities: { text: true, image: false, streaming: true, tools: true },
};
const AGENT_PROFILE = makeAgentProfile({ toolNames: ['*'], toolsEnabled: true, role: 'both' });

const installProvider = useProviderOverride();

let user: UserFixture;
let chatId: string;

type Script = (request: AgentTurnRequest, round: number) => Iterable<AgentEvent>;

/** Ends a response the way OpenAI does: with a cursor naming it. */
function completed(request: AgentTurnRequest, cursor: string): AgentEvent {
  return {
    type: 'turn_completed',
    providerState: JSON.stringify(
      createContinuationEnvelope(
        'openai',
        'responses',
        {
          modelName: request.modelName,
          agentId: request.agentId,
          agentRuntimeHash: request.agentRuntimeHash,
          continuationSystemPrompt: request.continuationSystemPrompt,
          toolDefinitions: request.toolDefinitions,
        },
        cursor
      )
    ),
  };
}

function* answer(request: AgentTurnRequest, cursor: string): Iterable<AgentEvent> {
  yield { type: 'assistant_text_delta', text: `answer ${cursor}` };
  yield completed(request, cursor);
}

function* unknownToolCall(request: AgentTurnRequest, cursor: string): Iterable<AgentEvent> {
  yield* toolCall(`call-${cursor}`, 'no_such_tool', {});
  yield completed(request, cursor);
}

async function runTurn(
  prompt: string,
  script: Script,
  options: { signal?: AbortSignal; maxToolIterations?: number } = {}
): Promise<AgentTurnRequest[]> {
  const provider = new FakeAgentProvider(script, 'openai');
  installProvider(provider);
  for await (const _event of streamTextTurn(
    {
      chatId,
      userId: user.id,
      prompt,
      resolvedModel: RESOLVED_MODEL,
      resolvedAgentProfile: AGENT_PROFILE,
      ...options,
    },
    getDb()
  )) {
    // Drained for its side effects: the provider records the requests.
  }
  return provider.requests;
}

function cursorOf(request: AgentTurnRequest | undefined): string | null {
  if (!request?.providerState) return null;
  return (JSON.parse(request.providerState) as { cursor: string }).cursor;
}

/** Sends one more message and asserts the cursor it continues from. */
async function expectNextTurnCursor(
  expected: string | null,
  after: string,
  options: { maxToolIterations?: number } = {}
): Promise<void> {
  const [request] = await runTurn('next', (req) => answer(req, 'resp_next'), options);
  const received = cursorOf(request);
  expect(
    received,
    `(turn after ${after}): expected provider cursor: ${expected} | received: ${received}`
  ).toBe(expected);
}

beforeEach(async () => {
  user = await insertTestUser();
  chatId = (await insertTestChat(user.id)).id;
});

describe('provider cursor', () => {
  it('continues from the last response of a finished turn, tool rounds included', async () => {
    await runTurn('first', (req, round) =>
      round === 1 ? unknownToolCall(req, 'resp_call') : answer(req, 'resp_done')
    );

    await expectNextTurnCursor('resp_done', 'a finished tool turn');
  });

  it('is dropped when Stop lands after a tool round saved a cursor', async () => {
    const stop = new AbortController();
    await runTurn(
      'first',
      function* (req, round) {
        if (round === 1) return yield* unknownToolCall(req, 'resp_unanswered');
        stop.abort('user_cancelled');
      },
      { signal: stop.signal }
    );

    await expectNextTurnCursor(null, 'a stopped tool turn');
  });

  it('is dropped when the provider fails after a tool round', async () => {
    await runTurn('first', function* (req, round) {
      if (round === 1) return yield* unknownToolCall(req, 'resp_unanswered');
      yield { type: 'turn_error', error: 'provider exploded' };
    });

    await expectNextTurnCursor(null, 'a failed tool turn');
  });

  it('is dropped when the turn runs out of tool iterations', async () => {
    // Part of the runtime hash, so both turns use it: a changed value drops the cursor by itself.
    const options = { maxToolIterations: 2 };
    await runTurn('first', (req, round) => unknownToolCall(req, `resp_round_${round}`), options);

    await expectNextTurnCursor(null, 'an exhausted tool loop', options);
  });

  it('is dropped when the provider stream ends without completing the last round', async () => {
    await runTurn('first', function* (req, round) {
      if (round === 1) yield* unknownToolCall(req, 'resp_unanswered');
    });

    await expectNextTurnCursor(null, 'a stream that ended early');
  });

  it('is dropped when Stop lands mid-text, so the next turn replays the stopped one', async () => {
    await runTurn('first', (req) => answer(req, 'resp_first'));
    const stop = new AbortController();
    await runTurn(
      'stopped prompt',
      function* () {
        yield { type: 'assistant_text_delta', text: 'partial answer' };
        stop.abort('user_cancelled');
        yield { type: 'assistant_text_delta', text: ' never read' };
      },
      { signal: stop.signal }
    );

    const [request] = await runTurn('next', (req) => answer(req, 'resp_next'));
    const received = cursorOf(request);
    expect(
      received,
      `(turn after a stopped answer): expected provider cursor: null | received: ${received}`
    ).toBeNull();
    expect(request?.history.map((turn) => turn.text)).toEqual([
      'first',
      'answer resp_first',
      'stopped prompt',
      'partial answer',
    ]);
  });

  it('is dropped before the provider is called, so a crash mid-turn cannot leave it', async () => {
    await runTurn('first', (req) => answer(req, 'resp_first'));

    let storedDuringTurn: string | null | undefined;
    const provider = new FakeAgentProvider(async function* (req) {
      const chat = await getDb()
        .selectFrom('chats')
        .select('lastProviderState')
        .where('id', '=', chatId)
        .executeTakeFirstOrThrow();
      storedDuringTurn = chat.lastProviderState;
      yield* answer(req, 'resp_second');
    }, 'openai');
    installProvider(provider);
    for await (const _event of streamTextTurn(
      {
        chatId,
        userId: user.id,
        prompt: 'second',
        resolvedModel: RESOLVED_MODEL,
        resolvedAgentProfile: AGENT_PROFILE,
      },
      getDb()
    )) {
      // Drained for its side effects.
    }

    expect(cursorOf(provider.requests[0])).toBe('resp_first');
    expect(
      storedDuringTurn,
      `(chat row mid-turn): expected lastProviderState: null | received: ${storedDuringTurn}`
    ).toBeNull();
  });

  it('is dropped by a message stored outside the turn, but not by an image request', async () => {
    await runTurn('first', (req) => answer(req, 'resp_first'));
    await insertTestMessage(chatId, { text: 'a picture', interactionMode: 'image' });
    await expectNextTurnCursor('resp_first', 'an image request');

    await insertTestMessage(chatId, { text: 'sent through /respond' });
    await expectNextTurnCursor(null, 'a message stored outside the turn');
  });

  it('is not saved when another message arrived while the turn ran', async () => {
    const provider = new FakeAgentProvider(async function* (req) {
      await insertTestMessage(chatId, { text: 'sent meanwhile' });
      yield* answer(req, 'resp_unaware');
    }, 'openai');
    installProvider(provider);
    for await (const _event of streamTextTurn(
      {
        chatId,
        userId: user.id,
        prompt: 'first',
        resolvedModel: RESOLVED_MODEL,
        resolvedAgentProfile: AGENT_PROFILE,
      },
      getDb()
    )) {
      // Drained for its side effects.
    }

    await expectNextTurnCursor(null, 'a turn that overlapped another message');
  });

  it('is dropped when a stored message text is edited', async () => {
    await runTurn('first', (req) => answer(req, 'resp_first'));
    const prompt = await getDb()
      .selectFrom('messages')
      .select('id')
      .where('chatId', '=', chatId)
      .where('role', '=', 'user')
      .executeTakeFirstOrThrow();
    await updateMessage(prompt.id, { text: 'first, edited' }, getDb());

    await expectNextTurnCursor(null, 'an edited message');
  });

  it('is dropped by a tool call retry, whose result only the transcript has', async () => {
    await runTurn('first', (req, round) =>
      round === 1
        ? toolCallThenComplete(req, 'call-read', 'read_file', { path: 'missing.txt' }, 'resp_call')
        : answer(req, 'resp_done')
    );
    const message = await getDb()
      .selectFrom('messages')
      .select('id')
      .where('chatId', '=', chatId)
      .where('role', '=', 'ai')
      .executeTakeFirstOrThrow();
    const reserved = await reserveToolCallRetry(
      {
        chatId,
        userId: user.id,
        messageId: message.id,
        callId: 'call-read',
        confirmed: true,
        onTurnReserved: () => {},
      },
      getDb()
    );
    for await (const _event of runToolCallRetry(reserved, getDb(), new AbortController().signal)) {
      // Drained for its side effects.
    }

    await expectNextTurnCursor(null, 'a tool call retry');
  });
});

function* toolCallThenComplete(
  request: AgentTurnRequest,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  cursor: string
): Iterable<AgentEvent> {
  yield* toolCall(callId, name, args);
  yield completed(request, cursor);
}
