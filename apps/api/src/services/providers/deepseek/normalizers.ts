import type { ReasoningEffort } from '@mangostudio/shared/types';
import type OpenAI from 'openai';

import { buildChatUserMessage } from '../openai/message-mapper';
import type { GenerationConfig, TextGenerationRequest } from '../types';
import { DEEPSEEK_ATTACHMENTS } from './attachments';

/**
 * Maps Mango's `ReasoningEffort` to the three levels of the DeepSeek API, as
 * DeepSeek maps the others itself:
 * https://api-docs.deepseek.com/guides/thinking_mode
 */
export function normalizeDeepSeekReasoningEffort(effort: ReasoningEffort): 'low' | 'high' | 'max' {
  switch (effort) {
    case 'low':
    case 'max':
      return effort;
    case 'medium':
    case 'high':
    case 'xhigh':
      return 'high';
  }
}

const DEEPSEEK_REASONING_LANGUAGE_INSTRUCTION =
  'When emitting reasoning or thinking content, write it in the same natural language as the current user message unless the user explicitly asks for another language.';

export function buildDeepSeekSystemPrompt(req: TextGenerationRequest): string | undefined {
  const systemPrompt = req.systemPrompt?.trim();
  if (!req.generationConfig?.thinkingEnabled) return systemPrompt || undefined;

  return systemPrompt
    ? `${systemPrompt}\n\n${DEEPSEEK_REASONING_LANGUAGE_INSTRUCTION}`
    : DEEPSEEK_REASONING_LANGUAGE_INSTRUCTION;
}

export function buildDeepSeekChatMessages(
  req: TextGenerationRequest
): OpenAI.ChatCompletionMessageParam[] {
  const systemPrompt = buildDeepSeekSystemPrompt(req);

  return [
    ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
    ...req.history.map((message): OpenAI.ChatCompletionMessageParam => {
      if (message.role === 'ai') {
        return { role: 'assistant', content: message.text };
      }
      return { role: 'user', content: message.text };
    }),
    buildChatUserMessage(req, DEEPSEEK_ATTACHMENTS),
  ];
}

export function toErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Models that take the thinking switch. The older names each have one fixed mode. */
const SWITCHABLE_THINKING_MODELS = /^deepseek-(?:flash|v4)/;

/**
 * Thinking fields of a DeepSeek request. These models think unless a request
 * says not to, so they are told when thinking is off:
 * https://api-docs.deepseek.com/guides/thinking_mode
 *
 * // Usage: buildDeepSeekThinkingParams('deepseek-v4-pro', req.generationConfig)
 */
export function buildDeepSeekThinkingParams(
  modelId: string,
  config: GenerationConfig | undefined
): Record<string, unknown> {
  if (!config) return {};
  if (!config.thinkingEnabled) {
    return SWITCHABLE_THINKING_MODELS.test(modelId) ? { thinking: { type: 'disabled' } } : {};
  }
  return {
    thinking: { type: 'enabled' },
    ...(config.reasoningEffort
      ? { reasoning_effort: normalizeDeepSeekReasoningEffort(config.reasoningEffort) }
      : {}),
  };
}
