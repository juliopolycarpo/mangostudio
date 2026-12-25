import type { ReasoningEffort } from '@mangostudio/shared/types';
import type OpenAI from 'openai';

import { buildChatUserMessage } from '../openai/message-mapper';
import type { GenerationConfig, TextGenerationRequest } from '../types';
import { DEEPSEEK_ATTACHMENTS } from './attachments';

/**
 * Maps Mango's `ReasoningEffort` to values accepted by the DeepSeek API.
 *
 * DeepSeek thinking effort accepts: `high`, `xhigh`, `max`.
 * - `low` maps to `high` (minimum viable reasoning)
 * - `medium` maps to `high`
 * - `high` stays `high`
 * - `xhigh` maps to `max`
 * - `max` stays `max`
 */
export function normalizeDeepSeekReasoningEffort(effort: ReasoningEffort): 'high' | 'max' {
  switch (effort) {
    case 'low':
    case 'medium':
    case 'high':
      return 'high';
    case 'xhigh':
      return 'max';
    case 'max':
      return 'max';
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

/** Thinking fields of a DeepSeek request; none when thinking is off. */
export function buildDeepSeekThinkingParams(
  config: GenerationConfig | undefined
): Record<string, unknown> {
  if (!config?.thinkingEnabled) return {};
  return {
    thinking: { type: 'enabled' },
    ...(config.reasoningEffort
      ? { reasoning_effort: normalizeDeepSeekReasoningEffort(config.reasoningEffort) }
      : {}),
  };
}
