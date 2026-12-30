/**
 * Anthropic stateless agentic tool loop streaming.
 */

import type Anthropic from '@anthropic-ai/sdk';

import { createDiagnosticLogger } from '../../../lib/logger';
import { assertReplyFinished } from '../core/cut-short-reply';
import { describeProviderFailure } from '../core/model-not-offered';
import { asCredentialRejection } from '../core/provider-credential-rejected';
import type { AgentEvent, AgentTurnRequest } from '../types';
import { buildCachedAnthropicRequest } from './cached-request';
import {
  buildAnthropicCurrentInput,
  buildAnthropicLoopMessages,
  buildAnthropicProviderPrompt,
  buildAnthropicRequestMessages,
  parseAnthropicLoopState,
  serializeAnthropicTurnState,
} from './loop-state';
import {
  assertCompleteAnthropicReply,
  extractCacheUsage,
  toMessageCreateParams,
} from './normalizers';
import { createAnthropicStreamAccumulator } from './stream-accumulator';
import { buildAnthropicOutputParams } from './thinking-config';

const anthropicStreamLogger = createDiagnosticLogger('anthropic-stream');

/**
 * Streams a single agentic turn for Anthropic.
 * Stateless — DB history is replayed on each turn; in-loop accumulation via providerState.
 */
export async function* streamAnthropicAgentTurn(
  client: Anthropic,
  req: AgentTurnRequest
): AsyncIterable<AgentEvent> {
  const loopState = parseAnthropicLoopState(req.providerState);

  const providerPrompt = buildAnthropicProviderPrompt(req);
  const currentInput = buildAnthropicCurrentInput(req, providerPrompt);
  const messages = buildAnthropicRequestMessages(req, loopState, currentInput);

  const cachedReq = buildCachedAnthropicRequest({
    systemPrompt: req.systemPrompt ?? '',
    toolDefinitions: req.toolDefinitions ?? [],
    messages,
    cachePreference: req.generationConfig?.promptCachePreference,
    outputParams: buildAnthropicOutputParams({
      model: req.modelName,
      thinkingEnabled: req.generationConfig?.thinkingEnabled ?? false,
      effort: req.generationConfig?.reasoningEffort ?? 'medium',
      maxOutputTokens: req.generationConfig?.maxOutputTokens,
    }),
  });

  const params = {
    model: req.modelName,
    ...cachedReq,
    ...(cachedReq.tools && req.toolChoice === 'none'
      ? { tool_choice: { type: 'none' as const } }
      : {}),
  };

  try {
    const stream = client.messages.stream(toMessageCreateParams(params), {
      signal: req.signal,
    });

    const accumulator = createAnthropicStreamAccumulator();
    const assistantContent: Anthropic.ContentBlock[] = [];

    let finished = false;

    for await (const event of stream) {
      if (req.signal?.aborted) break;

      for (const agentEvent of accumulator.mapEvent(event)) {
        yield agentEvent;
      }

      // Ends the turn before its tool calls run: a cut-short reply can hold half of one.
      if (event.type === 'message_delta') assertCompleteAnthropicReply(event.delta);

      if (event.type === 'message_stop') {
        finished = true;
        const finalMsg = await stream.finalMessage();
        assistantContent.push(...finalMsg.content);
      }
    }

    // Also keeps a half-received tool call from running.
    if (!req.signal?.aborted) assertReplyFinished(finished);

    const providerReportedInputTokens = await reportCacheUsage(stream);
    const newLoopMessages = buildAnthropicLoopMessages(loopState, currentInput, assistantContent);

    yield {
      type: 'turn_completed',
      providerState: serializeAnthropicTurnState(req, newLoopMessages, providerReportedInputTokens),
    };
  } catch (err) {
    // A rejected key is the connector's problem, not a turn failure to narrate:
    // raise the shared error so the caller can name what to fix.
    const rejection = asCredentialRejection('anthropic', err);
    if (rejection) throw rejection;
    yield {
      type: 'turn_error',
      error: describeProviderFailure(req.modelName, err, 'Anthropic request failed'),
    };
  }
}

/**
 * Reads prompt-cache usage from the final message, logging cache hits.
 * Returns the provider-reported input tokens, or undefined when unavailable.
 * Never throws — usage logging must not block the response.
 */
async function reportCacheUsage(
  stream: ReturnType<Anthropic['messages']['stream']>
): Promise<number | undefined> {
  try {
    const finalMsg = await stream.finalMessage();
    const usage = extractCacheUsage(finalMsg.usage);
    if (usage.cachedTokens > 0 || usage.cacheCreationTokens > 0) {
      anthropicStreamLogger.info('prefix_cache_hit', {
        readTokens: usage.cachedTokens,
        creationTokens: usage.cacheCreationTokens,
        totalInputTokens: usage.inputTokens,
        hitPercent:
          usage.inputTokens > 0 ? Math.round((usage.cachedTokens / usage.inputTokens) * 100) : 0,
      });
    }
    return usage.inputTokens > 0 ? usage.inputTokens : undefined;
  } catch {
    return undefined;
  }
}
