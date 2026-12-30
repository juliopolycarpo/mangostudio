import type { ChatAttachment, ChatRunnerConfiguration } from '@mangostudio/shared/chat';
import type { InteractionMode, MessagePart } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { publishChatListInvalidation } from '../../../services/realtime/chat-list-invalidation';
import { linkAttachmentsToMessage } from '../../attachments/infrastructure/attachment-repository';
import { insertGeneratedImageArtifact } from '../../generated-images/infrastructure/generated-image-repository';
import {
  type CreateMessageData,
  insertMessage,
} from '../../messages/infrastructure/message-repository';
import { saveProviderCursor } from '../../messages/infrastructure/provider-cursor';

const logger = createDiagnosticLogger('conversation-persistence');

type RunnerKind = ChatRunnerConfiguration['kind'];

// Keep the kind check in the same SQLite transaction as the first message.
// A concurrent kind change must either commit first or see the new transcript.
async function assertCurrentRunnerKind(
  chatId: string,
  userId: string,
  expected: RunnerKind,
  db: Kysely<Database>
): Promise<void> {
  const chat = await db
    .selectFrom('chats')
    .select('runnerKind')
    .where('id', '=', chatId)
    .where('userId', '=', userId)
    .executeTakeFirst();
  if (chat?.runnerKind !== expected) {
    throw new Error(
      `Expected chat ${chatId} runner kind ${expected}, received ${chat?.runnerKind ?? 'missing chat'}.`
    );
  }
}

export interface PersistUserMessageInput {
  id: string;
  userId?: string;
  admittedRunnerKind?: RunnerKind;
  chatId: string;
  text: string;
  /** The prompt the model receives when `text` is a slash command; see `expandedText`. */
  expandedPrompt?: string;
  attachmentIds?: string[];
  timestamp: number;
}

/** The expansion worth storing: only a prompt that differs from what was typed. */
function expandedTextFor(typed: string, expanded: string | undefined): string | undefined {
  return expanded !== undefined && expanded !== typed ? expanded : undefined;
}

/** Stores the prompt and returns its files and the time it sorts under. */
export async function persistUserMessage(
  input: PersistUserMessageInput,
  db: Kysely<Database>
): Promise<{ attachments: ChatAttachment[]; timestamp: number }> {
  const message: CreateMessageData = {
    id: input.id,
    chatId: input.chatId,
    role: 'user',
    text: input.text,
    expandedText: expandedTextFor(input.text, input.expandedPrompt),
    timestamp: input.timestamp,
    isGenerating: false,
    interactionMode: 'chat',
  };
  const attachmentIds = input.attachmentIds ?? [];

  if (attachmentIds.length === 0 && !input.admittedRunnerKind) {
    return { attachments: [], timestamp: await insertMessage(message, db) };
  }

  if (!input.userId) {
    throw new Error('userId is required to bind a runner or attach files to a user message.');
  }
  const userId = input.userId;

  return db.transaction().execute(async (trx) => {
    if (input.admittedRunnerKind) {
      await assertCurrentRunnerKind(input.chatId, userId, input.admittedRunnerKind, trx);
    }
    const timestamp = await insertMessage(message, trx);
    if (attachmentIds.length === 0) return { attachments: [], timestamp };
    const attachments = await linkAttachmentsToMessage(
      {
        attachmentIds,
        userId,
        chatId: input.chatId,
        messageId: input.id,
        updatedAt: input.timestamp,
      },
      trx
    );
    return { attachments, timestamp };
  });
}

export interface PersistTextTurnStartInput {
  userId: string;
  admittedRunnerKind?: RunnerKind;
  userMessageId: string;
  assistantMessageId: string;
  chatId: string;
  displayPrompt: string;
  /** The prompt later turns replay when it differs from `displayPrompt`; see `expandedText`. */
  replayPrompt?: string;
  attachmentIds?: string[];
  timestamp: number;
  interactionMode: Exclude<InteractionMode, 'image'>;
  modelName: string;
  assistantParts: MessagePart[];
}

/**
 * Inserts the user message and durable assistant placeholder atomically, then tells every
 * tab of the user, so one that did not send the message shows the question and that the
 * chat is answering. Pass a connection, not an open transaction: the frame must not outrun
 * the commit.
 */
export async function persistTextTurnStart(
  input: PersistTextTurnStartInput,
  db: Kysely<Database>
): Promise<ChatAttachment[]> {
  const attachments = await insertTextTurnStart(input, db);
  publishChatListInvalidation(input.userId);
  return attachments;
}

