import type { ContextCompactionResponse, ContextInfo } from '@mangostudio/shared/chat';
import type { MessagePart, ProviderType } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import {
  buildPersistedContextSnapshot,
  computeContextSnapshot,
} from '../../../services/providers/core/context-policy';
import { generateTextWithIdleDeadline } from '../../../services/providers/core/generate-text-with-idle-deadline';
import { GenerationDeadlineError } from '../../../services/providers/core/generation-deadline';
import { getProviderForResolvedModel } from '../../../services/providers/core/resolved-model-provider';
import { generateId } from '../../../utils/id';
import { runTrackedReply } from '../../generation/application/reply-shutdown';
import { getChatTurnProvider, resolveModel } from '../../generation/application/resolve-model';
import { resolveRunnerAgentProfile } from '../../generation/application/resolve-runner-agent';
import { selectTurnModel } from '../../generation/application/select-turn-model';
import { ProviderReplyError } from '../../generation/application/turn-failure';
import {
  persistAiResponse,
  updateChatAfterTurn,
} from '../../generation/infrastructure/conversation-persistence';
import {
  findLastUsedTextModel,
  loadHistory,
  loadRichHistory,
} from '../../messages/infrastructure/message-repository';
import { ChatNotFoundError } from '../domain/chat-ownership';
import {
  type ChatRecord,
  createChat,
  getById,
  updateChat,
} from '../infrastructure/chat-repository';

const SUMMARY_SYSTEM_PROMPT =
  'Summarize the conversation for context compaction. Keep facts, goals, constraints, decisions, open questions, and the names of attached files. Be concise and faithful. Do not mention the act of summarizing.';

export class EmptyChatCompactionError extends Error {
  constructor(chatId: string) {
    super(`Chat "${chatId}" has no chat history to summarize.`);
    this.name = 'EmptyChatCompactionError';
  }
}

/**
 * Compaction rewrites a conversation MangoStudio owns. An external agent owns
 * its own: the vendor holds the context, decides what to keep and never hears
 * about a summary written here, so compacting would be meaningless to the
 * vendor and destructive to the transcript the user is reading.
 */
export class ExternalChatCompactionUnsupportedError extends Error {
  constructor(chatId: string) {
    super(`Chat "${chatId}" is run by an external agent, which owns its own context.`);
    this.name = 'ExternalChatCompactionUnsupportedError';
  }
}

/** A turn is still writing its answer, which a summary made now would cut off. */
export class ChatTurnRunningCompactionError extends Error {
  constructor(chatId: string) {
    super(`Chat "${chatId}" has a turn running; compact it once the turn ends.`);
    this.name = 'ChatTurnRunningCompactionError';
  }
}

function assertCompactable(chat: ChatRecord): void {
  if (chat.runner.kind === 'external') throw new ExternalChatCompactionUnsupportedError(chat.id);
}

export interface CompactChatInput {
  chatId: string;
  userId: string;
  model?: string;
  /** Aborts the vendor call, e.g. when the HTTP client disconnects. */
  signal?: AbortSignal;
}

function buildSummaryParts(
  event: 'chat_compacted' | 'summary_handoff',
  summary: string
): MessagePart[] {
  return [
    { type: 'system_event', event },
    { type: 'text', text: summary },
  ];
}

function toContextInfo(snapshot: ReturnType<typeof buildPersistedContextSnapshot>): ContextInfo {
  return {
    estimatedInputTokens: snapshot.estimatedInputTokens,
    contextLimit: snapshot.contextLimit,
    estimatedUsageRatio: snapshot.estimatedUsageRatio,
    mode: snapshot.mode,
    severity: snapshot.severity,
  };
}

async function loadOwnedChat(
  chatId: string,
  userId: string,
  db: Kysely<Database>
): Promise<ChatRecord> {
  const chat = await getById(chatId, db);
  if (chat?.userId !== userId) throw new ChatNotFoundError(chatId);
  return chat;
}

/**
 * The time to store the summary under: that of the newest message there is now.
 * The history restarts at the summary, so it has to sort after what it covers
 * and before anything sent while it is written. Call it before the history is
 * read: a message stored in between is then summarized and kept, never lost.
 */
async function readCompactionBoundary(
  chatId: string,
  db: Kysely<Database>
): Promise<number | undefined> {
  const newest = await db
    .selectFrom('messages')
    .select((eb) => [eb.fn.max('timestamp').as('timestamp'), eb.fn.max('isGenerating').as('busy')])
    .where('chatId', '=', chatId)
    .executeTakeFirst();
  if (newest?.busy) throw new ChatTurnRunningCompactionError(chatId);
  return newest?.timestamp ?? undefined;
}

