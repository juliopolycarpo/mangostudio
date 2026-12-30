import type OpenAI from 'openai';

import { throwOnChatCompletionsFailure } from '../core/chat-completions-errors';
import { assertReplyFinished } from '../core/cut-short-reply';
import { TEXT_GENERATION_TIMEOUT_MS } from '../core/generation-deadline';
import { describeProviderFailure } from '../core/model-not-offered';
import { asCredentialRejection } from '../core/provider-credential-rejected';
import { extractReasoningChunks } from '../openai/normalizers';
import type { StreamingChunk, TextGenerationRequest, TextGenerationResult } from '../types';
import { buildDeepSeekChatMessages, buildDeepSeekThinkingParams } from './normalizers';

type DeepSeekChatClient = Pick<OpenAI, 'chat'>;

interface DeepSeekTextOptions {
  /** Deadline for the whole response, not just its first byte. */
  readonly timeoutMs?: number;
}

/**
 * Streams a plain (tool-less) DeepSeek chat reply as text and thinking chunks.
 *
 * Failures end the stream with one `error` chunk instead of throwing, except a
 * rejected key, which throws its shared error. The caller's abort ends the stream
 * quietly with the usual `done` chunk.
 *
 * // Usage: for await (const chunk of streamDeepSeekText(client, req)) render(chunk);
 */
export async function* streamDeepSeekText(
  client: DeepSeekChatClient,
  req: TextGenerationRequest,
  options: DeepSeekTextOptions = {}
): AsyncIterable<StreamingChunk> {
  const timeoutMs = options.timeoutMs ?? req.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;
  const maxOutputTokens = req.generationConfig?.maxOutputTokens;
  const body = {
    model: req.modelName,
    messages: buildDeepSeekChatMessages(req),
    stream: true,
    stream_options: { include_usage: true },
    ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
    ...buildDeepSeekThinkingParams(req.modelName, req.generationConfig),
  };

  try {
    const stream = await client.chat.completions.create(
      body as unknown as OpenAI.ChatCompletionCreateParamsStreaming,
      { signal }
    );
    let finished = false;
    for await (const chunk of stream) {
      if (req.signal?.aborted) break;
      yield* toStreamingChunks(chunk);
      throwOnChatCompletionsFailure(chunk.choices[0]?.finish_reason);
      if (chunk.choices[0]?.finish_reason) finished = true;
    }
    // The SDK also ends the stream quietly when the deadline aborts it.
    if (!req.signal?.aborted) assertReplyFinished(finished);
  } catch (error) {
    if (!req.signal?.aborted) {
      const rejection = asCredentialRejection('deepseek', error);
      if (rejection) throw rejection;
      const content = deadline.aborted
        ? `DeepSeek response exceeded the ${timeoutMs} ms deadline.`
        : describeProviderFailure(req.modelName, error, 'DeepSeek stream failed');
      yield { type: 'error', content, done: true };
      return;
    }
  }

  yield { type: 'text', text: '', done: true };
}

/**
 * Collects a DeepSeek chat reply into one string, leaving out its reasoning.
 * Throws on failure or abort; an empty reply is returned for the caller to judge.
 *
 * // Usage: const { text } = await generateDeepSeekText(client, req);
 */
export async function generateDeepSeekText(
  client: DeepSeekChatClient,
  req: TextGenerationRequest,
  options: DeepSeekTextOptions = {}
): Promise<TextGenerationResult> {
  // `generateText` calls ignore the limit, see GenerationConfig.maxOutputTokens.
  const generationConfig = req.generationConfig && {
    ...req.generationConfig,
    maxOutputTokens: undefined,
  };
  let text = '';
  for await (const chunk of streamDeepSeekText(client, { ...req, generationConfig }, options)) {
    if (chunk.type === 'error') throw new Error(chunk.content);
    if (chunk.type === 'text') text += chunk.text ?? '';
  }

  req.signal?.throwIfAborted();
  return { text };
}

function* toStreamingChunks(chunk: OpenAI.ChatCompletionChunk): Generator<StreamingChunk> {
  const delta = chunk.choices[0]?.delta as Record<string, unknown> | undefined;
  if (!delta) return;

  for (const reasoning of extractReasoningChunks(delta)) {
    yield { type: 'thinking', text: reasoning, done: false };
  }
  if (typeof delta.content === 'string' && delta.content) {
    yield { type: 'text', text: delta.content, done: false };
  }
}
