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
import { generateGeminiImage } from './image-generation';
import { streamGeminiAgentTurn } from './interactions-stream';
import { listModelsWithCache } from './model-catalog';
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
  syncConfigFileConnectors: syncGeminiConfigFileConnectors,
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

  async generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    const imageUrl = await generateGeminiImage(
      req.userId,
      req.prompt,
      req.systemPrompt,
      req.referenceImageUrl,
      req.imageSize ?? '1K',
      req.modelName,
      client,
      req.signal
    );
    return { imageUrl };
  },

  listModels: listModelsWithCache,
  isModelListIncomplete: listModelsWithCache.isIncomplete,
  invalidateModelCache: lifecycle.invalidateModelCache,
  invalidatePreparedRuntime: lifecycle.invalidatePreparedRuntime,
  syncConfigFileConnectors: lifecycle.syncConfigFileConnectors,
  warmup: lifecycle.warmup,

  async healthcheck(req: ProviderHealthcheckRequest): Promise<void> {
    if (!req.apiKey?.trim()) {
      throw new Error('gemini healthcheck requires an API key.');
    }

    await validateGeminiApiKey(req.apiKey.trim());
  },

  async validateApiKey(apiKey: string): Promise<void> {
    await validateGeminiApiKey(apiKey);
  },

  // Migrated from ESLint
  async resolveApiKey(userId: string, modelName?: string): Promise<string> {
    return getResolvedGeminiApiKey(userId, modelName);
  },
};

export { geminiProvider };
