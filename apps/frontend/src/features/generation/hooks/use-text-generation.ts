/* global console */

import { isAgentId } from '@mangostudio/shared/agents';
import type { ChatTitleSettings } from '@mangostudio/shared/app-settings';
import type { ChatAttachment, Message } from '@mangostudio/shared/chat';
import {
  type ContextCompactionResponse,
  type ContextSettings,
  createPromptChatTitle,
  type ExternalAgentTargetId,
  isUnnamedChatTitle,
} from '@mangostudio/shared/chat';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { ExternalReviewTarget } from '@mangostudio/shared/external-agents';
import { isExternalAgentKindCode } from '@mangostudio/shared/external-agents/values';
import type {
  ExternalTurnRequest,
  ModelUnavailableDetails,
  RespondStreamBody,
  ToolIntent,
} from '@mangostudio/shared/generation';
import type { PromptSettings } from '@mangostudio/shared/prompt-rules';
import { CHATS_TOPIC } from '@mangostudio/shared/realtime';
import type { StreamChunk } from '@mangostudio/shared/streaming';
import type { MessagePart, ReasoningEffort } from '@mangostudio/shared/types';
import { hashKey, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

import { useToast } from '@/components/ui/Toast';
import {
  chatFileCheckpointKeys,
  invalidateChatFileCheckpoints,
} from '@/features/chat/hooks/use-chat-file-checkpoints';
import { useChatStream } from '@/features/chat/hooks/use-chat-stream';
import { chatTodoKeys, setChatTodos } from '@/features/chat/hooks/use-chat-todos';
import type { useChats } from '@/features/chat/hooks/use-chats';
import { moveNewChatDraft, returnToComposer } from '@/features/chat/lib/composer-draft-store';
import { forgetRefusedSend, keepRefusedSend } from '@/features/chat/lib/refused-sends';
import { chatKeys, messageKeys, useRunningReplyId } from '@/features/chat/queries';
import { generateChatTitleSuggestion } from '@/features/chat/services/chat-title';
import { compactChat, summarizeToNewChat } from '@/features/chat/services/context-compaction';
import type { MessagesCache } from '@/features/chat/transcript-pages';
import { publishExternalCommands } from '@/features/external-agents/command-catalog';
import { externalRefusalReasonText } from '@/features/external-agents/external-unavailable-text';
import {
  publishExternalAccountLimits,
  publishExternalCommandCatalog,
} from '@/features/external-agents/queries';
import { sendWithExternalConsent } from '@/features/external-agents/send-with-consent';
import type { useOptimisticMessages } from '@/features/generation/hooks/use-optimistic-messages';
import { StreamUpdateCoalescer } from '@/features/generation/stream-update-coalescer';
import {
  createTextGenerationStreamState,
  reduceTextGenerationStreamChunk,
  settleUnfinishedExternalTurn,
  settleUnfinishedImageParts,
  type TextGenerationStreamMessageUpdate,
} from '@/features/generation/text-generation-stream-reducer';
import { invalidateGitState } from '@/features/workspace/hooks/use-git-state';
import { useI18n } from '@/hooks/use-i18n';
import { invalidateForSignal } from '@/lib/realtime/read-after-subscribe';
import { useRealtimeInvalidation } from '@/lib/realtime/use-realtime-invalidation';
import { ApiError, resolveApiErrorMessage } from '@/lib/utils';
import {
  cancelInterruptedTurn,
  dismissInterruptedTurn,
  respondTextStream,
  startExternalReviewStream,
} from '@/services/generation-service';

/**
 * The deprecated-provider refusal, or `undefined` for any other failure.
 *
 * Read off the typed details rather than the server's sentence: the reason is
 * what decides whether a fork is on offer at all, and the message is prose
 * written for a log. `reason` is checked as well as the code so a future
 * refusal that reuses the code cannot render Cursor's copy.
 */
function deprecatedProviderRefusal(error: unknown): ModelUnavailableDetails | undefined {
  if (!(error instanceof ApiError)) return undefined;
  if (error.code !== ERROR_CODES.MODEL_PROVIDER_DEPRECATED) return undefined;
  const details = error.details as Partial<ModelUnavailableDetails> | undefined;
  if (details?.reason !== 'provider-deprecated' || !details.action) return undefined;
  return { ...details, reason: 'provider-deprecated', action: details.action };
}

interface UseTextGenerationOptions {
  chats: ReturnType<typeof useChats>;
  getActiveModel: () => string;
  /**
   * True while the model catalog has not answered, so `getActiveModel()` names
   * no model yet. A MangoStudio turn is refused until it has; an external
   * runner's turn does not use the catalog and is unaffected. Omitted means
   * resolved.
   */
  isModelResolving?: boolean;
  promptSettings?: PromptSettings;
  optimistic: ReturnType<typeof useOptimisticMessages>;
  /** Both undefined while unknown: the hub then applies the provider's setting. */
  thinkingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  contextSettings: ContextSettings;
  chatTitleSettings: ChatTitleSettings;
  currentChatId: string | null;
  getAgentSelection: () => {
    readonly agentId: string;
    readonly agentName?: string;
  };
  /** The vendor model and effort the composer chose, read at send time. */
  getExternalTurnRequest?: () => ExternalTurnRequest | undefined;
  /**
   * The vendor this turn runs on, when the chat's runner is external.
   *
   * Separate from `getExternalTurnRequest`, which is absent whenever the user
   * left both vendor options alone — an external turn on the vendor's own
   * defaults is still external, so the runner is what decides that.
   */
  getExternalRunnerTargetId?: () => ExternalAgentTargetId | undefined;
  /**
   * Waits out a runner write the composer may have just started.
   *
   * The hub dispatches on the runner it has stored, so this has to settle
   * before the stream opens — otherwise a send that follows the picker closely
   * enough runs on the runner the user just replaced, whatever the composer
   * shows. Resolves immediately when no write is open, which is every send but
   * the one right after a switch.
   *
   * False when the hub refused the write. It still holds the choice the user
   * replaced, which may allow more, so the turn is not sent.
   */
  whenRunnerPersisted?: (chatId: string) => Promise<boolean>;
  /**
   * Applies the selection the empty state was holding — runner and default
   * workdir — to a chat auto-created by this turn. Awaited before the stream
   * opens so the first turn resolves against the same configuration every
   * later turn will, and its return value (not `getAgentSelection`) is what
   * that first turn runs as. Null when the hub refused that selection, which
   * stops the turn as {@link whenRunnerPersisted} does.
   */
  onChatCreated?: (chatId: string) => Promise<{
    readonly agentId: string;
    readonly agentName?: string;
  } | null>;
}

type RecoveryRequest = NonNullable<RespondStreamBody['recovery']>;

/**
 * One turn, however it was started.
 *
 * `review` is what makes this an options object rather than four positional
 * arguments: a review carries no prompt the user wrote, no attachments and no
 * MangoStudio model, but everything after the request — optimistic messages,
 * the reducer, cancellation, error handling, invalidation — is identical, and
 * a second copy of that is a second place for it to drift.
 */
interface RunTurnOptions {
  readonly prompt: string;
  readonly toolIntent?: ToolIntent;
  readonly attachments?: ChatAttachment[];
  readonly recovery?: RecoveryRequest;
  readonly review?: ExternalReviewTarget;
}

function resolveSummaryModelId(settings: ContextSettings, currentModel: string): string {
  return settings.preferredSummaryModel === 'current_model'
    ? currentModel
    : settings.preferredSummaryModel;
}

function shouldRenameChatFromPrompt(
  chatTitleSettings: ChatTitleSettings,
  currentTitle: string | undefined,
  createdChatDuringRequest: boolean
): boolean {
  if (!chatTitleSettings.autoRenameEnabled) return false;
  if (createdChatDuringRequest) return true;
  return currentTitle !== undefined && isUnnamedChatTitle(currentTitle);
}

function resolveChatTitleModel(settings: ChatTitleSettings, currentModel: string): string {
  return settings.preferredModel === 'current_model' ? currentModel : settings.preferredModel;
}

async function createAutoChatTitle(
  prompt: string,
  chatTitleSettings: ChatTitleSettings,
  currentModel: string
): Promise<string | null> {
  const fallbackTitle = createPromptChatTitle(prompt, chatTitleSettings.promptPrefixLength);
  if (!fallbackTitle || chatTitleSettings.strategy === 'prompt_prefix') return fallbackTitle;

  try {
    const response = await generateChatTitleSuggestion({
      prompt,
      model: resolveChatTitleModel(chatTitleSettings, currentModel),
    });
    return response.title;
  } catch {
    return fallbackTitle;
  }
}

async function renameChatFromPrompt({
  chats,
  chatId,
  prompt,
  chatTitleSettings,
  currentModel,
}: {
  chats: ReturnType<typeof useChats>;
  chatId: string;
  prompt: string;
  chatTitleSettings: ChatTitleSettings;
  currentModel: string;
}): Promise<void> {
  const promptTitle = await createAutoChatTitle(prompt, chatTitleSettings, currentModel);
  if (promptTitle) {
    await chats.updateChat(chatId, { title: promptTitle });
  }
}

function startChatAutoRename(input: Parameters<typeof renameChatFromPrompt>[0]): void {
  void renameChatFromPrompt(input).catch((error: unknown) => {
    console.warn('[chat-title] Failed to auto rename chat', error);
  });
}

function applyStreamMessageUpdate(
  chatId: string,
  update: TextGenerationStreamMessageUpdate | null,
  updateOptimisticMessage: UseTextGenerationOptions['optimistic']['updateOptimisticMessage']
) {
  if (!update) return;
  updateOptimisticMessage(chatId, update.targetMessageId, update.patch);
}

/**
 * The chunks that only grow the text of a row: the ones a fast provider sends faster than
 * the display refreshes, and so the ones written to the cache once per frame rather than
 * once per chunk. Every other chunk (a tool call, an id swap, `done`) changes what the row
 * is, and is written when it arrives.
 */
const STREAMED_DELTA_CHUNK_TYPES: ReadonlySet<StreamChunk['type']> = new Set([
  'text',
  'thinking',
  'external_text',
  'external_reasoning',
]);

/** Handles text generation: creates messages, drives SSE stream, updates optimistic UI. */
export function useTextGeneration({
  chats,
  getActiveModel,
  isModelResolving = false,
  promptSettings,
  optimistic,
  thinkingEnabled,
  reasoningEffort,
  contextSettings,
  chatTitleSettings,
  currentChatId,
  getAgentSelection,
  getExternalTurnRequest,
  getExternalRunnerTargetId,
  whenRunnerPersisted,
  onChatCreated,
}: UseTextGenerationOptions) {
  const queryClient = useQueryClient();
  const { t } = useI18n();
  const { toast } = useToast();
  const pendingSubagentName = t.chat.feed.subagentPendingName;
  const stream = useChatStream({ currentChatId });
  const { appendOptimisticMessages, updateOptimisticMessage, removeOptimisticMessages } =
    optimistic;
  const activeTurnRef = useRef<{ readonly chatId: string; readonly messageId: string } | null>(
    null
  );
  /**
   * Set while a chat is being created for a turn that has not started: it tells
   * a second send that one is already on its way, and a stop aborts it so the
   * turn never starts. Not `stream.abortControllerRef`, which says a stream is
   * being read and holds transcript re-reads back.
   */
  const chatCreationRef = useRef<AbortController | null>(null);
  /** The turn a stop has already been handed to the server for — see `handleStop`. */
  const stopRequestedRef = useRef<string | null>(null);
  const isStreamedHere = currentChatId !== null && stream.streamingChatId === currentChatId;
  const runningReplyId = useRunningReplyId(currentChatId, isStreamedHere);
  const [pendingContextAction, setPendingContextAction] = useState<'compact' | 'new-chat' | null>(
    null
  );
  /**
   * The last deprecated-provider refusal, held so the composer can offer the
   * migration. Keyed by the chat that was refused: this hook lives on the
   * authenticated layout, and a bare details object would follow the user into
   * the next chat they open. Cleared when a turn starts rather than when one
   * succeeds: the next send is the user acting on the notice, and leaving it up
   * underneath a running turn would show a refusal that no longer applies.
   */
  const [modelUnavailable, setModelUnavailable] = useState<{
    chatId: string;
    details: ModelUnavailableDetails;
  } | null>(null);

  // The hub publishes on the chats topic when a turn starts, when it ends, and the
  // subscription's ack covers what was published while the socket was down. That is
  // how a page follows a turn it does not stream: one it lost the stream of, or one
  // another tab or device started. A chat streamed here is left alone, because its
  // rows are newer than the hub's and the end of the stream decides what to read.
  // Chats that are not open are only marked stale, and read when they are opened.
  // The todos and the Revert buttons change with the turns too, and a revert publishes.
  useRealtimeInvalidation(CHATS_TOPIC, 'transcripts', async (signal) => {
    const streamingChatId = stream.streamingChatIdRef.current;
    await Promise.all(
      [
        { all: messageKeys.lists(), ofChat: messageKeys.list },
        { all: chatFileCheckpointKeys.all, ofChat: chatFileCheckpointKeys.detail },
        { all: chatTodoKeys.all, ofChat: chatTodoKeys.detail },
      ].map(({ all, ofChat }) => {
        const streamedHash = streamingChatId && hashKey(ofChat(streamingChatId));
        return invalidateForSignal(queryClient, signal, {
          queryKey: all,
          predicate: (query) => query.queryHash !== streamedHash,
        });
      })
    );
  });

  const syncContextInfo = useCallback(
    (response: ContextCompactionResponse) => {
      if (response.contextInfo) {
        stream.seedContextInfo(response.chatId, response.contextInfo);
      }
    },
    [stream]
  );

  const refreshChatState = useCallback(
    async (chatId: string) => {
      await Promise.all([
        chats.loadChats(),
        queryClient.invalidateQueries({ queryKey: messageKeys.list(chatId) }),
      ]);
    },
    [chats, queryClient]
  );

  /**
   * Resolves to false when nothing was sent and the prompt went back to the
   * composer, which then puts its attachments back too.
   */
  const runTurn = useCallback(
    async ({
      prompt,
      toolIntent,
      attachments,
      recovery,
      review,
    }: RunTurnOptions): Promise<boolean> => {
      if (stream.abortControllerRef.current || chatCreationRef.current) return true;
      // Before anything is created or shown: the composer already refuses this,
      // and this is the backstop for any other way a turn can be started.
      if (isModelResolving && !getExternalRunnerTargetId?.()) return true;
      setModelUnavailable(null);
      stream.clearFallbackNotice();
      stream.setIsGenerating(true);

      let activeChatId = chats.currentChatId;
      let createdChatDuringRequest = false;
      let activeChatTitle = chats.currentChat?.title;
      // Read alongside the title, and for the same reason: a chat created by
      // this send is not in `chats` yet, and the machine a quota snapshot
      // belongs to is part of the key it is cached under.
      let activeEnvironmentId = chats.currentChat?.environmentId ?? null;
      let boundAgentSelection: { agentId: string; agentName?: string } | null = null;
      if (!activeChatId) {
        const creation = new AbortController();
        chatCreationRef.current = creation;
        // The composer cleared on submit and nothing was sent. The text goes
        // back to whichever chat is open now: the new one once it exists, none
        // when it was never created.
        const giveMessageBack = () => {
          stream.setIsGenerating(false);
          returnToComposer(activeChatId, prompt);
        };
        try {
          const newChat = await chats.createChat();
          activeChatId = newChat.id;
          activeChatTitle = newChat.title;
          activeEnvironmentId = newChat.environmentId ?? null;
          createdChatDuringRequest = true;
          moveNewChatDraft(newChat.id);
          if (onChatCreated) {
            boundAgentSelection = await onChatCreated(newChat.id);
            if (!boundAgentSelection) {
              giveMessageBack();
              toast(t.chat.sendStoppedUnsavedChoice, 'error');
              return false;
            }
          }
        } catch (error) {
          console.error('[respond] Failed to start a chat for this message', error);
          giveMessageBack();
          toast(resolveApiErrorMessage(error, t.chat.newChatFailed), 'error');
          return false;
        } finally {
          chatCreationRef.current = null;
        }
        if (creation.signal.aborted) {
          giveMessageBack();
          return false;
        }
      }

      const model = getActiveModel();
      const externalTargetId = getExternalRunnerTargetId?.();
      // Read once: the request body below sends the same value, and the two
      // must describe one turn.
      const externalTurnRequest = getExternalTurnRequest?.();
      // What the turn header names while the turn streams. MangoStudio does not
      // run an external turn, so its own model must not be reported for one, and
      // the vendor itself is the only name available until the user picks a
      // model.
      //
      // Optimistic only, and corrected in place: `external_session_started`
      // now carries the model the hub actually resolved, which is the one the
      // stored record will name. Until that chunk arrives this is the best
      // available guess, and the bare target id renders as the vendor's own
      // localized name rather than as a model nobody chose.
      const displayModel = externalTargetId
        ? (externalTurnRequest?.model ?? externalTargetId)
        : model;
      const agentSelection = boundAgentSelection ?? getAgentSelection();

      const optimisticUserMsgId = `optimistic-user-${crypto.randomUUID()}`;
      const optimisticAiMsgId = `optimistic-ai-${crypto.randomUUID()}`;

      const optimisticUserMsg: Message = {
        id: optimisticUserMsgId,
        chatId: activeChatId,
        role: 'user',
        text: prompt,
        timestamp: Date.now(),
        interactionMode: 'agent',
        ...(attachments?.length ? { attachments } : {}),
        agentId: agentSelection.agentId,
        agentName: agentSelection.agentName,
      };

      const optimisticAiMsg: Message = {
        id: optimisticAiMsgId,
        chatId: activeChatId,
        role: 'ai',
        text: '',
        timestamp: Date.now(),
        isGenerating: true,
        modelName: displayModel,
        interactionMode: 'agent',
        agentId: agentSelection.agentId,
        agentName: agentSelection.agentName,
      };

      forgetRefusedSend(activeChatId);
      const interruptedRead = appendOptimisticMessages(activeChatId, [
        optimisticUserMsg,
        optimisticAiMsg,
      ]);

      const controller = new AbortController();
      stream.beginStream(activeChatId, controller);
      let streamState = createTextGenerationStreamState({
        userMessageId: optimisticUserMsgId,
        aiMessageId: optimisticAiMsgId,
      });
      // How the stream ended decides whether the server's persisted row can be
      // trusted yet — see the `finally`. `sealed` cannot stand in for the first:
      // it also goes true on a terminal `error` chunk, whose turn still wants a
      // re-read for the checkpoint the wire never carries.
      let sawDoneChunk = false;
      let streamThrew = false;
      // An external agent that could not start (signed out, consent withdrawn) is refused before
      // the hub persists anything for this send, so the optimistic rows are the only place the
      // refusal and its sign-in command exist. A re-read would replace them with the server's
      // rows, which hold neither.
      let refusedBeforeStart = false;
      // The stream ended without the hub ending the turn: it stopped, or the network did.
      let connectionLost = false;
      let givenBack = false;
      // The composer cleared on submit and nothing was stored, so a reload would lose the text for
      // good. A review's prompt is a button label and a recovery's is ours, not the user's.
      const giveMessageBack = () => {
        if (recovery || review) return;
        returnToComposer(activeChatId, prompt);
        givenBack = true;
      };
      // Text deltas reach the cache once per frame; see `STREAMED_DELTA_CHUNK_TYPES`. Every other
      // write below flushes first, so the cache never sees a row's updates out of order.
      const streamUpdates = new StreamUpdateCoalescer((update) =>
        updateOptimisticMessage(activeChatId, update.targetMessageId, update.patch)
      );

      try {
        // Late on purpose. The turn is dispatched on the runner the hub has
        // stored, so an optimistic switch has to be answered before the stream
        // opens — but the echo above and the abort controller are what make the
        // composer feel immediate, and a stop pressed during this wait still
        // lands because the controller is already registered.
        const isChoiceStored = (await whenRunnerPersisted?.(activeChatId)) ?? true;
        if (!isChoiceStored || controller.signal.aborted) {
          removeOptimisticMessages(activeChatId, [optimisticUserMsgId, optimisticAiMsgId]);
          giveMessageBack();
          if (!isChoiceStored) toast(t.chat.sendStoppedUnsavedChoice, 'error');
          return !givenBack;
        }

        // A review's prompt is the button's own label, the same words every time.
        // Renaming a chat to it would replace a timestamp with something even
        // less descriptive.
        if (
          !recovery &&
          !review &&
          shouldRenameChatFromPrompt(chatTitleSettings, activeChatTitle, createdChatDuringRequest)
        ) {
          startChatAutoRename({
            chats,
            chatId: activeChatId,
            prompt,
            chatTitleSettings,
            currentModel: model,
          });
        }

        await sendWithExternalConsent(activeChatId, () => {
          const onChunk = (chunk: StreamChunk) => {
            if (chunk.type === 'done') sawDoneChunk = true;
            // The hub names the stored user message right after it stored one, so an error of a
            // send without that id (see `refusalIsOnlyCopy`) is a refusal, whatever it says.
            if (
              chunk.type === 'error' &&
              ((!recovery && !review) ||
                chunk.unavailableReason ||
                isExternalAgentKindCode(chunk.code))
            )
              refusedBeforeStart = true;
            streamState = reduceTextGenerationStreamChunk(streamState, chunk, {
              pendingSubagentName,
            });
            if (STREAMED_DELTA_CHUNK_TYPES.has(chunk.type) && streamState.aiMessageUpdate) {
              streamUpdates.push(streamState.aiMessageUpdate);
            } else {
              streamUpdates.flush();
              applyStreamMessageUpdate(
                activeChatId,
                streamState.userMessageUpdate,
                updateOptimisticMessage
              );
              applyStreamMessageUpdate(
                activeChatId,
                streamState.aiMessageUpdate,
                updateOptimisticMessage
              );
            }

            if (chunk.type === 'assistant_message_id') {
              activeTurnRef.current = { chatId: activeChatId, messageId: chunk.messageId };
              if (recovery) {
                void queryClient.invalidateQueries({ queryKey: messageKeys.list(activeChatId) });
              }
            }

            if (chunk.type === 'context_info') {
              stream.seedContextInfo(activeChatId, {
                estimatedInputTokens: chunk.estimatedInputTokens,
                contextLimit: chunk.contextLimit,
                estimatedUsageRatio: chunk.estimatedUsageRatio,
                mode: chunk.mode,
                severity: chunk.severity,
              });
            }

            if (streamState.threadUsage) {
              stream.updateThreadUsage(activeChatId, streamState.threadUsage);
            }

            if (chunk.type === 'fallback_notice') {
              stream.setFallbackNotice(activeChatId, {
                from: chunk.from,
                to: chunk.to,
                reason: chunk.reason,
              });
            }

            if (chunk.type === 'todo_update') {
              setChatTodos(queryClient, activeChatId, chunk.todos);
            }

            // The vendor's own quota reading, mid-turn — fresher than anything
            // the header could have read on mount, and the only free one: the
            // alternative is a probe on the user's machine. A review stream
            // shares this handler, so it lands there too.
            if (chunk.type === 'external_account_limits') {
              publishExternalAccountLimits(
                queryClient,
                activeEnvironmentId,
                chunk.limits,
                // The account the hub bound this turn to. Absent means the vendor
                // has none — not "look it up", which is how a reading from the
                // account the turn is running as ends up under another one.
                chunk.vendorAccountFingerprint ?? null
              );
            }

            // What this session will expand as `/name`. Filed against the chat
            // so the composer's palette can offer the vendor's own list rather
            // than a guess rebuilt from directories the CLI may not have read.
            //
            // Also filed against the hub-catalog key so the next chat opened
            // against this (environment, target) — not just this one — sees
            // it too, instead of whatever the first cold GET in the tab saw.
            if (chunk.type === 'external_commands') {
              publishExternalCommands(queryClient, activeChatId, chunk.commands);
              publishExternalCommandCatalog(
                queryClient,
                externalTargetId ?? null,
                activeEnvironmentId,
                chunk.commands
              );
            }
          };

          // One transport per kind of turn, one reducer for both. A review has
          // no prompt, no attachments and no MangoStudio model to name; what it
          // has is the same chunk vocabulary, which is why everything above this
          // line is shared.
          return review
            ? startExternalReviewStream(
                activeChatId,
                { target: review, displayPrompt: prompt },
                onChunk,
                controller.signal
              )
            : respondTextStream(
                {
                  chatId: activeChatId,
                  prompt,
                  attachmentIds: attachments?.map((attachment) => attachment.id),
                  model,
                  promptSettings,
                  thinkingEnabled,
                  reasoningEffort,
                  contextSettings,
                  toolIntent,
                  // Vendor ids, not MangoStudio's: a Codex model and one of that
                  // model's own efforts. Absent on an internal turn, where the
                  // closed `model`/`reasoningEffort` pair is the right vocabulary.
                  externalTurn: externalTurnRequest,
                  agentId: isAgentId(agentSelection.agentId) ? agentSelection.agentId : undefined,
                  recovery,
                },
                onChunk,
                controller.signal
              );
        });

        // The last deltas may still be held for the frame; the writes below patch on top of them.
        streamUpdates.flush();

        // A stream can close cleanly without ever having sealed the row.
        // `finalizeInterruptedTurn` ends a cancelled turn without yielding
        // `done` — and since Stop keeps reading, that is now its ordinary path —
        // so nothing throws and neither branch below runs. Left alone the row
        // keeps `isGenerating: true`, which `deriveTurnStatus` reads as
        // `working`: copy and revert stay hidden and a working row draws under
        // cards the stream already settled.
        if (!streamState.sealed) {
          // A vendor turn record outlives `isGenerating`: it is the second
          // piece of evidence `isRunning` reads, so it has to be sealed here
          // too or the row stays `working` until the re-read below lands.
          connectionLost = !stopRequestedRef.current;
          streamState = settleUnfinishedExternalTurn(
            streamState,
            connectionLost ? 'runtime-disconnected' : 'cancelled-by-user'
          );
          const parts = settleUnfinishedImageParts(
            streamState.parts,
            t.errors.imageGenerationInterrupted
          );
          // A hub that stops closes the stream like this, and the re-read below then fails too:
          // without the note, the half reply would look finished until the hub is back.
          updateOptimisticMessage(activeChatId, streamState.currentAiMessageId, {
            isGenerating: false,
            parts: connectionLost
              ? [...parts, { type: 'error', text: t.errors.connectionLost }]
              : parts,
          });
        }
      } catch (error) {
        streamUpdates.flush();
        streamThrew = true;
        const isAbort = error instanceof Error && error.name === 'AbortError';
        // Every end that reaches this catch is one a card at `generating` never
        // hears about — an abort, a dropped socket, a provider that threw. The
        // events that would settle it are in a stream nobody is reading any
        // more, so this is the last place to do it. The same goes for a vendor
        // turn record still at `active`: no re-read is coming soon on this
        // path, so an unsealed record would keep the row on `working` and its
        // actions hidden. Both settles return the same value untouched when
        // nothing is pending, which is what keeps `parts` out of the update on
        // an ordinary stop.
        const partsBeforeSettle = streamState.parts;
        streamState = settleUnfinishedExternalTurn(
          streamState,
          isAbort ? 'cancelled-by-user' : 'runtime-disconnected'
        );
        const settledParts = settleUnfinishedImageParts(
          streamState.parts,
          t.errors.imageGenerationInterrupted
        );
        if (isAbort) {
          updateOptimisticMessage(activeChatId, streamState.currentAiMessageId, {
            isGenerating: false,
            ...(settledParts === partsBeforeSettle ? {} : { parts: settledParts }),
          });
        } else {
          console.error('[respond]', error);
          // What `fetch` throws when nothing answers, and what its body throws when cut.
          connectionLost = error instanceof TypeError;
          // Surfaced above the composer as well as in the transcript: the
          // transcript says what happened, the notice is where the way out is.
          const deprecated = deprecatedProviderRefusal(error);
          if (deprecated) setModelUnavailable({ chatId: activeChatId, details: deprecated });
          const reasonText = externalRefusalReasonText(error, t);
          // The hub refused this send before it stored anything, so these optimistic rows are
          // the only copy of the refusal: keep them past the re-read in `finally`.
          // Every error status is answered before the first row is written; a dropped connection
          // throws something else, and the hub may well have the turn then.
          const isRefusedSend = !recovery && !review && error instanceof ApiError;
          if (reasonText || isRefusedSend) refusedBeforeStart = true;
          const errorText =
            reasonText ??
            resolveApiErrorMessage(
              error,
              connectionLost ? t.errors.connectionLost : t.errors.textGenerationFailed
            );
          const alreadyHasError = settledParts.some((part) => part.type === 'error');
          const nextParts: MessagePart[] = alreadyHasError
            ? settledParts
            : [...settledParts, { type: 'error', text: errorText }];
          updateOptimisticMessage(activeChatId, streamState.currentAiMessageId, {
            isGenerating: false,
            text: streamState.text || errorText,
            parts: nextParts,
          });
        }
        // A review was started from a button in the repository panel, not from
        // the composer — its caller is looking at that panel, and needs the
        // refusal where it clicked as well as in the transcript.
        if (recovery || review) throw error;
      } finally {
        streamUpdates.flush();
        streamUpdates.dispose();
        activeTurnRef.current = null;
        stopRequestedRef.current = null;
        stream.endStream();
        stream.setIsGenerating(false);
        // Realtime normally refreshes mounted Git panels; keep this as the
        // degradation path when the socket is unavailable or reconnecting.
        void invalidateGitState(queryClient, activeChatId);
        invalidateChatFileCheckpoints(queryClient, activeChatId);
        // Every turn moves the chat's `updatedAt`, and the sidebar buckets rows
        // by it — a resumed chat that is not re-read stays in yesterday's group
        // until a reload. Unconditional on purpose: it subsumes the chat this
        // turn created, and a turn that failed part-way may still have persisted
        // the user's message. The server's timestamp is the one that counts, so
        // this re-reads rather than bumping the cached row by hand.
        void queryClient.invalidateQueries({ queryKey: chatKeys.lists() });
        // Not for a refusal the hub made before it stored anything: a review reports one by
        // throwing, and the re-read the next chats signal would run replaces the refusal
        // card with rows that hold nothing of it.
        // The hub names the stored question first, so a connection lost before that most likely
        // took the message with it. The next read says so if the hub has it after all.
        const wasNamed = streamState.receivedServerUserMessageId;
        const isUnconfirmedSend = connectionLost && !wasNamed && !recovery && !review;
        const refusalIsOnlyCopy = isUnconfirmedSend || (refusedBeforeStart && !wasNamed);
        if (refusalIsOnlyCopy) {
          queryClient.setQueryData<MessagesCache>(
            messageKeys.list(activeChatId),
            (transcript) =>
              transcript &&
              keepRefusedSend(
                activeChatId,
                transcript,
                [optimisticUserMsgId, optimisticAiMsgId],
                isUnconfirmedSend
              )
          );
          giveMessageBack();
        }
        // A clean close is the server's word that the turn was finalized: the
        // route closes the stream only after the generator — finalizers
        // included — has returned. So a clean close without `done` (a stopped
        // turn, a terminal error chunk) re-reads now, which is what puts the
        // persisted checkpoint's resume affordance on screen without a reload.
        // After a thrown end the turn may still be running on the hub: the row
        // then reads as unfinished, and this page follows it like one it never
        // streamed, Stop included.
        if (
          isUnconfirmedSend ||
          (!refusalIsOnlyCopy &&
            (recovery ||
              !streamState.receivedServerUserMessageId ||
              !streamState.receivedServerAiMessageId ||
              interruptedRead ||
              streamThrew ||
              !sawDoneChunk))
        ) {
          void queryClient.invalidateQueries({ queryKey: messageKeys.list(activeChatId) });
        }
      }
      return !givenBack;
    },
    [
      chats,
      getActiveModel,
      isModelResolving,
      promptSettings,
      t,
      appendOptimisticMessages,
      updateOptimisticMessage,
      removeOptimisticMessages,
      queryClient,
      thinkingEnabled,
      reasoningEffort,
      contextSettings,
      chatTitleSettings,
      getAgentSelection,
      getExternalTurnRequest,
      getExternalRunnerTargetId,
      whenRunnerPersisted,
      onChatCreated,
      stream,
      pendingSubagentName,
      toast,
    ]
  );

  const handleRespond = useCallback(
    async (
      prompt: string,
      toolIntent?: ToolIntent,
      attachments?: ChatAttachment[],
      recovery?: RecoveryRequest
    ) => {
      return await runTurn({ prompt, toolIntent, attachments, recovery });
    },
    [runTurn]
  );

  /**
   * The vendor's own review of the working tree, as an ordinary turn.
   *
   * Refused without a chat: a review needs a workspace, and a workspace lives on
   * a chat. Nothing is created here — an action that silently made a new chat to
   * review a folder it does not have yet would be a surprise, not a shortcut.
   */
  const handleReviewChanges = useCallback(async () => {
    if (!chats.currentChatId) return;
    await runTurn({
      prompt: t.externalAgents.review.userMessage,
      review: { type: 'uncommittedChanges' },
    });
  }, [chats.currentChatId, runTurn, t.externalAgents.review.userMessage]);

  /** Stops a reply this page does not stream. The chats signal then brings its end. */
  const stopFollowedReply = useCallback(
    async (chatId: string, messageId: string) => {
      try {
        await cancelInterruptedTurn(chatId, messageId);
      } catch (error) {
        // A conflict says the reply ended first; the read below shows it.
        if (!(error instanceof ApiError && error.code === ERROR_CODES.CONFLICT)) {
          console.warn('[turn-recovery] Failed to stop a followed reply', error);
          toast(resolveApiErrorMessage(error, t.chat.stopFailed), 'error');
        }
      }
      await queryClient.invalidateQueries({ queryKey: messageKeys.list(chatId) });
    },
    [queryClient, t, toast]
  );

  const handleStop = useCallback(() => {
    const isOpenChatStreamed = stream.streamingChatIdRef.current === currentChatId;
    if (currentChatId && runningReplyId && !isOpenChatStreamed) {
      void stopFollowedReply(currentChatId, runningReplyId);
      return;
    }

    const activeTurn = activeTurnRef.current;
    if (!activeTurn) {
      chatCreationRef.current?.abort();
      stream.handleStop();
      return;
    }

    // A second press on the same turn is the hard kill. The first hands the
    // stop to the server and waits for it to close the stream, which is what
    // lets the cancelled turn settle its own cards — but the server closes it
    // only once the turn has unwound, and a tool or a vendor that is slow to
    // honour the cancel holds that up. Without this the user's only way out of
    // that wait is a reload.
    if (stopRequestedRef.current === activeTurn.messageId) {
      stream.handleStop();
      return;
    }
    stopRequestedRef.current = activeTurn.messageId;

    // Captured, not read again in the handler below. That call settles whenever
    // the network lets it, by which time the ref may hold the controller of a
    // turn the user has since sent — `runTurn`'s `finally` clears it and the
    // next send installs its own. Aborting this one is a no-op if the stream it
    // belongs to has already ended, which is exactly the intent.
    const cancelledStream = stream.abortControllerRef.current;

    // Cancel, then keep reading. `/recovery/cancel` returns as soon as the turn
    // is told to stop, and a cancelled turn is not finished talking: the
    // `image_generation_failed` events for the images it never reached are what
    // move those cards off `generating`, and they are yielded after the cancel
    // call has already resolved. Aborting the fetch here dropped exactly those,
    // leaving the open tab pulsing until a reload. The server closes the stream
    // once the cancelled turn unwinds, and this request ends with it.
    void cancelInterruptedTurn(activeTurn.chatId, activeTurn.messageId).catch((error: unknown) => {
      console.warn('[turn-recovery] Failed to persist turn cancellation', error);
      // Nothing told the turn to stop, so nothing is going to close this
      // stream. Tearing the reader down is the only stop left.
      cancelledStream?.abort();
    });
  }, [currentChatId, runningReplyId, stopFollowedReply, stream]);

  const handleResumeInterruptedTurn = useCallback(
    async (messageId: string, retryCallIds: string[]) => {
      await handleRespond(t.chat.recovery.resumeUserMessage, undefined, undefined, {
        messageId,
        requestId: crypto.randomUUID(),
        retryCallIds,
      });
    },
    [handleRespond, t.chat.recovery.resumeUserMessage]
  );

  const handleDismissInterruptedTurn = useCallback(
    async (messageId: string) => {
      const chatId = chats.currentChatId;
      if (!chatId) return;
      await dismissInterruptedTurn(chatId, messageId);
      await queryClient.invalidateQueries({ queryKey: messageKeys.list(chatId) });
    },
    [chats.currentChatId, queryClient]
  );

  const handleCompactCurrentChat = useCallback(async () => {
    const chatId = chats.currentChatId;
    if (!chatId) throw new Error('No active chat available for compaction.');

    setPendingContextAction('compact');
    try {
      const response = await compactChat(chatId, {
        model: resolveSummaryModelId(contextSettings, getActiveModel()),
      });
      syncContextInfo(response);
      await refreshChatState(chatId);
    } finally {
      setPendingContextAction(null);
    }
  }, [chats.currentChatId, contextSettings, getActiveModel, refreshChatState, syncContextInfo]);

  const handleStartSummarizedChat = useCallback(async () => {
    const chatId = chats.currentChatId;
    if (!chatId) throw new Error('No active chat available for summary handoff.');

    setPendingContextAction('new-chat');
    try {
      const response = await summarizeToNewChat(chatId, {
        model: resolveSummaryModelId(contextSettings, getActiveModel()),
      });
      syncContextInfo(response);
      await chats.loadChats();
      chats.setCurrentChatId(response.chatId);
      await queryClient.invalidateQueries({ queryKey: messageKeys.list(response.chatId) });
    } finally {
      setPendingContextAction(null);
    }
  }, [chats, contextSettings, getActiveModel, queryClient, syncContextInfo]);

  return {
    /** This page is sending or reading a turn, or the open chat is answering one started elsewhere. */
    isGenerating: stream.isGenerating || runningReplyId !== null,
    /** The open chat's reply is being read here as it is written, not followed. */
    isReplyStreamedHere: isStreamedHere,
    handleRespond,
    handleReviewChanges,
    handleCompactCurrentChat,
    handleStartSummarizedChat,
    handleStop,
    handleResumeInterruptedTurn,
    handleDismissInterruptedTurn,
    contextInfo: stream.contextInfo,
    threadUsage: stream.threadUsage,
    fallbackNotice: stream.fallbackNotice,
    seedContextInfo: stream.seedContextInfo,
    contextCache: stream.contextCache,
    isContextActionPending: pendingContextAction !== null,
    modelUnavailable:
      modelUnavailable !== null && modelUnavailable.chatId === currentChatId
        ? modelUnavailable.details
        : null,
    dismissModelUnavailable: useCallback(() => setModelUnavailable(null), []),
  };
}
