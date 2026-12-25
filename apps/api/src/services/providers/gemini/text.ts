/**
 * Gemini text generation service (non-agentic).
 * Uses the generateContent / generateContentStream APIs via stateless context replay.
 */

import type { Content, Part } from '@google/genai/web';

import {
  type AttachmentRoute,
  attachmentToBase64,
  getAttachmentSupportKind,
  isAttachmentSupportedByProvider,
  unsupportedAttachmentNotes,
} from '../core/attachment-content';
import { TEXT_GENERATION_TIMEOUT_MS, withGenerationDeadline } from '../core/generation-deadline';
import type { StreamingChunk, TextGenerationRequest } from '../types';
import type { createGeminiClient } from './client';
import { assertGeminiResponse } from './normalizers';
import { buildTextThinkingConfig } from './reasoning-config';

type GeminiTextClient = Pick<ReturnType<typeof createGeminiClient>, 'models'>;

/** https://aistudio.google.com/docs/image-understanding */
const GEMINI_CONTENT_ATTACHMENTS: AttachmentRoute = {
  kinds: ['image', 'pdf', 'text'],
  imageTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'],
};

interface GeminiTextRequest {
  readonly contents: Content[];
  readonly config: Record<string, unknown>;
}

/** Builds what every Gemini text call sends: the replayed history, the prompt, and the system text. */
function buildGeminiTextRequest(req: TextGenerationRequest): GeminiTextRequest {
  if (!req.modelName) {
    throw new Error('No Gemini text model was provided.');
  }

  return {
    contents: [
      ...req.history.map((msg): Content => ({
        role: msg.role === 'ai' ? 'model' : 'user',
        parts: [{ text: msg.text }],
      })),
      { role: 'user', parts: buildGeminiUserParts(req.prompt, req) },
    ],
    config: req.systemPrompt?.trim() ? { systemInstruction: req.systemPrompt } : {},
  };
}

/**
 * One non-streaming Gemini reply, bounded by `req.timeoutMs`
 * ({@link TEXT_GENERATION_TIMEOUT_MS} by default) on top of the caller's own signal.
 */
export async function generateGeminiText(
  client: GeminiTextClient,
  req: TextGenerationRequest
): Promise<string> {
  const { contents, config } = buildGeminiTextRequest(req);

  const response = await withGenerationDeadline(
    'Gemini generateText',
    req.signal,
    req.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS,
    (signal) =>
      client.models.generateContent({
        model: req.modelName,
        contents,
        config: { ...config, abortSignal: signal },
      })
  );

  assertGeminiResponse(response);

  const text = response.text;
  if (!text) {
    console.error('[gemini-text] Full response:', JSON.stringify(response, null, 2));
    throw new Error('No text returned from Gemini');
  }

  return text;
}

/**
 * Streams a text response using the Gemini API.
 * Yields incremental chunks and a final sentinel with done:true. The caller's
 * abort cancels the request and ends the stream without the sentinel.
 */
export async function* generateGeminiTextStream(
  client: GeminiTextClient,
  req: TextGenerationRequest
): AsyncGenerator<StreamingChunk> {
  const { contents, config } = buildGeminiTextRequest(req);
  if (req.signal) config.abortSignal = req.signal;

  if (req.generationConfig) {
    const { thinkingEnabled, reasoningEffort, maxOutputTokens } = req.generationConfig;
    const thinkingConfig = buildTextThinkingConfig(req.modelName, thinkingEnabled, reasoningEffort);
    if (thinkingConfig) {
      config.thinkingConfig = thinkingConfig;
    }

    if (maxOutputTokens) config.maxOutputTokens = maxOutputTokens;
  }

  try {
    const stream = await client.models.generateContentStream({
      model: req.modelName,
      contents,
      config,
    });

    for await (const chunk of stream) {
      if (req.signal?.aborted) return;

      const parts = chunk.candidates?.[0]?.content?.parts;
      if (parts) {
        for (const part of parts) {
          if (!part.text) continue;
          yield { type: part.thought ? 'thinking' : 'text', text: part.text, done: false };
        }
      } else if (chunk.text) {
        yield { type: 'text', text: chunk.text, done: false };
      }
      // After the text: the chunk that says why the reply stopped can also hold its end.
      assertGeminiResponse(chunk);
    }
  } catch (error) {
    // The SDK reports the caller's own abort as an error; it is not a failure.
    if (req.signal?.aborted) return;
    throw error;
  }

  yield { type: 'text', text: '', done: true };
}

function buildGeminiUserParts(
  prompt: string,
  options: Pick<TextGenerationRequest, 'attachments' | 'modelCapabilities'>
): Part[] {
  const attachments = options.attachments ?? [];
  if (attachments.length === 0) return [{ text: prompt }];

  const parts: Part[] = [];
  if (prompt.trim()) parts.push({ text: prompt });

  for (const attachment of attachments) {
    if (
      !isAttachmentSupportedByProvider(
        attachment,
        options.modelCapabilities,
        GEMINI_CONTENT_ATTACHMENTS
      )
    ) {
      continue;
    }

    const supportKind = getAttachmentSupportKind(attachment);
    if (supportKind === 'image' || supportKind === 'pdf' || supportKind === 'text') {
      parts.push({
        inlineData: {
          data: attachmentToBase64(attachment),
          displayName: attachment.originalName,
          mimeType: attachment.mimeType,
        },
      });
    }
  }

  for (const note of unsupportedAttachmentNotes(
    attachments,
    options.modelCapabilities,
    GEMINI_CONTENT_ATTACHMENTS
  )) {
    parts.push({ text: note });
  }

  return parts.length > 0 ? parts : [{ text: prompt }];
}
