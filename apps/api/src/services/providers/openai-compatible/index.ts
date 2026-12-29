/**
 * AIProvider adapter for OpenAI-compatible APIs.
 * Supports DeepSeek, OpenRouter, and any other OpenAI-compatible endpoint via baseURL.
 * The baseURL is stored per-connector in secret_metadata.baseUrl.
 */

import { isImageModelId, isReasoningModel } from '@mangostudio/shared/utils/model-detection';

import { validateBaseUrl } from '../core/base-url-policy';
import { listModelsFromSources, withModelCache } from '../core/model-cache';
import { PROVIDER_PROBE_TIMEOUT_MS, withAbortTimeout } from '../core/probe-timeout';
import { createProviderLifecycle } from '../core/provider-lifecycle';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import { createProviderSecretService } from '../core/secret-service';
import { generateChatCompletionText, streamChatCompletionText } from '../openai/chat-completions';
import {
  createOpenAIClientRuntimeLoader,
  type OpenAIClientRuntime,
} from '../openai/client-runtime';
import { generateImageWithOpenAIClient } from '../openai/image-generation';
import { extractReasoningChunks } from '../openai/normalizers';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ImageGenerationRequest,
  ImageGenerationResult,
  ModelInfo,
  ProviderHealthcheckRequest,
  StreamingChunk,
  TextGenerationRequest,
  TextGenerationResult,
} from '../types';
import { getCompatibleAttachmentRoute, readImageInput } from './attachments';
import { streamOAICompatAgentTurn } from './chat-completions-stream';
import { createCompatibleClient } from './client';
import { classifyEndpoint } from './endpoint-classifier';
import { resolveCompatibleClientConfig } from './resolve-client-config';

// Re-export for consumers
export { classifyEndpoint, extractReasoningChunks };

const secretService = createProviderSecretService({
  provider: 'openai-compatible',
  tomlSection: 'openai_compatible_api_keys',
  envVarPrefix: 'OPENAI_API_KEY',
  shouldSyncConfigEntry: ({ existing }) => Boolean(existing?.baseUrl?.trim()),
});

/**
 * Resolves the API key and base URL for the connector that has the requested model enabled.
 */
async function resolveClientConfig(
  userId: string,
  modelName?: string
): Promise<{ apiKey: string; baseUrl: string }> {
  const rows = await secretService.listMeta('openai-compatible', userId);
  return resolveCompatibleClientConfig(rows, secretService.resolveSecretValue, modelName);
}

type PreparedCompatibleRuntime = OpenAIClientRuntime<{ apiKey: string; baseUrl: string }>;

const loadPreparedRuntime = createOpenAIClientRuntimeLoader(
  resolveClientConfig,
  ({ apiKey, baseUrl }) => createCompatibleClient(apiKey, baseUrl)
);

const listModelsWithCache = withModelCache(
  async (userId: string): Promise<ModelInfo[]> => {
    const endpoints = (await secretService.listUsableConnectors(userId)).flatMap(
      ({ name, apiKey, baseUrl, connectorIds }) =>
        baseUrl ? [{ name, apiKey, baseUrl, connectorIds }] : []
    );
    return listModelsFromSources(
      endpoints,
      ({ baseUrl, apiKey }) => listEndpointModels(baseUrl, apiKey),
      ({ name, baseUrl }, err) => {
        console.warn(
          `[openai-compatible] Failed to list models of connector "${name}" (${baseUrl}):`,
          err
        );
        return [];
      }
    );
  },
  { ttl: 3_600_000, fallback: [] }
);

