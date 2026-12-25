/**
 * AIProvider adapter for Google Gemini.
 * Merges the agentic Interactions API path with the non-agentic text and image generation.
 */

import { createProviderLifecycle } from '../core/provider-lifecycle';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ImageGenerationRequest,
  ImageGenerationResult,
  ProviderHealthcheckRequest,
  StreamingChunk,
  TextGenerationRequest,
  TextGenerationResult,
} from '../types';
import { createGeminiClient } from './client';
import {
  fallbackGeminiImageSize,
  GEMINI_REFERENCE_IMAGE_TYPES,
  generateGeminiImage,
} from './image-generation';
import { streamGeminiAgentTurn } from './interactions-stream';
import { listModelsWithCache, toGeminiModelInfo } from './model-catalog';
import {
  getResolvedGeminiApiKey,
  syncGeminiConfigFileConnectors,
  validateGeminiApiKey,
} from './secret';
import { generateGeminiText, generateGeminiTextStream } from './text';

interface PreparedGeminiRuntime {
  readonly apiKey: string;
  readonly client: ReturnType<typeof createGeminiClient>;
}

async function loadPreparedRuntime(
  userId: string,
  modelName?: string
): Promise<PreparedGeminiRuntime> {
  const apiKey = await getResolvedGeminiApiKey(userId, modelName);
  return {
    apiKey,
    client: createGeminiClient(apiKey),
  };
}

const lifecycle = createProviderLifecycle<PreparedGeminiRuntime>({
  provider: 'gemini',
  loadPreparedRuntime,
  invalidateCachedModels: listModelsWithCache.invalidate,
});

const geminiProvider: AIProvider = {
  providerType: 'gemini',

  async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    return { text: await generateGeminiText(client, req) };
  },

  async *generateTextStream(req: TextGenerationRequest): AsyncIterable<StreamingChunk> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    yield* generateGeminiTextStream(client, req);
  },

  async *generateAgentTurnStream(req: AgentTurnRequest): AsyncIterable<AgentEvent> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    yield* streamGeminiAgentTurn(req, client);
  },

  referenceImageTypes: GEMINI_REFERENCE_IMAGE_TYPES,

  async generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    const imageSize = req.imageSize ?? '1K';
    const imageUrl = await generateGeminiImage(
      req.userId,
      req.prompt,
      req.systemPrompt,
      req.referenceImage,
      imageSize,
      req.modelName,
      client,
      req.signal
    );
    const usedImageSize = fallbackGeminiImageSize(req.modelName, imageSize);
    return { imageUrl, ...(usedImageSize ? { usedImageSize } : {}) };
  },

  listModels: listModelsWithCache,
  isModelListIncomplete: listModelsWithCache.isIncomplete,
  describeUnlistedModel: (modelId) =>
    toGeminiModelInfo({ name: modelId, supportedActions: ['generateContent'] }),
  invalidateModelCache: lifecycle.invalidateModelCache,
  invalidatePreparedRuntime: lifecycle.invalidatePreparedRuntime,
  syncConfigFileConnectors: syncGeminiConfigFileConnectors,
  warmup: lifecycle.warmup,

  healthcheck({ apiKey }: ProviderHealthcheckRequest): Promise<void> {
    return validateGeminiApiKey(apiKey);
  },
};

export { geminiProvider };
