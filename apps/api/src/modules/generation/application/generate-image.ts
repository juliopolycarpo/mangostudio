import type { GeneratedImageArtifact } from '@mangostudio/shared/chat';
import type { PromptSettings } from '@mangostudio/shared/prompt-rules';
import type { Kysely } from 'kysely';

import { runDurably } from '../../../db/durability';
import type { Database } from '../../../db/types';
import { recordProviderTurn } from '../../../services/providers/core/provider-observability';
import { warmProviderForRequest } from '../../../services/providers/core/provider-readiness';
import { getProviderForResolvedModel } from '../../../services/providers/core/resolved-model-provider';
import { generateId } from '../../../utils/id';
import { assertChatOwnership } from '../../chats/domain/chat-ownership';
import { chatHasUserMessage } from '../../messages/infrastructure/message-repository';
import { composePrompt } from '../../prompt-rules/application/prompt-composer';
import { persistImageTurn } from '../infrastructure/conversation-persistence';
import { loadReferenceImage } from './reference-image';
import { runTrackedReply } from './reply-shutdown';
import { resolveModel } from './resolve-model';
import { ProviderReplyError } from './turn-failure';

export interface GenerateImageInput {
  chatId: string;
  userId: string;
  prompt: string;
  model?: string;
  systemPrompt?: string;
  promptSettings?: PromptSettings;
  referenceImageUrl?: string;
  imageQuality?: string;
}

export interface GenerateImageResult {
  userMessage: {
    id: string;
    chatId: string;
    role: 'user';
    text: string;
    referenceImage?: string;
    timestamp: number;
    isGenerating: boolean;
  };
  aiMessage: {
    id: string;
    chatId: string;
    role: 'ai';
    text: string;
    imageUrl: string;
    generatedImages: GeneratedImageArtifact[];
    timestamp: number;
    isGenerating: boolean;
    generationTime: string;
    modelName: string;
    styleParams: string[];
  };
}

export class ImageProviderNotSupportedError extends Error {
  constructor() {
    super('This provider does not support image generation.');
    this.name = 'ImageProviderNotSupportedError';
  }
}

export function generateImage(
  input: GenerateImageInput,
  db: Kysely<Database>
): Promise<GenerateImageResult> {
  return runTrackedReply(input.userId, undefined, (signal) => writeImageReply(input, signal, db));
}

async function writeImageReply(
  input: GenerateImageInput,
  signal: AbortSignal,
  db: Kysely<Database>
): Promise<GenerateImageResult> {
  await assertChatOwnership(input.chatId, input.userId, db);

  const { modelId, providerType } = await resolveModel({
    requestedModel: input.model,
    userId: input.userId,
    type: 'image',
  });

  const provider = await getProviderForResolvedModel({ modelId, providerType }, input.userId);
  if (!provider.generateImage) {
    throw new ImageProviderNotSupportedError();
  }
  const referenceImage = input.referenceImageUrl
    ? await loadReferenceImage({ url: input.referenceImageUrl, userId: input.userId, provider }, db)
    : undefined;
  const warmupPromise = warmProviderForRequest(provider.providerType, {
    userId: input.userId,
    modelName: modelId,
  });

  const now = Date.now();
  const userMsgId = generateId();
  const aiMsgId = generateId();
  const startTime = Date.now();

  const isFirstTurn = !(await chatHasUserMessage(input.chatId, db));

  const composition = composePrompt({
    settings: input.promptSettings,
    baseSystemPrompt: input.systemPrompt ?? '',
    visiblePrompt: input.prompt,
    isFirstTurn,
  });

  await warmupPromise;
  const imageSize = input.imageQuality ?? '1K';
  const { imageUrl, usedImageSize = imageSize } = await provider
    .generateImage({
      userId: input.userId,
      prompt: composition.effectivePrompt,
      systemPrompt: composition.effectiveSystemPrompt || undefined,
      referenceImage,
      imageSize,
      modelName: modelId,
      signal,
    })
    .catch((error: unknown) => {
      throw new ProviderReplyError(error);
    });

  recordProviderTurn({ userId: input.userId, provider: provider.providerType, kind: 'image' });

  const generationTime = `${((Date.now() - startTime) / 1000).toFixed(1)}s`;
  const styleParams = [usedImageSize];
  const aiTimestamp = Date.now();
  const generatedImages: GeneratedImageArtifact[] = [
    {
      id: generateId(),
      chatId: input.chatId,
      messageId: aiMsgId,
      prompt: input.prompt,
      imageUrl,
      createdAt: aiTimestamp,
      modelName: modelId,
      generationTime,
    },
  ];

  // Nothing is recorded before the provider call above, so this commit is the
  // only record of a generation that was already paid for: durable, or a power
  // loss leaves the user with no image and a retry that is charged again.
  await runDurably(db, 'image_turn', (conn) =>
    persistImageTurn(
      {
        userId: input.userId,
        userMsgId,
        aiMsgId,
        chatId: input.chatId,
        prompt: input.prompt,
        referenceImageUrl: input.referenceImageUrl,
        generatedImages: generatedImages.map((generatedImage) => ({
          id: generatedImage.id,
          imageUrl: generatedImage.imageUrl,
          generationTime: generatedImage.generationTime ?? generationTime,
          modelName: generatedImage.modelName ?? modelId,
          createdAt: generatedImage.createdAt,
        })),
        styleParams,
        userTimestamp: now,
        aiTimestamp,
      },
      conn
    )
  );
  // `persistImageTurn` announces the move itself, after its transaction commits.
  // No feed row: the timeline tracks turns a runner executed, and an image
  // generation is not one of those yet.

  return {
    userMessage: {
      id: userMsgId,
      chatId: input.chatId,
      role: 'user',
      text: input.prompt,
      referenceImage: input.referenceImageUrl,
      timestamp: now,
      isGenerating: false,
    },
    aiMessage: {
      id: aiMsgId,
      chatId: input.chatId,
      role: 'ai',
      text: '',
      imageUrl,
      generatedImages,
      timestamp: aiTimestamp,
      isGenerating: false,
      generationTime,
      modelName: modelId,
      styleParams,
    },
  };
}
