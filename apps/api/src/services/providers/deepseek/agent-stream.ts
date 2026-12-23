import type OpenAI from 'openai';

import { streamStatelessChatTurn } from '../openai/stateless-chat-turn';
import type { AgentEvent, AgentTurnRequest } from '../types';
import { buildDeepSeekThinkingParams } from './normalizers';

/** Streams a single agentic turn for DeepSeek. */
export function streamDeepSeekAgentTurn(
  client: OpenAI,
  req: AgentTurnRequest
): AsyncIterable<AgentEvent> {
  return streamStatelessChatTurn({
    provider: 'deepseek',
    client,
    req,
    extraBody: buildDeepSeekThinkingParams(req.generationConfig),
    fallbackErrorMessage: 'DeepSeek request failed',
  });
}