function insertTextTurnStart(
  input: PersistTextTurnStartInput,
  db: Kysely<Database>
): Promise<ChatAttachment[]> {
  return db.transaction().execute(async (trx) => {
    if (input.admittedRunnerKind) {
      await assertCurrentRunnerKind(input.chatId, input.userId, input.admittedRunnerKind, trx);
    }
    const askedAt = await insertMessage(
      {
        id: input.userMessageId,
        chatId: input.chatId,
        role: 'user',
        text: input.displayPrompt,
        expandedText: expandedTextFor(input.displayPrompt, input.replayPrompt),
        timestamp: input.timestamp,
        isGenerating: false,
        interactionMode: input.interactionMode,
      },
      trx
    );

    const attachmentIds = input.attachmentIds ?? [];
    const attachments =
      attachmentIds.length > 0
        ? await linkAttachmentsToMessage(
            {
              attachmentIds,
              userId: input.userId,
              chatId: input.chatId,
              messageId: input.userMessageId,
              updatedAt: input.timestamp,
            },
            trx
          )
        : [];

    await insertMessage(
      {
        id: input.assistantMessageId,
        chatId: input.chatId,
        role: 'ai',
        text: '',
        timestamp: askedAt + 1,
        isGenerating: true,
        modelName: input.modelName,
        interactionMode: input.interactionMode,
        parts: JSON.stringify(input.assistantParts),
      },
      trx
    );

    return attachments;
  });
}

export interface PersistAiResponseInput {
  id: string;
  chatId: string;
  text: string;
  parts?: MessagePart[] | null;
  providerState?: string | null;
  timestamp: number;
  generationTime: string;
  modelName: string;
}

export interface PersistedGeneratedImageInput {
  id: string;
  prompt: string;
  imageUrl: string;
  createdAt: number;
  toolCallId?: string | null;
  modelName?: string | null;
  generationTime?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Stores a finished reply and returns the time it sorts under. */
export function persistAiResponse(
  input: PersistAiResponseInput,
  db: Kysely<Database>,
  options: Parameters<typeof insertMessage>[2] = {}
): Promise<number> {
  return insertMessage(
    {
      id: input.id,
      chatId: input.chatId,
      role: 'ai',
      text: input.text,
      parts: input.parts && input.parts.length > 0 ? JSON.stringify(input.parts) : null,
      providerState: input.providerState ?? null,
      timestamp: input.timestamp,
      isGenerating: false,
      generationTime: input.generationTime,
      modelName: input.modelName,
      interactionMode: 'chat',
    },
    db,
    options
  );
}

export interface FinalizeCheckpointedAiResponseInput {
  id: string;
  userId: string;
  chatId: string;
  text: string;
  parts: MessagePart[];
  providerState?: string | null;
  /** The cursor the chat's next turn continues from; only a turn that finished has one. */
  providerCursor?: string | null;
  generationTime: string;
  modelName: string;
  generatedImages?: PersistedGeneratedImageInput[];
}

/**
 * Finalizes the existing assistant placeholder and its image artifacts in one
 * transaction. The `isGenerating` guard makes the first terminal writer win.
 */
export function finalizeCheckpointedAiResponse(
  input: FinalizeCheckpointedAiResponseInput,
  db: Kysely<Database>
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const result = await trx
      .updateTable('messages')
      .set({
        text: input.text,
        parts: JSON.stringify(input.parts),
        providerState: input.providerState ?? null,
        isGenerating: 0,
        generationTime: input.generationTime,
        modelName: input.modelName,
      })
      .where('id', '=', input.id)
      .where('isGenerating', '=', 1)
      .executeTakeFirst();

    if (result.numUpdatedRows === 0n) return false;

    await insertGeneratedImageArtifacts(
      {
        userId: input.userId,
        chatId: input.chatId,
        messageId: input.id,
        images: input.generatedImages ?? [],
      },
      trx
    );
    if (input.providerCursor) {
      await saveProviderCursor(
        { chatId: input.chatId, messageId: input.id, cursor: input.providerCursor },
        trx
      );
    }

    return true;
  });
}

/**
 * The one statement that moves `chats.updatedAt`, and never backwards: a late
 * writer holding an older timestamp must not push a chat back down the list.
 * Not exported — callers go through {@link updateChatAfterTurn}, or through
 * {@link persistImageTurn}, which must write inside its own transaction.
 */
async function writeChatUpdatedAt(
  chatId: string,
  timestamp: number,
  db: Kysely<Database>
): Promise<void> {
  await db
    .updateTable('chats')
    .set({ updatedAt: timestamp })
    .where('id', '=', chatId)
    .where('updatedAt', '<=', timestamp)
    .execute();
}

/**
 * Move a chat up in recent activity and tell every tab of `userId` that the chat
 * list is stale. This is where the invariant lives: whoever moves
 * `chats.updatedAt` announces it here, so a new writer cannot forget the signal
 * (`chat-list-signal-boundary.test.ts` rejects one that writes the column
 * itself). The frame goes out after the write returns, once, and also when the
 * `updatedAt` guard matched no row: a chat deleted mid-turn is still a stale row
 * in every other tab.
 *
 * Pass a connection, not an open transaction: the frame must not outrun the commit.
 *
 * Use `{ bestEffort: true }` once a keyed turn's verdict is durable, so a recency
 * write failure cannot replace that verdict. The frame still goes out when the
 * failure is swallowed, because the verdict's transcript is committed and tabs
 * reconcile on it; a failure that rethrows announces nothing.
 *
 * @example await updateChatAfterTurn(chatId, userId, finishedAt, db, { bestEffort: true });
 */
