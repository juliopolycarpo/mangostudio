import type OpenAI from 'openai';

import { throwOnChatCompletionsFailure } from '../core/chat-completions-errors';
import { TEXT_GENERATION_TIMEOUT_MS, withGenerationDeadline } from '../core/generation-deadline';
import type { StreamingChunk, TextGenerationRequest, TextGenerationResult } from '../types';
import { buildChatMessages } from './message-mapper';
import type { openAIPromptCacheParams } from './prompt-cache';

export async function generateChatCompletionText(
  client: OpenAI,
  req: TextGenerationRequest,
  emptyTextMessage: string,
  options: { readonly timeoutMs?: number; readonly call?: string } = {}
): Promise<TextGenerationResult> {
  const completion = await withGenerationDeadline(
    options.call ?? 'OpenAI generateText',
    req.signal,
    options.timeoutMs ?? req.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS,
    (signal) =>
      client.chat.completions.create(
        { model: req.modelName, messages: buildChatMessages(req), stream: false },
        { signal }
      )
  );

  const choice = completion.choices[0];
  throwOnChatCompletionsFailure(choice?.finish_reason);
  const text = choice?.message?.content ?? '';
  if (!text) throw new Error(emptyTextMessage);
  return { text };
}

/**
 * Streams one chat reply. OpenAI's own reasoning models reject `max_tokens`, and
 * many compatible servers do not know `max_completion_tokens`, so the caller
 * names the field that carries the user's output limit. `vendorParams` holds
 * fields only one vendor knows.
 */
export async function* streamChatCompletionText(
  client: OpenAI,
  req: TextGenerationRequest,
  outputLimitField: 'max_tokens' | 'max_completion_tokens',
  vendorParams: ReturnType<typeof openAIPromptCacheParams> = {}
): AsyncIterable<StreamingChunk> {
  const maxOutputTokens = req.generationConfig?.maxOutputTokens;
  const stream = await client.chat.completions.create(
    {
      model: req.modelName,
      messages: buildChatMessages(req),
      stream: true,
      ...(maxOutputTokens ? { [outputLimitField]: maxOutputTokens } : {}),
      ...vendorParams,
    },
    { signal: req.signal }
  );

  for await (const chunk of stream) {
    if (req.signal?.aborted) break;
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) yield { type: 'text', text: delta, done: false };
    throwOnChatCompletionsFailure(chunk.choices[0]?.finish_reason);
  }
  yield { type: 'text', text: '', done: true };
}
