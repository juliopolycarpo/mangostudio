/**
 * AIProvider adapter for Anthropic Claude models.
 * Uses the @anthropic-ai/sdk for text generation and streaming.
 * Image generation is not supported by Anthropic.
 */

import Anthropic from '@anthropic-ai/sdk';

import { appendAttachmentFallbackNotes } from '../core/attachment-content';
import { isReasoningModel } from '../core/capability-detector';
import { TEXT_GENERATION_TIMEOUT_MS, withGenerationDeadline } from '../core/generation-deadline';
import { withModelCache } from '../core/model-cache';
import { withAbortTimeout } from '../core/probe-timeout';
import { createProviderLifecycle } from '../core/provider-lifecycle';
import { recordProviderProbeTimeout } from '../core/provider-observability';
import { buildAnthropicReplay } from '../core/replay-builder';
import { createProviderSecretService } from '../core/secret-service';
import type {
  AgentEvent,
  AgentTurnRequest,
  AIProvider,
  ImageGenerationResult,
  ModelInfo,
  ProviderHealthcheckRequest,
  StreamingChunk,
  TextGenerationRequest,
  TextGenerationResult,
} from '../types';
import { createAnthropicClient } from './client';
import { getAnthropicContextLimit, recordReportedContextLimit } from './context-limit';
import {
  assertCompleteAnthropicReply,
  narrowDelta,
  narrowSdkError,
  toMessageCreateParams,
} from './normalizers';
import { streamAnthropicAgentTurn } from './stream';
import { buildAnthropicOutputParams, resolveUnstreamedMaxTokens } from './thinking-config';

/**
 * Models offered when the vendor's list cannot be read, so each must still be
 * served: https://platform.claude.com/docs/en/about-claude/model-deprecations
 */
const ANTHROPIC_FALLBACK_MODELS = {
  primaryText: 'claude-sonnet-5-6',
  fastText: 'claude-haiku-5-5',
} as const;

const FALLBACK_MODELS: ModelInfo[] = [
  {
    modelId: ANTHROPIC_FALLBACK_MODELS.primaryText,
    displayName: 'Claude Sonnet 5.6',
    provider: 'anthropic',
    capabilities: {
      text: true,
      image: false,
      streaming: true,
      reasoning: true,
      tools: true,
      statefulContinuation: false,
      promptCaching: true,
      parallelToolCalls: false,
      reasoningWithTools: true,
      structuredOutput: false,
    },
  },
  {
    modelId: ANTHROPIC_FALLBACK_MODELS.fastText,
    displayName: 'Claude Haiku 5.5',
    provider: 'anthropic',
    capabilities: {
      text: true,
      image: false,
      streaming: true,
      reasoning: true,
      tools: true,
      statefulContinuation: false,
      promptCaching: true,
      parallelToolCalls: false,
      reasoningWithTools: true,
      structuredOutput: false,
    },
  },
];

const secretService = createProviderSecretService({
  provider: 'anthropic',
  tomlSection: 'anthropic_api_keys',
  envVarPrefix: 'ANTHROPIC_API_KEY',
  validateFn: async (apiKey) => {
    const client = new Anthropic({ apiKey });
    try {
      await withAbortTimeout(
        (signal) => client.models.list({ limit: 1 }, { signal }),
        'Anthropic API validation timed out.',
        undefined,
        () =>
          recordProviderProbeTimeout({
            provider: 'anthropic',
            operation: 'healthcheck',
            message: 'Anthropic API validation timed out.',
          })
      );
    } catch (err) {
      const sdkErr = narrowSdkError(err);
      if (sdkErr.status === 401 || sdkErr.status === 403) {
        throw new Error('Anthropic rejected the API key. Verify that it is valid and enabled.', {
          cause: err,
        });
      }
      throw new Error(`Anthropic API validation failed: ${sdkErr.message}`, { cause: err });
    }
  },
});

function buildMessages(req: TextGenerationRequest): Anthropic.MessageCreateParams['messages'] {
  const prompt = appendAttachmentFallbackNotes(req.prompt, req.attachments, req.modelCapabilities);

  return [
    ...buildAnthropicReplay(req.history, { includeToolCalls: false }),
    { role: 'user' as const, content: prompt },
  ];
}

const listModelsWithCache = withModelCache(
  async (userId: string): Promise<ModelInfo[]> => {
    const apiKey = await secretService.resolveApiKey(userId);
    const client = createAnthropicClient(apiKey);

    try {
      const models: ModelInfo[] = [];

      const modelPage = await withAbortTimeout(
        (signal) => client.models.list({ limit: 100 }, { signal }),
        'Anthropic model listing timed out.',
        undefined,
        () =>
          recordProviderProbeTimeout({
            provider: 'anthropic',
            operation: 'model-list',
            message: 'Anthropic model listing timed out.',
          })
      );

      for await (const model of modelPage) {
        recordReportedContextLimit(model.id, model.max_input_tokens);
        models.push({
          modelId: model.id,
          displayName: model.display_name || model.id,
          provider: 'anthropic',
          inputTokenLimit: getAnthropicContextLimit(model.id),
          capabilities: {
            text: true,
            image: false,
            streaming: true,
            reasoning: isReasoningModel(model.id),
            tools: true,
            statefulContinuation: false,
            promptCaching: true,
            parallelToolCalls: false,
            reasoningWithTools: isReasoningModel(model.id),
            structuredOutput: false,
          },
        });
      }

      return models.length > 0
        ? models.sort((a, b) => a.displayName.localeCompare(b.displayName))
        : FALLBACK_MODELS;
    } catch (err) {
      console.warn('[anthropic] Failed to list models dynamically:', err);
      throw err;
    }
  },
  { ttl: 3_600_000, fallback: FALLBACK_MODELS }
);

