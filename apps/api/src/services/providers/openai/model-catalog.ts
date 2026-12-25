/**
 * OpenAI model listing with TTL cache.
 */

import { isImageModelId, isReasoningModel } from '@mangostudio/shared/utils/model-detection';

import { selectConnectorRowsForModel } from '../core/connector-model-rows';
import { getModelContextLimit } from '../core/context-policy';
import {
  IncompleteModelListError,
  listModelsFromSources,
  withModelCache,
} from '../core/model-cache';
import { PROVIDER_PROBE_TIMEOUT_MS, withAbortTimeout } from '../core/probe-timeout';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import { createProviderSecretService, type UsableConnector } from '../core/secret-service';
import type { ModelInfo } from '../types';
import { createOpenAIClient, type OpenAIAuthContext } from './client';

/**
 * Image models offered even when `/models` leaves them out, so each must still
 * be served and not deprecated: https://developers.openai.com/api/docs/deprecations
 */
const KNOWN_OPENAI_IMAGE_MODEL_IDS = [
  'gpt-image-2.6-sunburst',
  'gpt-image-2.6-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare',
] as const;

function createImageModelInfo(modelId: string): ModelInfo {
  return {
    modelId,
    displayName: modelId,
    provider: 'openai',
    capabilities: {
      text: false,
      image: true,
      streaming: false,
      reasoning: false,
      tools: false,
      statefulContinuation: false,
      promptCaching: false,
      parallelToolCalls: false,
      reasoningWithTools: false,
      structuredOutput: false,
      imageInput: false,
      pdfInput: false,
      textFileInput: false,
    },
  };
}

function toOpenAIModelInfo(modelId: string): ModelInfo {
  const isImage = isImageModelId(modelId);
  const isReasoning = isReasoningModel(modelId);
  return {
    modelId,
    displayName: modelId,
    provider: 'openai',
    inputTokenLimit: getModelContextLimit(modelId),
    capabilities: {
      text: !isImage,
      image: isImage,
      streaming: !isImage,
      reasoning: isReasoning,
      tools: !isImage,
      statefulContinuation: !isImage,
      promptCaching: true,
      parallelToolCalls: !isImage,
      reasoningWithTools: isReasoning && !isImage,
      structuredOutput: !isImage,
      imageInput: !isImage,
      pdfInput: !isImage,
      textFileInput: !isImage,
    },
  };
}

/** An OpenAI model known by id only. // Usage: describeUnlistedOpenAIModel('gpt-image-2') */
export function describeUnlistedOpenAIModel(modelId: string): ModelInfo {
  return isImageModelId(modelId) ? createImageModelInfo(modelId) : toOpenAIModelInfo(modelId);
}

export function includeKnownOpenAIImageModels(models: ModelInfo[]): ModelInfo[] {
  const seen = new Set(models.map((model) => model.modelId));
  const imageModels = KNOWN_OPENAI_IMAGE_MODEL_IDS.filter((modelId) => !seen.has(modelId)).map(
    createImageModelInfo
  );

  return [...models, ...imageModels];
}

export const secretService = createProviderSecretService({
  provider: 'openai',
  tomlSection: 'openai_api_keys',
  envVarPrefix: 'OPENAI_API_KEY',
});

/**
 * Resolves the full OpenAI auth context (key + optional org/project) from the
 * configured connector that best matches the optional model filter.
 */
export async function resolveAuthContext(
  userId: string,
  modelName?: string
): Promise<OpenAIAuthContext> {
  const rows = await secretService.listMeta('openai', userId);

  for (const row of selectConnectorRowsForModel(rows, modelName)) {
    const apiKey = await secretService.resolveSecretValue(row);
    if (apiKey) {
      return {
        apiKey,
        organizationId: row.organizationId ?? null,
        projectId: row.projectId ?? null,
      };
    }
  }

  throw new Error('No OpenAI API key is configured or enabled. Check your Connectors in Settings.');
}

export const listModelsWithCache = withModelCache(
  async (userId: string): Promise<ModelInfo[]> =>
    listModelsFromSources(
      await secretService.listUsableConnectors(userId),
      listConnectorModels,
      ({ name }, err) => {
        console.warn(`[openai] Failed to list models of connector "${name}":`, err);
        return includeKnownOpenAIImageModels(
          err instanceof IncompleteModelListError ? err.models : []
        );
      }
    ),
  { ttl: 3_600_000, fallback: [] }
);

/** A failure after the first page rejects with the models listed until then. */
async function listConnectorModels(connector: UsableConnector): Promise<ModelInfo[]> {
  const models: ModelInfo[] = [];
  try {
    const client = createOpenAIClient(connector, {
      timeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
      maxRetries: 0,
    });
    const modelsPage = await withAbortTimeout(
      (signal) => client.models.list({ signal }),
      'OpenAI model listing timed out.',
      PROVIDER_PROBE_TIMEOUT_MS,
      () =>
        recordProviderProbeTimeout({
          provider: 'openai',
          operation: 'model-list',
          message: 'OpenAI model listing timed out.',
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
      models.push(toOpenAIModelInfo(model.id));
    }
  } catch (err) {
    if (models.length === 0) throw err;
    console.warn('[openai] Model listing stopped before its last page:', err);
    throw new IncompleteModelListError(models);
  }
  return includeKnownOpenAIImageModels(models);
}
