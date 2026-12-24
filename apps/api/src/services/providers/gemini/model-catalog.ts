/**
 * Gemini model listing with TTL cache.
 */

import type { Model } from '@google/genai/web';
import { isImageModelId, isReasoningModel } from '@mangostudio/shared/utils/model-detection';

import { withModelCache } from '../core/model-cache';
import { withPromiseTimeout } from '../core/probe-timeout';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import type { ModelInfo } from '../types';
import { createGeminiClient } from './client';
import { getResolvedGeminiApiKey } from './secret';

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
      fileAttachments: isText,
      imageInput: isText,
      pdfInput: isText,
      textFileInput: isText,
    },
  };
}

export const listModelsWithCache = withModelCache(
  async (userId: string): Promise<ModelInfo[]> => {
    const client = createGeminiClient(await getResolvedGeminiApiKey(userId));
    const models = await withPromiseTimeout(
      async () => {
        const listed: ModelInfo[] = [];
        for await (const model of await client.models.list()) {
          listed.push(toGeminiModelInfo(model));
        }
        return listed;
      },
      'Gemini model listing timed out.',
      undefined,
      () =>
        recordProviderProbeTimeout({
          provider: 'gemini',
          operation: 'model-list',
          message: 'Gemini model listing timed out.',
        })
    );
    return models.sort((a, b) => a.displayName.localeCompare(b.displayName));
  },
  { ttl: 3_600_000, fallback: [] }
);