export async function updateChatAfterTurn(
  chatId: string,
  userId: string,
  aiTimestamp: number,
  db: Kysely<Database>,
  { bestEffort = false } = {}
): Promise<void> {
  try {
    await writeChatUpdatedAt(chatId, aiTimestamp, db);
  } catch (error) {
    if (!bestEffort) throw error;
    logger.warn('chat_recency_update_failed', { chatId, error: String(error) });
  }
  // Also after a swallowed failure: the turn's transcript is already committed,
  // and a tab waiting on this frame to settle a mid-unwind row would otherwise
  // keep showing it as working.
  publishChatListInvalidation(userId);
}

export interface PersistImageMessageInput {
  userId: string;
  userMsgId: string;
  aiMsgId: string;
  chatId: string;
  prompt: string;
  referenceImageUrl?: string | null;
  generatedImages: Array<{
    id: string;
    imageUrl: string;
    generationTime: string;
    modelName: string;
    createdAt: number;
    toolCallId?: string | null;
    metadata?: Record<string, unknown> | null;
  }>;
  styleParams?: string[];
  userTimestamp: number;
  aiTimestamp: number;
}

/** Stores both sides of an image turn and returns the times they sort under. */
export async function persistImageTurn(
  input: PersistImageMessageInput,
  db: Kysely<Database>
): Promise<{ userTimestamp: number; aiTimestamp: number }> {
  const stored = await db.transaction().execute(async (trx) => {
    const userTimestamp = await insertMessage(
      {
        id: input.userMsgId,
        chatId: input.chatId,
        role: 'user',
        text: input.prompt,
        referenceImage: input.referenceImageUrl ?? null,
        timestamp: input.userTimestamp,
        isGenerating: false,
        interactionMode: 'image',
      },
      trx
    );

    const aiTimestamp = await insertMessage(
      {
        id: input.aiMsgId,
        chatId: input.chatId,
        role: 'ai',
        text: '',
        imageUrl: input.generatedImages[0]?.imageUrl ?? null,
        timestamp: input.aiTimestamp,
        isGenerating: false,
        generationTime: input.generatedImages[0]?.generationTime ?? null,
        modelName: input.generatedImages[0]?.modelName ?? null,
        styleParams: input.styleParams,
        interactionMode: 'image',
      },
      trx
    );

    await insertGeneratedImageArtifacts(
      {
        userId: input.userId,
        chatId: input.chatId,
        messageId: input.aiMsgId,
        images: input.generatedImages.map((image) => ({ ...image, prompt: input.prompt })),
      },
      trx
    );

    await writeChatUpdatedAt(input.chatId, aiTimestamp, trx);
    return { userTimestamp, aiTimestamp };
  });
  // After the commit, not beside the write: a frame sent from inside the
  // transaction could reach a tab whose refetch still reads the old ordering,
  // and a rolled-back turn would announce a move that never happened.
  publishChatListInvalidation(input.userId);
  return stored;
}

/**
 * Lists the finished images of a message whose turn never reached its final write,
 * as after a crash. Their own creation times are lost, so they get the message's.
 * Pass the transaction that settles the message.
 *
 * // Usage: await recordRecoveredImages({ messageId, parts }, trx);
 */
export async function recordRecoveredImages(
  { messageId, parts }: { messageId: string; parts: readonly MessagePart[] },
  trx: Kysely<Database>
): Promise<void> {
  const images = parts.flatMap((part) =>
    // The parts come from storage: one without these values has no valid gallery row.
    part.type === 'generated_image' &&
    part.status === 'completed' &&
    part.imageId &&
    part.imageUrl &&
    typeof part.prompt === 'string'
      ? [{ ...part, id: part.imageId, imageUrl: part.imageUrl }]
      : []
  );
  if (images.length === 0) return;
  const message = await trx
    .selectFrom('messages')
    .innerJoin('chats', 'chats.id', 'messages.chatId')
    .select(['messages.chatId', 'messages.timestamp', 'chats.userId'])
    .where('messages.id', '=', messageId)
    .executeTakeFirst();
  if (!message?.userId) return;
  const { userId, chatId, timestamp: createdAt } = message;
  await insertGeneratedImageArtifacts(
    { userId, chatId, messageId, images: images.map((image) => ({ ...image, createdAt })) },
    trx
  );
}

/** Records a message's images. Pass the transaction that writes the message. */
async function insertGeneratedImageArtifacts(
  input: {
    userId: string;
    chatId: string;
    messageId: string;
    images: readonly PersistedGeneratedImageInput[];
  },
  trx: Kysely<Database>
): Promise<void> {
  const { userId, chatId, messageId } = input;
  for (const image of input.images) {
    await insertGeneratedImageArtifact(
      {
        id: image.id,
        userId,
        chatId,
        messageId,
        prompt: image.prompt,
        imageUrl: image.imageUrl,
        createdAt: image.createdAt,
        toolCallId: image.toolCallId ?? null,
        modelName: image.modelName ?? null,
        generationTime: image.generationTime ?? null,
        metadata: image.metadata ?? null,
      },
      trx
    );
  }
}
