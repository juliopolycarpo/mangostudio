/**
 * Shared Responses protocol streaming implementations.
 *
 * Covers both simple text streaming (with reasoning) and the full agentic turn
 * loop (tool calling + continuation policy).
 */

import { isReasoningModel } from '@mangostudio/shared/utils/model-detection';
import type OpenAI from 'openai';
import { APIError as OpenAIAPIError, type APIPromise } from 'openai';
import type { Stream } from 'openai/streaming';

import { parseJsonWith } from '../../../../lib/safe-parse';
import type {
  AgentEvent,
  AgentTurnRequest,
  StreamingChunk,
  TextGenerationRequest,
} from '../../types';
import { type AgentTurnStreamOpenResult, streamAgentTurnLoop } from '../agent-turn-stream-loop';
import {
  createContinuationEnvelope,
  parseContinuationEnvelope,
  serializeContinuationEnvelope,
} from '../continuation-envelope';
import { logProviderDegrade } from '../continuation-logger';
import { assertReplyFinished, describeCutShortReply, ReplyCutOffError } from '../cut-short-reply';
import { toolDefsToResponsesAPI } from '../tool-mapper';
import { createResponsesAgentAccumulator } from './agent-accumulator';
import { parseResponsesLoopState, serializeResponsesTurnState } from './loop-state';
import type { ResponseStreamEvent } from './normalizers';
import { createResponsesReasoningTracker } from './reasoning-tracker';
import {
  buildResponsesAgentTurnInput,
  buildResponsesCreateParams,
  buildResponsesCurrentTurnInput,
  buildResponsesRequestOptions,
  buildResponsesSystemPromptItem,
  buildResponsesTextInput,
  normalizeResponsesReasoningEffort,
  resolveResponsesContextLimit,
  resolveResponsesInstructions,
  type ResponsesRequestPolicy,
} from './request-builder';

class ResponsesStreamFailure extends Error {}

function throwOnResponsesFailure(event: ResponseStreamEvent): void {
  if (event.type === 'response.incomplete') {
    const reason = event.response?.incomplete_details?.reason ?? 'incomplete';
    throw new ResponsesStreamFailure(
      describeCutShortReply(reason) ?? `The reply was cut short: ${reason}`
    );
  }
  if (event.type !== 'response.failed' && event.type !== 'error') return;

  const details = event.type === 'response.failed' ? event.response?.error : event;
  const message = [details?.code, details?.message].filter(Boolean).join(': ');
  throw new ResponsesStreamFailure(message || 'Responses stream failed.');
}

// ---------------------------------------------------------------------------
// Text streaming (reasoning models via Responses protocol)
// ---------------------------------------------------------------------------

/**
 * Streams a reasoning model response using the Responses protocol.
 * Handles all reasoning event families with proper deduplication.
 */
export async function* streamResponses(
  client: OpenAI,
  req: TextGenerationRequest,
  policy: ResponsesRequestPolicy
): AsyncIterable<StreamingChunk> {
  const rawEffort = req.generationConfig?.reasoningEffort ?? 'medium';
  const effort = normalizeResponsesReasoningEffort(rawEffort, policy.reasoningEffortCeiling);
  const params = buildResponsesCreateParams({
    model: req.modelName,
    input: [
      ...buildResponsesSystemPromptItem(req.systemPrompt, policy),
      ...buildResponsesTextInput(req, policy),
    ],
    instructions: resolveResponsesInstructions(req.systemPrompt, policy),
    policy,
    // Honor an explicit thinking toggle (e.g. title/compaction calls pass
    // `thinkingEnabled: false`); default reasoning on when the field is absent.
    useReasoning: req.generationConfig?.thinkingEnabled ?? true,
    reasoningEffort: effort,
    reasoningSummary: 'auto',
    maxOutputTokens: req.generationConfig?.maxOutputTokens,
    promptCachePreference: req.generationConfig?.promptCachePreference,
    contextLimit: resolveResponsesContextLimit(policy, req.modelName),
  }) as unknown as OpenAI.Responses.ResponseCreateParamsStreaming;

  const stream = await client.responses.create(
    params,
    buildResponsesRequestOptions(req.signal, policy, { sessionId: crypto.randomUUID() })
  );
  const reasoning = createResponsesReasoningTracker();
  let finished = false;

  for await (const ev of stream) {
    if (req.signal?.aborted) break;
    throwOnResponsesFailure(ev);

    const reasoningText = reasoning.consumeStreamEvent(ev);
    if (reasoningText !== null) {
      yield { type: 'thinking', text: reasoningText, done: false };
      continue;
    }

    if (ev.type === 'response.output_text.delta') {
      if (ev.delta) yield { type: 'text', text: ev.delta, done: false };
    } else if (ev.type === 'response.completed') {
      finished = true;
      const fallback = reasoning.consumeCompleted(ev.response);
      if (fallback) yield { type: 'thinking', text: fallback, done: false };
    }
  }

  if (!req.signal?.aborted) assertReplyFinished(finished);
  yield { type: 'text', text: '', done: true };
}

