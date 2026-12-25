/**
 * Agent turns for OpenAI-compatible Chat Completions endpoints.
 */

import type OpenAI from 'openai';

import type { AttachmentRoute } from '../core/attachment-content';
import { streamStatelessChatTurn } from '../openai/stateless-chat-turn';
import type { AgentEvent, AgentTurnRequest } from '../types';
import { COMPATIBLE_ATTACHMENTS } from './attachments';

/**
 * Streams a single agentic turn for OpenAI-compatible endpoints.
 */
export function streamOAICompatAgentTurn(
  client: OpenAI,
  req: AgentTurnRequest,
  attachments: AttachmentRoute = COMPATIBLE_ATTACHMENTS
): AsyncIterable<AgentEvent> {
  return streamStatelessChatTurn({
    provider: 'openai-compatible',
    client,
    req,
    attachments,
    fallbackErrorMessage: 'OpenAI-compatible request failed',
  });
}
