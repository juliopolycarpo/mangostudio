/**
 * Built-in tool: generate_image
 * Creates one or more generated images during an agentic text turn.
 */

import type { ImageGenerationErrorCode } from '@mangostudio/shared/generation';

import { getDb } from '../../../db/database';
import { getSavedAppSettings } from '../../../modules/app-settings/infrastructure/app-settings-repository';
import {
  IMAGE_ABANDONED_ERROR,
  IMAGE_ABANDONED_ERROR_CODE,
} from '../../../modules/generation/application/image-interruption';
import { resolveModel } from '../../../modules/generation/application/resolve-model';
import { describeTurnFailure } from '../../../modules/generation/application/turn-failure';
import { generateId } from '../../../utils/id';
import { recordProviderTurn } from '../../providers/core/provider-observability';
import { warmProviderForRequest } from '../../providers/core/provider-readiness';
import { getProvider } from '../../providers/core/provider-registry';
import type { ImageGenerationRequest, ImageGenerationResult } from '../../providers/types';
import {
  getOptionalString,
  getRequiredString,
  getStringSetting,
  ToolArgumentError,
} from '../arg-parsing';
import {
  buildToolExecutionTimeoutDescriptor,
  ToolExecutionTimedOutError,
} from '../execution-timeout';
import { registerTool } from '../registry';
import type { EffectiveToolSettings, ToolContext, ToolDefinition } from '../types';

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image';

export const GENERATE_IMAGE_DEFAULT_QUALITY = '1K';
const GENERATE_IMAGE_DEFAULT_MAX_IMAGES = 4;
const GENERATE_IMAGE_HARD_MAX_IMAGES = 8;
/**
 * Time allowed per image when sizing the limit of a call. The images of a call are made one after
 * another under one limit, and OpenAI says a complex prompt may take up to 2 minutes.
 */
const GENERATE_IMAGE_SECONDS_PER_IMAGE = 150;
export const GENERATE_IMAGE_TIMEOUT_SECONDS_DEFAULT =
  GENERATE_IMAGE_DEFAULT_MAX_IMAGES * GENERATE_IMAGE_SECONDS_PER_IMAGE;
export const GENERATE_IMAGE_TIMEOUT_SECONDS_MAX =
  GENERATE_IMAGE_HARD_MAX_IMAGES * GENERATE_IMAGE_SECONDS_PER_IMAGE;
export const GENERATE_IMAGE_AUTO_MODEL = 'auto';

const QUALITY_OPTIONS = ['512px', '1K', '2K', '4K'] as const;

export interface GenerateImageToolPlan {
  toolCallId: string;
  prompt: string;
  count: number;
  quality: string;
  requestedModel?: string;
  imageIds: string[];
  /** What the call asked for and will not get, for the model to pass on. */
  notes: string[];
}

export interface CreateGenerateImageToolPlanInput {
  toolCallId: string;
  parameters: Record<string, unknown>;
  imageIds?: string[];
}

interface GenerateImageToolCompletedOutcome {
  type: 'completed';
  imageId: string;
  prompt: string;
  imageUrl: string;
  modelName: string;
  generationTime: string;
  createdAt: number;
  /** The quality the image was made at: the planned one, or what the model offers instead. */
  quality: string;
}

interface GenerateImageToolFailedOutcome {
  type: 'failed';
  imageId: string;
  prompt: string;
  error: string;
  /** Set only for a closed reason a UI can localize; see `image-interruption`. */
  errorCode?: ImageGenerationErrorCode;
  modelName?: string;
  generationTime?: string;
  createdAt: number;
}

export type GenerateImageToolOutcome =
  GenerateImageToolCompletedOutcome | GenerateImageToolFailedOutcome;

export interface GenerateImageToolResult {
  images: Array<{
    imageId: string;
    imageUrl: string;
    modelName: string;
    generationTime: string;
  }>;
  errors?: Array<{
    imageId: string;
    error: string;
    modelName?: string;
    generationTime?: string;
  }>;
  count: number;
  /** Set when only some images were made, so the model neither calls it done nor pays for all again. */
  message?: string;
  /** Requested settings that were dropped or changed; absent when there were none. */
  notes?: string[];
}