function formatSummaryPrompt(history: Awaited<ReturnType<typeof loadHistory>>): string {
  return history
    .map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.text}`)
    .join('\n\n');
}

async function generateSummary(params: {
  modelName: string;
  providerType?: ProviderType;
  userId: string;
  chatId: string;
  signal?: AbortSignal;
  db: Kysely<Database>;
}): Promise<string> {
  const history = await loadHistory(params.chatId, {}, params.db);
  if (history.length === 0) throw new EmptyChatCompactionError(params.chatId);

  const provider = await getProviderForResolvedModel(
    { modelId: params.modelName, providerType: params.providerType },
    params.userId
  );
  // A summary of a long chat can take minutes, so it is bounded by the vendor's
  // silence rather than by a whole-response deadline.
  const result = await runTrackedReply(params.userId, params.signal, (signal) =>
    generateTextWithIdleDeadline(provider, {
      userId: params.userId,
      history: [],
      prompt: formatSummaryPrompt(history),
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      modelName: params.modelName,
      signal,
      generationConfig: {
        thinkingEnabled: false,
        reasoningEffort: 'medium',
        enableProviderCompaction: false,
      },
    }).catch((error: unknown) => {
      // An abort is not the vendor's refusal, and a deadline has its own answer.
      if (signal.aborted || error instanceof GenerationDeadlineError) throw error;
      throw new ProviderReplyError(error);
    })
  );

  return result.text.trim();
}

async function persistSummaryMessage(params: {
  userId: string;
  chatId: string;
  modelName: string;
  summary: string;
  event: 'chat_compacted' | 'summary_handoff';
  /** Where the summary sorts in the transcript; now when omitted. */
  timestamp?: number;
  db: Kysely<Database>;
}): Promise<{ summaryMessageId: string; contextInfo: ContextInfo }> {
  const summaryMessageId = generateId();
  const now = Date.now();

  await persistAiResponse(
    {
      id: summaryMessageId,
      chatId: params.chatId,
      text: params.summary,
      parts: buildSummaryParts(params.event, params.summary),
      providerState: null,
      timestamp: params.timestamp ?? now,
      generationTime: '0.0s',
      modelName: params.modelName,
    },
    params.db
  );

  const snapshot = buildPersistedContextSnapshot(
    computeContextSnapshot({
      modelName: params.modelName,
      // The summary and whatever was sent while it was written.
      history: await loadRichHistory(params.chatId, {}, params.db),
      mode: 'compacted',
    })
  );
  await params.db
    .updateTable('chats')
    .set({
      lastProviderState: null,
      lastContextState: JSON.stringify(snapshot),
    })
    .where('id', '=', params.chatId)
    .execute();
  // A compaction writes a summary message and moves the chat to the top of the
  // list. No feed row — nobody ran a turn — but the helper still tells every
  // other tab, which would otherwise show the pre-compaction ordering.
  await updateChatAfterTurn(params.chatId, params.userId, now, params.db);

  return { summaryMessageId, contextInfo: toContextInfo(snapshot) };
}

/** A summary sends the whole history, so an unnamed model follows the chat's own order. */
async function resolveSummaryModel(
  chat: Awaited<ReturnType<typeof loadOwnedChat>>,
  input: CompactChatInput,
  db: Kysely<Database>
) {
  const { profile } = await resolveRunnerAgentProfile({
    db,
    userId: input.userId,
    runner: chat.runner,
  });
  const resolvedModel = await resolveModel({
    requestedModel: await selectTurnModel(
      { chat, chatId: input.chatId, requestedModel: input.model, agentModel: profile.model },
      db
    ),
    userId: input.userId,
    type: 'text',
  });
  await getChatTurnProvider(resolvedModel, input.userId);
  return { resolvedModel, agentModel: profile.model };
}

export async function compactChatUseCase(
  input: CompactChatInput,
  db: Kysely<Database>
): Promise<ContextCompactionResponse> {
  const chat = await loadOwnedChat(input.chatId, input.userId, db);
  assertCompactable(chat);
  const { resolvedModel } = await resolveSummaryModel(chat, input, db);
  const boundary = await readCompactionBoundary(input.chatId, db);
  const summary = await generateSummary({
    modelName: resolvedModel.modelId,
    providerType: resolvedModel.providerType,
    userId: input.userId,
    chatId: input.chatId,
    signal: input.signal,
    db,
  });
  const result = await persistSummaryMessage({
    userId: input.userId,
    chatId: input.chatId,
    modelName: resolvedModel.modelId,
    summary,
    event: 'chat_compacted',
    timestamp: boundary,
    db,
  });

  return { chatId: input.chatId, ...result };
}

export async function summarizeToNewChatUseCase(
  input: CompactChatInput,
  db: Kysely<Database>
): Promise<ContextCompactionResponse> {
  const sourceChat = await loadOwnedChat(input.chatId, input.userId, db);
  assertCompactable(sourceChat);
  const { resolvedModel, agentModel } = await resolveSummaryModel(sourceChat, input, db);
  // The new chat would start without the rest of the answer. The boundary itself
  // is not needed: the summary goes to a chat that holds nothing else.
  await readCompactionBoundary(input.chatId, db);
  const summary = await generateSummary({
    modelName: resolvedModel.modelId,
    providerType: resolvedModel.providerType,
    userId: input.userId,
    chatId: input.chatId,
    signal: input.signal,
    db,
  });
  const nextChat = await createChat(
    {
      title: sourceChat.title,
      model: sourceChat.model,
      userId: input.userId,
      environmentId: sourceChat.environmentId,
    },
    db
  );

  await updateChat(
    nextChat.id,
    input.userId,
    {
      // The new chat holds only the summary, so it cannot tell which model the
      // conversation was on. Without this it would move to the first available.
      // A model of the agent's stays the agent's: stored here, it would outrank it.
      textModel:
        sourceChat.textModel ??
        (sourceChat.model || agentModel
          ? undefined
          : await findLastUsedTextModel(input.chatId, db)),
      imageModel: sourceChat.imageModel ?? undefined,
      runner: sourceChat.runner,
      workdir: sourceChat.workdir,
      restrictToolsToWorkdir: sourceChat.restrictToolsToWorkdir,
    },
    db
  );

  const result = await persistSummaryMessage({
    userId: input.userId,
    chatId: nextChat.id,
    modelName: resolvedModel.modelId,
    summary,
    event: 'summary_handoff',
    db,
  });

  return { chatId: nextChat.id, ...result };
}