async function listEndpointModels(baseUrl: string, apiKey: string): Promise<ModelInfo[]> {
  const client = createCompatibleClient(apiKey, baseUrl, {
    timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
    maxRetries: 0,
  });
  const models: ModelInfo[] = [];
  const endpoint = classifyEndpoint(baseUrl);
  // OpenRouter and DeepSeek advertise Chat Completions response_format JSON
  // Schema support. Generic endpoints are unknown territory — report false
  // so callers make no assumptions until verified.
  const supportsStructuredOutput = endpoint === 'openrouter' || endpoint === 'deepseek';

  const modelsPage = await withAbortTimeout(
    (signal) => client.models.list({ signal }),
    `OpenAI-compatible model listing timed out for ${baseUrl}.`,
    PROVIDER_PROBE_TIMEOUT_MS,
    () =>
      recordProviderProbeTimeout({
        provider: 'openai-compatible',
        operation: 'model-list',
        message: `OpenAI-compatible model listing timed out for ${baseUrl}.`,
      })
  );
  for await (const model of modelsPage) {
    if (
      model.id.includes('embedding') ||
      model.id.includes('tts') ||
      model.id.includes('whisper') ||
      model.id.includes('moderation')
    ) {
      continue;
    }

    const isImage = isImageModelId(model.id);
    const imageInput = isImage ? false : readImageInput(model, baseUrl);
    models.push({
      modelId: model.id,
      displayName: model.id,
      provider: 'openai-compatible',
      capabilities: {
        text: !isImage,
        image: isImage,
        streaming: !isImage,
        reasoning: isReasoningModel(model.id),
        tools: !isImage,
        statefulContinuation: false,
        promptCaching: false,
        parallelToolCalls: !isImage,
        reasoningWithTools: isReasoningModel(model.id) && !isImage,
        structuredOutput: supportsStructuredOutput && !isImage,
        ...(imageInput === undefined ? {} : { imageInput }),
      },
    });
  }

  return models;
}

/** A model known by id only; which endpoint serves it is not, so neither is structured output. */
function describeUnlistedCompatibleModel(modelId: string): ModelInfo {
  const isImage = isImageModelId(modelId);
  const reasoning = isReasoningModel(modelId);
  return {
    modelId,
    displayName: modelId,
    provider: 'openai-compatible',
    capabilities: {
      text: !isImage,
      image: isImage,
      streaming: !isImage,
      reasoning,
      tools: !isImage,
      statefulContinuation: false,
      promptCaching: false,
      parallelToolCalls: !isImage,
      reasoningWithTools: reasoning && !isImage,
      structuredOutput: false,
    },
  };
}

const lifecycle = createProviderLifecycle<PreparedCompatibleRuntime>({
  provider: 'openai-compatible',
  loadPreparedRuntime,
  invalidateCachedModels: listModelsWithCache.invalidate,
});

const openAICompatibleProvider: AIProvider = {
  providerType: 'openai-compatible',

  async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
    const { client, config } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    return generateChatCompletionText(client, req, 'No text returned from OpenAI-compatible API.', {
      call: 'OpenAI-compatible generateText',
      attachments: getCompatibleAttachmentRoute(config.baseUrl),
    });
  },

  async *generateAgentTurnStream(req: AgentTurnRequest): AsyncIterable<AgentEvent> {
    const { client, config } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    yield* streamOAICompatAgentTurn(client, req, getCompatibleAttachmentRoute(config.baseUrl));
  },

  async *generateTextStream(req: TextGenerationRequest): AsyncIterable<StreamingChunk> {
    const { client, config } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    const attachments = getCompatibleAttachmentRoute(config.baseUrl);
    yield* streamChatCompletionText(client, req, 'max_tokens', {}, attachments);
  },

  generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
    return generateImageWithOpenAIClient(lifecycle.prepareRuntime, req, {
      validateModelBeforeRuntime: true,
      onlyStandardSize: true,
    });
  },

  listModels: listModelsWithCache,
  isModelListIncomplete: listModelsWithCache.isIncomplete,
  describeUnlistedModel: describeUnlistedCompatibleModel,
  invalidateModelCache: lifecycle.invalidateModelCache,
  invalidatePreparedRuntime: lifecycle.invalidatePreparedRuntime,
  syncConfigFileConnectors: secretService.syncConfigFileConnectors,
  warmup: lifecycle.warmup,

  async healthcheck(req: ProviderHealthcheckRequest): Promise<void> {
    if (!req.baseUrl?.trim()) {
      throw new Error('openai-compatible healthcheck requires a baseUrl.');
    }

    const baseUrl = req.baseUrl.trim();
    await validateBaseUrl(baseUrl);
    const client = createCompatibleClient(req.apiKey, baseUrl, {
      timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
      maxRetries: 0,
    });
    await withAbortTimeout(
      (signal) => client.models.list({ signal }),
      `OpenAI-compatible healthcheck timed out for ${baseUrl}.`,
      PROVIDER_PROBE_TIMEOUT_MS,
      () =>
        recordProviderProbeTimeout({
          provider: 'openai-compatible',
          operation: 'healthcheck',
          message: `OpenAI-compatible healthcheck timed out for ${baseUrl}.`,
        })
    );
  },
};

export { openAICompatibleProvider };