interface PreparedAnthropicRuntime {
  readonly apiKey: string;
  readonly client: ReturnType<typeof createAnthropicClient>;
}

async function loadPreparedRuntime(
  userId: string,
  modelName?: string
): Promise<PreparedAnthropicRuntime> {
  const apiKey = await secretService.resolveApiKey(userId, modelName);
  return {
    apiKey,
    client: createAnthropicClient(apiKey),
  };
}

const lifecycle = createProviderLifecycle<PreparedAnthropicRuntime>({
  provider: 'anthropic',
  loadPreparedRuntime,
  invalidateCachedModels: listModelsWithCache.invalidate,
  syncConfigFileConnectors: secretService.syncConfigFileConnectors,
});

/**
 * One non-streaming Anthropic reply, bounded by `options.timeoutMs`
 * ({@link TEXT_GENERATION_TIMEOUT_MS} by default) on top of the caller's own signal.
 *
 * @example
 * const { text } = await generateAnthropicText(client, req);
 */
export async function generateAnthropicText(
  client: Pick<Anthropic, 'messages'>,
  req: TextGenerationRequest,
  options: { readonly timeoutMs?: number } = {}
): Promise<TextGenerationResult> {
  const response = await withGenerationDeadline(
    'Anthropic generateText',
    req.signal,
    options.timeoutMs ?? req.timeoutMs ?? TEXT_GENERATION_TIMEOUT_MS,
    (signal) =>
      client.messages.create(
        {
          model: req.modelName,
          max_tokens: resolveUnstreamedMaxTokens(req.modelName),
          ...(req.systemPrompt?.trim() ? { system: req.systemPrompt } : {}),
          messages: buildMessages(req),
        },
        { signal }
      )
  );

  assertCompleteAnthropicReply(response);

  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');

  if (!text) throw new Error('No text returned from Anthropic API.');
  return { text };
}

const anthropicProvider: AIProvider = {
  providerType: 'anthropic',

  async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    return generateAnthropicText(client, req);
  },

  async *generateAgentTurnStream(req: AgentTurnRequest): AsyncIterable<AgentEvent> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);
    yield* streamAnthropicAgentTurn(client, req);
  },

  async *generateTextStream(req: TextGenerationRequest): AsyncIterable<StreamingChunk> {
    const { client } = await lifecycle.prepareRuntime(req.userId, req.modelName);

    const params: Record<string, unknown> = {
      model: req.modelName,
      ...buildAnthropicOutputParams({
        model: req.modelName,
        thinkingEnabled: req.generationConfig?.thinkingEnabled ?? false,
        effort: req.generationConfig?.reasoningEffort ?? 'medium',
        maxOutputTokens: req.generationConfig?.maxOutputTokens,
      }),
      ...(req.systemPrompt?.trim() ? { system: req.systemPrompt } : {}),
      messages: buildMessages(req),
    };

    const stream = client.messages.stream(toMessageCreateParams(params), {
      signal: req.signal,
    });

    for await (const event of stream) {
      if (req.signal?.aborted) break;

      if (event.type === 'content_block_delta') {
        const nd = narrowDelta(event.delta);
        if (nd.kind === 'thinking') {
          yield { type: 'thinking', text: nd.thinking, done: false };
        } else if (nd.kind === 'text') {
          yield { type: 'text', text: nd.text, done: false };
        }
      }
      if (event.type === 'message_delta') assertCompleteAnthropicReply(event.delta);
    }

    yield { type: 'text', text: '', done: true };
  },

  generateImage(): Promise<ImageGenerationResult> {
    return Promise.reject(new Error('Anthropic does not support image generation.'));
  },

  listModels(userId: string): Promise<ModelInfo[]> {
    return listModelsWithCache(userId);
  },

  isModelListIncomplete: listModelsWithCache.isIncomplete,

  invalidateModelCache: lifecycle.invalidateModelCache,
  invalidatePreparedRuntime: lifecycle.invalidatePreparedRuntime,
  syncConfigFileConnectors: lifecycle.syncConfigFileConnectors,
  warmup: lifecycle.warmup,

  async healthcheck(req: ProviderHealthcheckRequest): Promise<void> {
    if (!req.apiKey?.trim()) {
      throw new Error('anthropic healthcheck requires an API key.');
    }

    await secretService.validateApiKey(req.apiKey.trim());
  },

  async validateApiKey(apiKey: string): Promise<void> {
    await secretService.validateApiKey(apiKey);
  },

  // Migrated from ESLint
  async resolveApiKey(userId: string, modelName?: string): Promise<string> {
    return secretService.resolveApiKey(userId, modelName);
  },
};

export { anthropicProvider };
