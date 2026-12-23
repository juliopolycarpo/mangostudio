/**
 * Agent turns for OpenAI-compatible Chat Completions endpoints.
 */

import type OpenAI from 'openai';

import { streamStatelessChatTurn } from '../openai/stateless-chat-turn';
import type { AgentEvent, AgentTurnRequest } from '../types';

/**
 * Streams a single agentic turn for OpenAI-compatible endpoints.
 */
export function streamOAICompatAgentTurn(
  client: OpenAI,
  req: AgentTurnRequest
): AsyncIterable<AgentEvent> {
  return streamStatelessChatTurn({
    provider: 'openai-compatible',
    client,
    req,
    fallbackErrorMessage: 'OpenAI-compatible request failed',
  });
}
