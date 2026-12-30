/**
 * Fake DeepSeek SSE chunk generators for agent-stream tests.
 *
 * Builds on top of the shared Chat Completions fake helpers in
 * `fake-chat-completions.ts` and adds the DeepSeek-specific
 * `reasoning_content` delta field.
 *
 * Each factory returns a sync `Generator` so callers can compose
 * scenarios with `chainChunks` from `fake-chat-completions`.
 */

import type OpenAI from 'openai';

type Chunk = Record<string, unknown>;

/** Delta with both `content` and `reasoning_content`. */
export function* reasoningDeltaChunk(reasoning: string, content?: string): Generator<Chunk> {
  const delta: Record<string, unknown> = { content: content ?? null, reasoning_content: reasoning };
  yield { choices: [{ delta, finish_reason: null }] };
}

/** Delta with only `reasoning_content` (thinking before text). */
function* reasoningOnlyChunk(text: string): Generator<Chunk> {
  yield {
    choices: [{ delta: { content: null, reasoning_content: text }, finish_reason: null }],
  };
}

/** Final chunk with the token usage. */
export function* deepSeekUsageChunk(
  promptTokens: number,
  completionTokens: number
): Generator<Chunk> {
  yield {
    choices: [],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  };
}

/**
 * Full tool-call sequence: reasoning → tool start → args → stop.
 *
 * Yields the chunks that DeepSeek emits during a single tool-call
 * assistant turn with thinking mode enabled.
 */
export function* toolCallSequence(
  reasoning: string,
  toolId: string,
  toolName: string,
  argsJson: string
): Generator<Chunk> {
  yield* reasoningOnlyChunk(reasoning);
  yield* exactToolCallStartChunk(toolId, toolName);
  yield* exactToolCallArgsChunk(argsJson);
  yield* exactToolCallStopChunk();
}

function* exactToolCallStartChunk(id: string, name: string): Generator<Chunk> {
  yield {
    choices: [
      {
        delta: {
          content: null,
          tool_calls: [{ index: 0, id, function: { name, arguments: '' } }],
        },
        finish_reason: null,
      },
    ],
  };
}

function* exactToolCallArgsChunk(args: string): Generator<Chunk> {
  yield {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, function: { arguments: args } }],
        },
        finish_reason: null,
      },
    ],
  };
}

function* exactToolCallStopChunk(): Generator<Chunk> {
  yield {
    choices: [{ delta: {}, finish_reason: 'stop' }],
  };
}

/** Helper: creates an OpenAI-shaped client that returns the given stream. */
export function createFakeDeepSeekClient(stream: AsyncIterable<Chunk>): Pick<OpenAI, 'chat'> {
  return {
    chat: {
      completions: {
        create: () => Promise.resolve(stream),
      } as unknown as OpenAI.ChatCompletion,
    },
  } as unknown as Pick<OpenAI, 'chat'>;
}