interface GenerateImageToolSettings {
  defaultQuality: string;
  maxImagesPerCall: number;
  defaultModel: string;
  letAiDecideQuality: boolean;
}

const definition = buildDefinition(normalizeGenerateImageToolSettings({}));

export function buildGenerateImageToolDefinition(settings: EffectiveToolSettings): ToolDefinition {
  return buildDefinition(normalizeGenerateImageToolSettings(settings.parameters));
}

export function createGenerateImageToolPlan(
  args: Record<string, unknown>,
  input: CreateGenerateImageToolPlanInput
): GenerateImageToolPlan {
  const settings = normalizeGenerateImageToolSettings(input.parameters);
  const prompt = getRequiredString(args.prompt, 'prompt');
  const requestedCount = getRequestedImageCount(args.count);
  const count = Math.min(requestedCount, settings.maxImagesPerCall);
  const quality = getImageQuality(
    settings.letAiDecideQuality ? args.quality : undefined,
    settings.defaultQuality
  );
  const model = getOptionalString(args.model, 'model') ?? settings.defaultModel;
  const imageIds = buildImageIds(count, input.imageIds);
  const notes: string[] = [];
  if (requestedCount > count) {
    notes.push(
      `${requestedCount} images were requested, but one call makes at most ${count} (a setting of the user).`
    );
  }
  if (typeof args.quality === 'string' && args.quality.trim() && args.quality.trim() !== quality) {
    notes.push(
      `The requested quality "${args.quality}" was not used: the user's settings fix it at "${quality}".`
    );
  }

  return {
    toolCallId: input.toolCallId,
    prompt,
    count,
    quality,
    requestedModel: model === GENERATE_IMAGE_AUTO_MODEL ? undefined : model,
    imageIds,
    notes,
  };
}

export async function* generateImagesForToolPlan(
  plan: GenerateImageToolPlan,
  context: { userId: string; signal?: AbortSignal }
): AsyncGenerator<GenerateImageToolOutcome> {
  let modelName: string | undefined;
  let systemPrompt: string | undefined;
  let providerGenerateImage:
    ((request: ImageGenerationRequest) => Promise<ImageGenerationResult>) | undefined;

  try {
    const resolvedModel = await resolveModel({
      requestedModel: plan.requestedModel,
      userId: context.userId,
      type: 'image',
    });
    modelName = resolvedModel.modelId;
    const provider = getProvider(resolvedModel.providerType);
    if (!provider.generateImage) {
      throw new Error('The resolved provider does not support image generation.');
    }
    await warmProviderForRequest(provider.providerType, {
      userId: context.userId,
      modelName,
    });
    const { promptSettings } = await getSavedAppSettings(getDb(), context.userId);
    systemPrompt = promptSettings.imageSystemPrompt.trim() || undefined;
    providerGenerateImage = async (request) => {
      if (!provider.generateImage) {
        throw new Error('The resolved provider does not support image generation.');
      }

      const result = await provider.generateImage(request);
      recordProviderTurn({
        userId: context.userId,
        provider: provider.providerType,
        kind: 'image',
      });
      return result;
    };
  } catch (error) {
    yield* failEveryPlannedImage(plan, error, modelName);
    return;
  }

  for (const [index, imageId] of plan.imageIds.entries()) {
    if (context.signal?.aborted) {
      // A deadline, unlike a Stop, is something this call reports itself: the
      // caller's abandon step words every unreached image as "interrupted".
      const deadline = findTimeoutReason(context.signal);
      if (deadline) {
        yield* failImagesWithMessage(plan, plan.imageIds.slice(index), deadline.message, modelName);
      }
      return;
    }

    const startedAt = Date.now();
    try {
      const { imageUrl, usedImageSize = plan.quality } = await rejectAtDeadline(
        providerGenerateImage({
          userId: context.userId,
          prompt: plan.prompt,
          ...(systemPrompt ? { systemPrompt } : {}),
          imageSize: plan.quality,
          modelName,
          signal: context.signal,
        }),
        context.signal
      );

      yield {
        type: 'completed',
        imageId,
        prompt: plan.prompt,
        imageUrl,
        modelName,
        generationTime: formatDurationSince(startedAt),
        createdAt: Date.now(),
        quality: usedImageSize,
      };
    } catch (error) {
      // Now that the signal reaches the provider, this catch also runs for a
      // user Stop, and the SDK's own words are not product copy: OpenAI throws
      // `APIUserAbortError` ('Request was aborted.'), fetch throws 'The
      // operation was aborted.' — neither is localizable, and both would sit
      // next to the interrupted copy the unreached images of the *same* Stop
      // get from `abandonUnreachedImages`. The signal, not the error's shape,
      // is what names the cause: `error.name === 'AbortError'` misses
      // `APIUserAbortError`, and a provider that swallows the signal and
      // throws something else is still a turn the user stopped.
      //
      // An expired deadline is the exception: nobody stopped anything, so the
      // card says the call timed out instead of claiming an interruption.
      const deadline = findTimeoutReason(context.signal);
      const interrupted = context.signal?.aborted === true && !deadline;
      yield {
        type: 'failed',
        imageId,
        prompt: plan.prompt,
        error: deadline?.message ?? (interrupted ? IMAGE_ABANDONED_ERROR : errorToMessage(error)),
        ...(interrupted ? { errorCode: IMAGE_ABANDONED_ERROR_CODE } : {}),
        modelName,
        generationTime: formatDurationSince(startedAt),
        createdAt: Date.now(),
      };
    }
  }
}

