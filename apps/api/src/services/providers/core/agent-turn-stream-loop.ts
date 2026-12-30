import type { ProviderType } from '@mangostudio/shared/types';

import type { AgentEvent } from '../types';
import {
  type ChatCompletionsAccumulator,
  type ChatCompletionsDelta,
  createChatCompletionsAccumulator,
} from './chat-completions-accumulator';
import { throwOnChatCompletionsFailure } from './chat-completions-errors';
import { assertReplyFinished } from './cut-short-reply';
import { describeProviderFailure } from './model-not-offered';
import { asCredentialRejection } from './provider-credential-rejected';

export interface AgentTurnStreamOpenResult<TChunk> {
  readonly stream?: AsyncIterable<TChunk>;
  readonly preludeEvents?: Iterable<AgentEvent>;
  readonly terminalEvents?: Iterable<AgentEvent>;
}

interface AgentTurnStreamLoopOptions<TChunk, TAccumulator, TContext> {
  readonly signal?: AbortSignal;
  readonly completeOnAbort?: boolean;
  readonly openStream: () => Promise<AgentTurnStreamOpenResult<TChunk>>;
  readonly createAccumulator: () => TAccumulator;
  readonly createContext: () => TContext;
  readonly mapChunk: (params: {
    chunk: TChunk;
    accumulator: TAccumulator;
    context: TContext;
  }) => Iterable<AgentEvent>;
  readonly complete: (params: {
    accumulator: TAccumulator;
    context: TContext;
  }) => Iterable<AgentEvent>;
  readonly onError?: (error: unknown) => Iterable<AgentEvent> | null | undefined;
}

export async function* streamAgentTurnLoop<TChunk, TAccumulator, TContext>(
  options: AgentTurnStreamLoopOptions<TChunk, TAccumulator, TContext>
): AsyncGenerator<AgentEvent> {
  try {
    const source = await options.openStream();

    for (const event of source.preludeEvents ?? []) {
      yield event;
    }

    if (!source.stream) {
      for (const event of source.terminalEvents ?? []) {
        yield event;
      }
      return;
    }

    const accumulator = options.createAccumulator();
    const context = options.createContext();

    for await (const chunk of source.stream) {
      if (options.signal?.aborted) {
        if (options.completeOnAbort) break;
        return;
      }

      for (const event of options.mapChunk({ chunk, accumulator, context })) {
        yield event;
      }
    }

    if (options.signal?.aborted && !options.completeOnAbort) return;

    for (const event of options.complete({ accumulator, context })) {
      yield event;
    }
  } catch (error) {
    const events = options.onError?.(error);
    if (!events) throw error;

    for (const event of events) {
      yield event;
    }
  }
}

interface ChatCompletionsUsage {
  readonly prompt_tokens?: number;
}

interface ChatCompletionsChoice {
  readonly delta?: ChatCompletionsDelta;
  readonly finish_reason?: unknown;
}

interface ChatCompletionsAgentStreamChunk {
  readonly choices?: readonly ChatCompletionsChoice[];
  readonly usage?: ChatCompletionsUsage | null;
}

interface ChatCompletionsAgentStreamContext {
  providerReportedInputTokens?: number;
  /** A choice carried its `finish_reason`, so the reply reached its end. */
  finished?: boolean;
}

interface ChatCompletionsAgentTurnLoopOptions<TChunk> {
  /** The adapter running the loop; names it when the provider rejects the key. */
  readonly provider: ProviderType;
  /** The requested model; named when the provider does not serve it. */
  readonly modelName: string;
  readonly signal?: AbortSignal;
  readonly openStream: () => Promise<AsyncIterable<TChunk>>;
  readonly extractReasoningChunks: (delta: Record<string, unknown>) => string[];
  readonly complete: (params: {
    accumulator: ChatCompletionsAccumulator;
    context: ChatCompletionsAgentStreamContext;
  }) => Iterable<AgentEvent>;
  readonly fallbackErrorMessage: string;
}

export async function* streamChatCompletionsAgentTurnLoop<TChunk>(
  options: ChatCompletionsAgentTurnLoopOptions<TChunk>
): AsyncGenerator<AgentEvent> {
  yield* streamAgentTurnLoop({
    signal: options.signal,
    openStream: async () => ({ stream: await options.openStream() }),
    createAccumulator: () =>
      createChatCompletionsAccumulator({ extractReasoningChunks: options.extractReasoningChunks }),
    createContext: createChatCompletionsAgentStreamContext,
    mapChunk: ({ chunk, accumulator, context }) =>
      mapChatCompletionsAgentStreamChunk(chunk, accumulator, context),
    complete: (params) => {
      // A turn the user stopped never gets here: the loop returns first.
      assertReplyFinished(params.context.finished === true);
      return options.complete(params);
    },
    onError: (err) => {
      const rejection = asCredentialRejection(options.provider, err);
      if (rejection) throw rejection;
      return [
        {
          type: 'turn_error',
          error: describeProviderFailure(options.modelName, err, options.fallbackErrorMessage),
        },
      ];
    },
  });
}

function createChatCompletionsAgentStreamContext(): ChatCompletionsAgentStreamContext {
  return {};
}

function* mapChatCompletionsAgentStreamChunk(
  rawChunk: unknown,
  accumulator: ChatCompletionsAccumulator,
  context: ChatCompletionsAgentStreamContext
): Generator<AgentEvent> {
  const chunk = rawChunk as ChatCompletionsAgentStreamChunk;
  captureUsage(chunk.usage, context);

  const choice = chunk.choices?.[0];
  if (!choice) return;

  yield* accumulator.addDelta(choice.delta as ChatCompletionsDelta);
  // Before the pending calls are finished: a cut-short one must not run.
  throwOnChatCompletionsFailure(choice.finish_reason);
  if (choice.finish_reason) {
    context.finished = true;
    yield* accumulator.finishToolCalls();
  }
}

function captureUsage(
  usage: ChatCompletionsUsage | null | undefined,
  context: ChatCompletionsAgentStreamContext
): void {
  if (!usage) return;

  if (typeof usage.prompt_tokens === 'number') {
    context.providerReportedInputTokens = usage.prompt_tokens;
  }
}
