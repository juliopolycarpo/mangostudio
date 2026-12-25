import type { ProviderProbeOperation } from '@mangostudio/shared/observability';
import { isReasoningModel } from '@mangostudio/shared/utils/model-detection';

import { getModelContextLimit } from '../core/context-policy';
import { withAbortTimeout } from '../core/probe-timeout';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import type { ModelInfo } from '../types';
import { acceptsDeepSeekImages } from './attachments';
import { normalizeDeepSeekBaseUrl } from './options';

const MODELS_REQUEST_TIMEOUT_MS = 5_000;
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Models offered when the vendor's list cannot be read, so each must still be
 * served: https://api-docs.deepseek.com/quick_start/pricing
 */
const DEEPSEEK_FALLBACK_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;

interface DeepSeekModelListResponse {
  data?: Array<{ id?: string }>;
}

function isTextModel(modelId: string): boolean {
  return !modelId.includes('embedding') && !modelId.includes('tts') && !modelId.includes('whisper');
}

/**
 * `deepseek-flash` and the V4 names. The V4 Flash names, `deepseek-v4-flash` and
 * `deepseek-v4-flash-vision-exp`, are still accepted and served by the same model.
 */
function hasToolSupport(modelId: string): boolean {
  return /^deepseek-(?:flash|v4)/.test(modelId);
}

export function toDeepSeekModelInfo(modelId: string): ModelInfo {
  const text = isTextModel(modelId);
  const reasoning = isReasoningModel(modelId);
  const tools = hasToolSupport(modelId);

  return {
    modelId,
    displayName: modelId,
    provider: 'deepseek',
    inputTokenLimit: getModelContextLimit(modelId),
    capabilities: {
      text,
      image: false,
      streaming: text,
      reasoning,
      tools,
      statefulContinuation: false,
      promptCaching: true,
      parallelToolCalls: false,
      reasoningWithTools: reasoning && tools,
      structuredOutput: text,
      imageInput: acceptsDeepSeekImages(modelId),
    },
  };
}

/** What a models request is for: the operation its timeout counts under, and the timeout's text. */
interface DeepSeekModelsProbe {
  operation: ProviderProbeOperation;
  timeoutMessage: string;
}

const MODEL_LIST_PROBE: DeepSeekModelsProbe = {
  operation: 'model-list',
  timeoutMessage: 'DeepSeek model listing timed out.',
};

// Migrated from ESLint
export async function fetchDeepSeekModels(params: {
  apiKey: string;
  baseUrl?: string | null;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  /** Defaults to a model listing. */
  probe?: DeepSeekModelsProbe;
}): Promise<ModelInfo[]> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const { operation, timeoutMessage } = params.probe ?? MODEL_LIST_PROBE;

  return withAbortTimeout(
    async (abortSignal) => {
      const signal = params.signal ? AbortSignal.any([abortSignal, params.signal]) : abortSignal;

      const response = await fetchImpl(`${normalizeDeepSeekBaseUrl(params.baseUrl)}/models`, {
        headers: { Authorization: `Bearer ${params.apiKey}` },
        signal,
      });

      if (!response.ok) {
        throw new DeepSeekApiError(`DeepSeek model listing failed (HTTP ${response.status}).`);
      }

      const payload = (await response.json()) as DeepSeekModelListResponse;
      const modelIds = (payload.data ?? [])
        .map((model) => model.id)
        .filter((modelId): modelId is string => Boolean(modelId));

      return modelIds
        .map(toDeepSeekModelInfo)
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
    },
    timeoutMessage,
    MODELS_REQUEST_TIMEOUT_MS,
    () => recordProviderProbeTimeout({ provider: 'deepseek', operation, message: timeoutMessage })
  );
}

export function getDeepSeekFallbackModels(): ModelInfo[] {
  return DEEPSEEK_FALLBACK_MODELS.map(toDeepSeekModelInfo);
}

class DeepSeekApiError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DeepSeekApiError';
  }
}
