import type { ChatAttachment, ChatRunnerConfiguration } from '@mangostudio/shared/chat';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { generateTextWithIdleDeadline } from '../../../services/providers/core/generate-text-with-idle-deadline';
import { GenerationDeadlineError } from '../../../services/providers/core/generation-deadline';
import { warmProviderForRequest } from '../../../services/providers/core/provider-readiness';
import { buildGenerationConfig } from '../../../services/providers/core/provider-settings-policy';
import { getProviderForResolvedModel } from '../../../services/providers/core/resolved-model-provider';
import { generateId } from '../../../utils/id';
import { resolveProviderRuntimeAttachments } from '../../attachments/application/runtime-attachment-resolver';
import { assertChatAttachmentIdsAvailable } from '../../attachments/infrastructure/attachment-repository';
import { recordTurnCompletedActivity } from '../../chats/application/record-turn-activity';
import { getOwnedChatOrThrow } from '../../chats/domain/chat-ownership';
import type { OwnedChatRecord } from '../../chats/infrastructure/chat-repository';
import { expandNativeSlashCommand } from '../../library/application/native-command-expansion';
import { loadHistory } from '../../messages/infrastructure/message-repository';
import { getProviderSettings } from '../../provider-settings/infrastructure/provider-settings-repository';
import {
  persistAiResponse,
  persistUserMessage,
  updateChatAfterTurn,
} from '../infrastructure/conversation-persistence';
import { persistFailedTextTurn } from './persist-failed-text-turn';
import { runTrackedReply } from './reply-shutdown';
import { resolveModel } from './resolve-model';
import { resolveRunnerAgentProfile } from './resolve-runner-agent';
import { selectTurnModel } from './select-turn-model';
import { assertTextTurnHasContent, normalizeTextTurnAttachmentIds } from './text-turn-content';
import { ProviderReplyError } from './turn-failure';

export class UnsupportedChatRunnerError extends Error {
  constructor(chatId: string) {
    super(
      `Chat ${chatId} is configured with a runner that POST /api/respond does not support. Use /api/respond/stream instead.`
    );
    this.name = 'UnsupportedChatRunnerError';
  }
}

function assertDirectTextRunner(chatId: string, runner: ChatRunnerConfiguration): void {
  if (runner.kind !== 'mangostudio' || runner.agentId !== 'default') {
    throw new UnsupportedChatRunnerError(chatId);
  }
}

export interface SendTextMessageInput {
  chatId: string;
  userId: string;
  /** The owned chat binding recorded by a keyed admission. */
  admittedChat?: OwnedChatRecord;
  prompt: string;
  attachmentIds?: string[];
  model?: string;
  systemPrompt?: string;
  /** Aborts the vendor call, e.g. when the HTTP client disconnects. */
  signal?: AbortSignal;
}

export interface SendTextMessageResult {
  userMessage: {
    id: string;
    chatId: string;
    role: 'user';
    text: string;
    timestamp: number;
    isGenerating: boolean;
    interactionMode: 'chat';
    attachments?: ChatAttachment[];
  };
  aiMessage: {
    id: string;
    chatId: string;
    role: 'ai';
    text: string;
    timestamp: number;
    isGenerating: boolean;
    generationTime: string;
    modelName: string;
    interactionMode: 'chat';
  };
}

export function sendTextMessage(
  input: SendTextMessageInput,
  db: Kysely<Database>
): Promise<SendTextMessageResult> {
  return runTrackedReply(input.userId, input.signal, (signal) =>
    writeTextReply({ ...input, signal }, db)
  );
}

