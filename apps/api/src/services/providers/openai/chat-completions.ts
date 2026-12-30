import type OpenAI from 'openai';

import type { AttachmentRoute } from '../core/attachment-content';
import { throwOnChatCompletionsFailure } from '../core/chat-completions-errors';
import { assertReplyFinished } from '../core/cut-short-reply';
import { TEXT_GENERATION_TIMEOUT_MS, withGenerationDeadline } from '../core/generation-deadline';
import type { StreamingChunk, TextGenerationRequest, TextGenerationResult } from '../types';
import { buildChatMessages } from './message-mapper';
import type { openAIPromptCacheParams } from './prompt-cache';

export async function generateChatCompletionText(
  client: OpenAI,
  req: TextGenerationRequest,
  emptyTextMessage: string,
  options: {
    readonly timeoutMs?: number;
    readonly call?: string;
    /** Files the endpoint takes; OpenAI's own by default. */
    readonly attachments?: AttachmentRoute;
  } = {}
): Promise<TextGenerationResult> {
  const completion = await withGenerationDeadline(
    options.call ?? 'OpenAI generateText',
    req.signal,
    options.timeoutMs ?? req.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS,
    (signal) =>
      client.chat.completions.create(
        {
          model: req.modelName,
          messages: buildChatMessages(req, options.attachments),
          stream: false,
        },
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
 * fields only one vendor knows, and `attachments` the files the endpoint takes,
 * OpenAI's own by default.
 */
export async function* streamChatCompletionText(
  client: OpenAI,
  req: TextGenerationRequest,
  outputLimitField: 'max_tokens' | 'max_completion_tokens',
  vendorParams: ReturnType<typeof openAIPromptCacheParams> = {},
  attachments?: AttachmentRoute
): AsyncIterable<StreamingChunk> {
  const maxOutputTokens = req.generationConfig?.maxOutputTokens;
  const stream = await client.chat.completions.create(
    {
      model: req.modelName,
      messages: buildChatMessages(req, attachments),
      stream: true,
      ...(maxOutputTokens ? { [outputLimitField]: maxOutputTokens } : {}),
      ...vendorParams,
    },
    { signal: req.signal }
  );

  let finished = false;
  for await (const chunk of stream) {
    if (req.signal?.aborted) break;
    const delta = chunk.choices[0]?.delta?.content;
    if (delta) yield { type: 'text', text: delta, done: false };
    throwOnChatCompletionsFailure(chunk.choices[0]?.finish_reason);
    if (chunk.choices[0]?.finish_reason) finished = true;
  }
  if (!req.signal?.aborted) assertReplyFinished(finished);
  yield { type: 'text', text: '', done: true };
}
