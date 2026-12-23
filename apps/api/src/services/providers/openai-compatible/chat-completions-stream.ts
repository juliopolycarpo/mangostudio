/**
 * Agent turns for OpenAI-compatible Chat Completions endpoints.
 */

import type OpenAI from 'openai';

import { streamStatelessChatTurn } from '../openai/stateless-chat-turn';
import type { AgentEvent, AgentTurnRequest, StructuredOutputConfig } from '../types';

/**
 * Maps a StructuredOutputConfig to the Chat Completions response_format shape.
 * Returns undefined when no structured output is requested.
 */
function buildResponseFormat(
  config: StructuredOutputConfig | undefined
): OpenAI.ResponseFormatJSONSchema | undefined {
  if (!config) return undefined;
  return {
    type: 'json_schema',
    json_schema: {
      name: config.name,
      schema: config.schema,
      strict: config.strict ?? true,
    },
  };
}

/**
 * Streams a single agentic turn for OpenAI-compatible endpoints.
 */
export function streamOAICompatAgentTurn(
  client: OpenAI,
  req: AgentTurnRequest
): AsyncIterable<AgentEvent> {
  const responseFormat = buildResponseFormat(req.generationConfig?.structuredOutput);
  return streamStatelessChatTurn({
    provider: 'openai-compatible',
    client,
    req,
    extraBody: responseFormat ? { response_format: responseFormat } : {},
    fallbackErrorMessage: 'OpenAI-compatible request failed',
  });
}