export function summarizeGenerateImageToolResult(
  plan: Pick<GenerateImageToolPlan, 'quality' | 'notes'>,
  outcomes: GenerateImageToolOutcome[]
): GenerateImageToolResult {
  const notes = [...plan.notes];
  const otherQuality = outcomes.find(
    (outcome): outcome is GenerateImageToolCompletedOutcome =>
      outcome.type === 'completed' && outcome.quality !== plan.quality
  );
  if (otherQuality) {
    notes.push(
      `Made at quality "${otherQuality.quality}", not "${plan.quality}": ` +
        `"${otherQuality.modelName}" is not offered at "${plan.quality}" here.`
    );
  }
  const images = outcomes
    .filter((outcome): outcome is GenerateImageToolCompletedOutcome => outcome.type === 'completed')
    .map((outcome) => ({
      imageId: outcome.imageId,
      imageUrl: outcome.imageUrl,
      modelName: outcome.modelName,
      generationTime: outcome.generationTime,
    }));
  const errors = outcomes
    .filter((outcome): outcome is GenerateImageToolFailedOutcome => outcome.type === 'failed')
    .map((outcome) => ({
      imageId: outcome.imageId,
      error: outcome.error,
      modelName: outcome.modelName,
      generationTime: outcome.generationTime,
    }));

  return {
    images,
    ...(errors.length > 0 ? { errors } : {}),
    count: images.length,
    ...(images.length > 0 && errors.length > 0
      ? {
          message:
            `Made ${images.length} of ${outcomes.length} images; ${errors.length} failed. ` +
            'The finished images are kept and shown to the user. Tell the user what is missing, ' +
            `and to try again ask only for the missing images (count: ${errors.length}).`,
        }
      : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/** True when any requested image is missing: such a call is a failed call, not a success. */
export function hasFailedImages(result: Pick<GenerateImageToolResult, 'errors'>): boolean {
  return (result.errors?.length ?? 0) > 0;
}

async function execute(
  args: Record<string, unknown>,
  context: ToolContext
): Promise<GenerateImageToolResult> {
  const plan = createGenerateImageToolPlan(args, {
    toolCallId: generateId(),
    parameters: context.parameters,
  });
  const outcomes: GenerateImageToolOutcome[] = [];

  for await (const outcome of generateImagesForToolPlan(plan, {
    userId: context.userId,
    signal: context.signal,
  })) {
    outcomes.push(outcome);
    if (outcome.type === 'completed') {
      const { type: _type, ...image } = outcome;
      context.onImageGenerated?.(image);
    }
  }

  return summarizeGenerateImageToolResult(plan, outcomes);
}

/** Registers this built-in tool. // Usage: register() */
export function register(): void {
  registerTool({
    definition,
    buildDefinition: buildGenerateImageToolDefinition,
    settings: {
      title: 'Image generation',
      description: 'Allows text models to generate images while answering in chat.',
      category: 'image',
      enabledByDefault: true,
      canDisable: true,
      // Each run is a paid provider call that adds images.
      retrySafety: 'confirmation_required',
      defaultParameters: {
        defaultQuality: GENERATE_IMAGE_DEFAULT_QUALITY,
        maxImagesPerCall: GENERATE_IMAGE_DEFAULT_MAX_IMAGES,
        defaultModel: GENERATE_IMAGE_AUTO_MODEL,
        letAiDecideQuality: false,
        timeoutSeconds: GENERATE_IMAGE_TIMEOUT_SECONDS_DEFAULT,
      },
      parameterDescriptors: [
        buildToolExecutionTimeoutDescriptor({
          defaultSeconds: GENERATE_IMAGE_TIMEOUT_SECONDS_DEFAULT,
          maxSeconds: GENERATE_IMAGE_TIMEOUT_SECONDS_MAX,
          description:
            'Maximum time for one call. Its images are made one after another and share this time.',
        }),
        {
          name: 'letAiDecideQuality',
          label: 'Let AI decide quality',
          description: 'When enabled, the AI can choose different image sizes per request.',
          type: 'boolean',
          required: true,
          defaultValue: false,
        },
        {
          name: 'defaultQuality',
          label: 'Default image quality',
          description: 'Quality used when the model does not request one.',
          type: 'select',
          required: true,
          defaultValue: GENERATE_IMAGE_DEFAULT_QUALITY,
          options: QUALITY_OPTIONS.map((quality) => ({ value: quality, label: quality })),
        },
        {
          name: 'maxImagesPerCall',
          label: 'Maximum images per call',
          description: 'Upper limit for a single tool call, even if the model asks for more.',
          type: 'number',
          required: true,
          defaultValue: GENERATE_IMAGE_DEFAULT_MAX_IMAGES,
          min: 1,
          max: GENERATE_IMAGE_HARD_MAX_IMAGES,
        },
        {
          name: 'defaultModel',
          label: 'Default image model',
          description: 'Use "auto" to select the first available image model.',
          type: 'string',
          required: true,
          defaultValue: GENERATE_IMAGE_AUTO_MODEL,
          modelType: 'image',
        },
      ],
    },
    execute,
  });
}

function buildDefinition({
  defaultQuality,
  letAiDecideQuality,
  maxImagesPerCall,
}: GenerateImageToolSettings): ToolDefinition {
  return {
    name: GENERATE_IMAGE_TOOL_NAME,
    description:
      'Generates images from a text prompt. Use this when the user asks to create, draw, render, visualize, or generate one or more images.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Detailed prompt describing the image to generate.',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: maxImagesPerCall,
          description:
            'Number of images to generate in this call. Omit or pass null to generate one.',
        },
        // Offered only when the user lets the model choose: otherwise it would be ignored.
        ...(letAiDecideQuality
          ? {
              quality: {
                type: 'string',
                enum: [...QUALITY_OPTIONS],
                description: `Quality preset. Omit or pass null to use the configured default of ${defaultQuality}.`,
              },
            }
          : {}),
        model: {
          type: 'string',
          description: 'Image-capable model ID. Omit or pass null to use the configured default.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  };
}

function normalizeGenerateImageToolSettings(
  parameters: Record<string, unknown>
): GenerateImageToolSettings {
  const defaultQuality = getImageQuality(undefined, parameters.defaultQuality);
  const maxImagesPerCall = getSettingsMaxImages(parameters.maxImagesPerCall);
  const defaultModel = getStringSetting(parameters.defaultModel) ?? GENERATE_IMAGE_AUTO_MODEL;
  const letAiDecideQuality = parameters.letAiDecideQuality === true;

  return { defaultQuality, maxImagesPerCall, defaultModel, letAiDecideQuality };
}

function getRequestedImageCount(value: unknown): number {
  if (value === undefined || value === null) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ToolArgumentError('Field "count" must be an integer.');
  }
  if (value < 1) throw new ToolArgumentError('Field "count" must be at least 1.');
  return value;
}

function getSettingsMaxImages(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return GENERATE_IMAGE_DEFAULT_MAX_IMAGES;
  }
  return Math.min(Math.max(value, 1), GENERATE_IMAGE_HARD_MAX_IMAGES);
}

/**
 * Resolves the quality preset. `argValue` is model output and is rejected when
 * malformed; `settingValue` is stored configuration and falls back instead.
 */
function getImageQuality(argValue: unknown, settingValue: unknown): string {
  const requested = getOptionalString(argValue, 'quality');
  if (requested !== undefined) {
    if (!isQualityOption(requested)) {
      throw new ToolArgumentError(`Unsupported image quality: "${requested}".`);
    }
    return requested;
  }

  // A stored preset that no longer names a supported quality — one renamed or
  // dropped from QUALITY_OPTIONS since it was saved — degrades to the default.
  // Throwing here would fail every turn, not just this call: the settings
  // normalizer also runs from `buildGenerateImageToolDefinition`, while the
  // turn's tool definitions are still being assembled.
  const stored = getStringSetting(settingValue);
  return stored !== undefined && isQualityOption(stored) ? stored : GENERATE_IMAGE_DEFAULT_QUALITY;
}

function buildImageIds(count: number, providedIds: string[] | undefined): string[] {
  return Array.from({ length: count }, (_, index) => providedIds?.[index] ?? generateId());
}

function isQualityOption(value: string): value is (typeof QUALITY_OPTIONS)[number] {
  return QUALITY_OPTIONS.includes(value as (typeof QUALITY_OPTIONS)[number]);
}

/** The deadline error a {@link startToolTimeout} signal aborted with, if that is why it aborted. */
function findTimeoutReason(
  signal: AbortSignal | undefined
): ToolExecutionTimedOutError | undefined {
  return signal?.aborted && signal.reason instanceof ToolExecutionTimedOutError
    ? signal.reason
    : undefined;
}

/**
 * Settles with the deadline error as soon as `signal` aborts because its
 * deadline passed, even when the provider never honors the signal. The signal
 * is still what cancels the request; this only keeps a provider that ignores it
 * from holding the call open past the limit, and drops its late result.
 *
 * A user Stop is deliberately not raced: an image a provider finishes after
 * the Stop is paid for and kept, and `generateImagesForToolPlan` has always
 * recorded it.
 */
function rejectAtDeadline<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const deadline = findTimeoutReason(signal);
      if (deadline) reject(deadline);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function* failEveryPlannedImage(
  plan: GenerateImageToolPlan,
  error: unknown,
  modelName: string | undefined
): Generator<GenerateImageToolFailedOutcome> {
  yield* failImagesWithMessage(plan, plan.imageIds, errorToMessage(error), modelName);
}

function* failImagesWithMessage(
  plan: GenerateImageToolPlan,
  imageIds: readonly string[],
  message: string,
  modelName: string | undefined
): Generator<GenerateImageToolFailedOutcome> {
  for (const imageId of imageIds) {
    yield {
      type: 'failed',
      imageId,
      prompt: plan.prompt,
      error: message,
      modelName,
      createdAt: Date.now(),
    };
  }
}

function formatDurationSince(startedAt: number): string {
  return `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? describeTurnFailure(error).message : 'Image generation failed';
}
