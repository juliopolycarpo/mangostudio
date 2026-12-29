/**
 * Gemini model listing with TTL cache.
 */

import type { GoogleGenAI, Model } from '@google/genai/web';
import { isImageModelId, isReasoningModel } from '@mangostudio/shared/utils/model-detection';

import { listModelsFromSources, withModelCache } from '../core/model-cache';
import { withProviderProbe } from '../core/probe-timeout';
import type { ModelInfo } from '../types';
import { createGeminiClient } from './client';
import { listUsableGeminiConnectors } from './secret';

/** Maps a listed Gemini model. // Usage: const info = toGeminiModelInfo(model); */
export function toGeminiModelInfo(model: Model): ModelInfo {
  const { baseModelId } = model as Model & { baseModelId?: string };
  const modelId = baseModelId?.trim() || (model.name ?? '').split('/').pop() || '';
  const isImage = isImageModelId(modelId);
  const isText = !isImage && (model.supportedActions ?? []).includes('generateContent');
  const isReasoning = isReasoningModel(modelId);

  return {
    modelId,
    displayName: model.displayName ?? modelId,
    description: model.description ?? undefined,
    provider: 'gemini',
    inputTokenLimit: model.inputTokenLimit ?? undefined,
    capabilities: {
      text: isText,
      image: isImage,
      streaming: true,
      reasoning: isReasoning,
      tools: isText,
      statefulContinuation: isText,
      promptCaching: true,
      parallelToolCalls: false,
      reasoningWithTools: isReasoning,
      structuredOutput: isText,
      imageInput: isText,
      pdfInput: isText,
      textFileInput: isText,
    },
  };
}

export const listModelsWithCache = withModelCache(
  async (userId: string): Promise<ModelInfo[]> =>
    listModelsFromSources(
      await listUsableGeminiConnectors(userId),
      ({ apiKey }) => listGeminiKeyModels(createGeminiClient(apiKey)),
      ({ name }, err) => {
        console.warn(`[gemini] Failed to list models of connector "${name}":`, err);
        return [];
      }
    ),
  { ttl: 3_600_000, fallback: [] }
);

/**
 * Every model one key can list. The signal aborts the page in flight at the time limit,
 * and the SDK passes it on to each later page.
 *
 * // Usage: await listGeminiKeyModels(createGeminiClient(apiKey))
 */
export function listGeminiKeyModels(client: GoogleGenAI, timeoutMs?: number): Promise<ModelInfo[]> {
  return withProviderProbe(
    {
      provider: 'gemini',
      operation: 'model-list',
      message: 'Gemini model listing timed out.',
      timeoutMs,
    },
    async (abortSignal) => {
      const listed: ModelInfo[] = [];
      for await (const model of await client.models.list({ config: { abortSignal } })) {
        listed.push(toGeminiModelInfo(model));
      }
      return listed;
    }
  );
}