// ---------------------------------------------------------------------------
// Agentic turn streaming (tool calling + continuation)
// ---------------------------------------------------------------------------

/** Parses providerState JSON, returning a previous response id or null. */
function parsePreviousResponseId(
  providerState: string | null | undefined,
  policy: ResponsesRequestPolicy
): string | null {
  if (policy.continuation !== 'previous-response-id') return null;

  const envelope = parseContinuationEnvelope(providerState);
  if (envelope?.provider === policy.provider && envelope.mode === 'responses' && envelope.cursor) {
    return envelope.cursor;
  }

  // Legacy OpenAI fallback: old providerState format before continuation envelopes.
  if (policy.provider !== 'openai') return null;
  return parseJsonWith(providerState, (parsed) => {
    if (parsed.provider === 'openai' && typeof parsed.responseId === 'string') {
      return parsed.responseId;
    }
    return null;
  });
}

/**
 * Streams a single agentic turn using the Responses protocol.
 *
 * The `previous-response-id` policy supports server-side continuation and
 * retry-to-replay when the cursor is invalid or expired. The `stateless-replay`
 * policy always assembles full input and never retries as a cursor chain.
 */
export async function* streamAgentTurnWithResponses(
  client: OpenAI,
  req: AgentTurnRequest,
  policy: ResponsesRequestPolicy
): AsyncGenerator<AgentEvent> {
  const tools = toolDefsToResponsesAPI(req.toolDefinitions ?? []);
  const previousResponseId = parsePreviousResponseId(req.providerState, policy);
  const loopState =
    policy.continuation === 'stateless-replay'
      ? parseResponsesLoopState(req.providerState, policy)
      : null;
  const sessionId = loopState?.sessionId ?? crypto.randomUUID();
  const currentTurnInput = buildResponsesCurrentTurnInput(req, policy);
  const rawEffort = req.generationConfig?.reasoningEffort ?? 'medium';
  const effort = normalizeResponsesReasoningEffort(rawEffort, policy.reasoningEffortCeiling);
  const useReasoning = isReasoningModel(req.modelName) && req.generationConfig?.thinkingEnabled;
  const contextLimit = resolveResponsesContextLimit(policy, req.modelName);

  let input = buildResponsesAgentTurnInput({
    req,
    policy,
    previousResponseId,
    loopItems: loopState?.loopItems,
  });

  const makeRequest = (prevId: string | null): APIPromise<Stream<ResponseStreamEvent>> => {
    const params = buildResponsesCreateParams({
      model: req.modelName,
      input,
      instructions: resolveResponsesInstructions(req.systemPrompt, policy),
      policy,
      tools,
      previousResponseId: prevId,
      useReasoning,
      reasoningEffort: effort,
      reasoningSummary: policy.reasoningSummary,
      toolChoice: req.toolChoice,
      parallelToolCalls: req.generationConfig?.parallelToolCallsEnabled,
      maxOutputTokens: req.generationConfig?.maxOutputTokens,
      enableCompaction: req.generationConfig?.enableProviderCompaction ?? true,
      providerCompactionThreshold: req.generationConfig?.providerCompactionThreshold,
      promptCachePreference: req.generationConfig?.promptCachePreference,
      contextLimit,
    }) as unknown as OpenAI.Responses.ResponseCreateParamsStreaming;
    return client.responses.create(
      params,
      buildResponsesRequestOptions(req.signal, policy, { sessionId })
    );
  };

  const openStream = async (): Promise<AgentTurnStreamOpenResult<ResponseStreamEvent>> => {
    try {
      return { stream: await makeRequest(previousResponseId) };
    } catch (err) {
      if (policy.continuation !== 'previous-response-id') throw err;

      const isCursorError =
        err instanceof OpenAIAPIError &&
        (err.status === 404 ||
          err.status === 409 ||
          (err.status === 400 && /previous_response_id/i.test(err.message)));
      const canFallback = isCursorError && previousResponseId;
      if (!canFallback) throw err;

      const status = err instanceof OpenAIAPIError ? (err.status as number) : 'unknown';

      if (req.toolResults) {
        // Tool-result continuation cannot be replayed safely: replaying from history
        // would silently drop the in-flight tool results. Use a distinct 'to' value
        // rather than the generic 'error' so callers can distinguish this case.
        // Stale durable state must be cleared by the orchestrator after this failure.
        logProviderDegrade({
          provider: policy.provider,
          reason: 'cursor_error',
          reasonCode: 'tool_result_cursor_loss',
          status,
          toolResults: true,
        });
        return {
          terminalEvents: [
            {
              type: 'continuation_degraded',
              from: 'responses',
              to: 'tool_loop_aborted',
              reason: `cursor_error during tool-result continuation (status=${status})`,
              reasonCode: 'tool_result_cursor_loss' as const,
            },
            {
              type: 'turn_error',
              error:
                'Server-side continuation cursor expired during tool execution. The response may be incomplete.',
            },
          ],
        };
      }

      // 404 = expired; 400/409 = invalid request shape referencing the prior response.
      const reasonCode: 'cursor_expired' | 'cursor_invalid' =
        err instanceof OpenAIAPIError && err.status === 404 ? 'cursor_expired' : 'cursor_invalid';
      logProviderDegrade({
        provider: policy.provider,
        reason: reasonCode,
        reasonCode,
        status,
      });
      input = buildResponsesAgentTurnInput({ req, policy, previousResponseId: null });
      return {
        preludeEvents: [
          {
            type: 'continuation_degraded',
            from: 'responses',
            to: 'replay',
            reason: `cursor_error (status=${status})`,
            reasonCode,
          },
        ],
        stream: await makeRequest(null),
      };
    }
  };

  yield* streamAgentTurnLoop({
    signal: req.signal,
    completeOnAbort: true,
    openStream,
    createAccumulator: createResponsesAgentAccumulator,
    createContext: () => ({ finished: false }),
    mapChunk: ({ chunk, accumulator, context }) => {
      throwOnResponsesFailure(chunk);
      if (chunk.type === 'response.completed') context.finished = true;
      return accumulator.mapEvent(chunk);
    },
    onError: (error) =>
      error instanceof ResponsesStreamFailure || error instanceof ReplyCutOffError
        ? [{ type: 'turn_error', error: error.message }]
        : undefined,
    complete: ({ accumulator, context }) => {
      // `completeOnAbort` brings a turn the user stopped here without its closing event.
      if (!req.signal?.aborted) assertReplyFinished(context.finished);

      if (policy.continuation !== 'previous-response-id') {
        // Stateless replay: carry this turn's items (current input + model
        // output) to the next tool iteration via turn-local providerState.
        return [
          {
            type: 'turn_completed' as const,
            providerState: serializeResponsesTurnState(
              req,
              policy,
              {
                sessionId,
                loopItems: [
                  ...(loopState?.loopItems ?? []),
                  ...currentTurnInput,
                  ...accumulator.outputItems,
                ],
              },
              accumulator.usageInputTokens
            ),
          },
        ];
      }

      return [
        {
          type: 'turn_completed' as const,
          providerState: serializeContinuationEnvelope(
            createContinuationEnvelope(
              policy.provider,
              'responses',
              req,
              accumulator.responseId ?? undefined,
              {
                providerReportedInputTokens: accumulator.usageInputTokens,
                contextLimit,
              }
            )
          ),
        },
      ];
    },
  });
}