async function writeTextReply(
  input: SendTextMessageInput,
  db: Kysely<Database>
): Promise<SendTextMessageResult> {
  const chat = input.admittedChat ?? (await getOwnedChatOrThrow(input.chatId, input.userId, db));
  assertDirectTextRunner(input.chatId, chat.runner);
  const attachmentIds = normalizeTextTurnAttachmentIds(input.attachmentIds);
  assertTextTurnHasContent(input.prompt, attachmentIds);
  await assertChatAttachmentIdsAvailable(
    { attachmentIds, userId: input.userId, chatId: input.chatId },
    db
  );

  // This route runs no agent of its own, but the chat's agent still says which
  // model it uses, as on the streaming route.
  const { profile } = await resolveRunnerAgentProfile({
    db,
    userId: input.userId,
    runner: chat.runner,
  });
  const { modelId, capabilities, providerType } = await resolveModel({
    requestedModel: await selectTurnModel(
      { chat, chatId: input.chatId, requestedModel: input.model, agentModel: profile.model },
      db
    ),
    userId: input.userId,
    type: 'text',
    needsCapabilities: attachmentIds.length > 0,
  });
  const provider = await getProviderForResolvedModel({ modelId, providerType }, input.userId);
  const warmupPromise = warmProviderForRequest(provider.providerType, {
    userId: input.userId,
    modelName: modelId,
  });
  const providerSettings = await getProviderSettings(db, input.userId, provider.providerType);

  const now = Date.now();
  const userMsgId = generateId();
  // The model gets the expanded command; the stored message keeps what was
  // typed, with the expansion beside it so later turns replay what the model saw.
  const effectivePrompt = await expandNativeSlashCommand(db, input.userId, input.prompt);

  const attachments = await persistUserMessage(
    {
      id: userMsgId,
      userId: input.userId,
      admittedRunnerKind: input.admittedChat?.runner.kind,
      chatId: input.chatId,
      text: input.prompt,
      expandedPrompt: effectivePrompt,
      attachmentIds,
      timestamp: now,
    },
    db
  );

  // The prompt is saved, so a failure from here on must leave a reply the
  // transcript can show; the error still reaches the caller.
  let startTime: number;
  let result: Awaited<ReturnType<typeof generateTextWithIdleDeadline>>;
  try {
    const history = await loadHistory(input.chatId, { excludeId: userMsgId }, db);
    const runtimeAttachments = await resolveProviderRuntimeAttachments(
      {
        attachmentIds,
        userId: input.userId,
        chatId: input.chatId,
        messageId: userMsgId,
      },
      db
    );

    startTime = Date.now();
    await warmupPromise;
    // A reply may run for minutes, so it is bounded by its silence rather than by
    // a whole-response deadline, and a client that hangs up cancels the vendor call.
    result = await generateTextWithIdleDeadline(provider, {
      userId: input.userId,
      history,
      prompt: effectivePrompt,
      systemPrompt: input.systemPrompt,
      modelName: modelId,
      signal: input.signal,
      generationConfig: buildGenerationConfig(providerSettings),
      attachments: runtimeAttachments,
      modelCapabilities: capabilities,
    }).catch((error: unknown) => {
      // An abort is not the vendor's refusal, and a deadline has its own answer.
      if (input.signal?.aborted || error instanceof GenerationDeadlineError) throw error;
      throw new ProviderReplyError(error);
    });
  } catch (error) {
    await persistFailedTextTurn(
      {
        chatId: input.chatId,
        userId: input.userId,
        provider: provider.providerType,
        modelId,
        startTime: now,
        error,
        signal: input.signal,
      },
      db
    );
    throw error;
  }

  const generationTime = `${((Date.now() - startTime) / 1000).toFixed(1)}s`;
  const aiTimestamp = Date.now();
  const aiMsgId = generateId();

  await persistAiResponse(
    {
      id: aiMsgId,
      chatId: input.chatId,
      text: result.text,
      timestamp: aiTimestamp,
      generationTime,
      modelName: modelId,
    },
    db
  );

  await updateChatAfterTurn(input.chatId, input.userId, aiTimestamp, db, {
    bestEffort: Boolean(input.admittedChat),
  });
  // The same turn the streaming sibling records, on the runner that returns in
  // one response instead of a stream.
  void recordTurnCompletedActivity(input.userId, input.chatId, db);

  return {
    userMessage: {
      id: userMsgId,
      chatId: input.chatId,
      role: 'user',
      text: input.prompt,
      timestamp: now,
      isGenerating: false,
      interactionMode: 'chat',
      attachments: attachments.length > 0 ? attachments : undefined,
    },
    aiMessage: {
      id: aiMsgId,
      chatId: input.chatId,
      role: 'ai',
      text: result.text,
      timestamp: aiTimestamp,
      isGenerating: false,
      generationTime,
      modelName: modelId,
      interactionMode: 'chat',
    },
  };
}
