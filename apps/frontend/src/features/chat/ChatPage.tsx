import type { AgentProfile } from '@mangostudio/shared/agents';
import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import type { ContextSettings } from '@mangostudio/shared/chat';
import { LOCAL_ENVIRONMENT_ID } from '@mangostudio/shared/environments/values';
import type {
  ExternalAgentTargetId,
  ExternalThreadUsage,
} from '@mangostudio/shared/external-agents';
import type { ModelUnavailableDetails } from '@mangostudio/shared/generation';
import type { WorkspaceSettings } from '@mangostudio/shared/workspaces';
import { type ComponentProps, useCallback, useEffect, useMemo, useState } from 'react';

import type { ComposerThinking } from '@/features/chat/hooks/use-composer-thinking';
import type { ContextInfo, FallbackNotice } from '@/features/generation/types';
import { lazyWorkdirPickerDialog } from '@/features/workspace/LazyWorkdirPickerDialog';
import { WorkspaceRail } from '@/features/workspace/rail/WorkspaceRail';
import { useUserFirstName } from '@/hooks/use-user-first-name';
import { preloadWhenIdle } from '@/lib/idle-preload';

import { ChatPageContent } from './components/ChatPageContent';
import { ChatContextDecisionNotice, ChatFallbackNotice } from './components/ChatPageNotices';
import { DeprecatedModelNotice } from './components/DeprecatedModelNotice';
import { InputBar } from './components/InputBar';
import { InterruptedTurnNotice } from './components/InterruptedTurnNotice';
import { PinnedTodoPanel } from './components/PinnedTodoPanel';
import { useChatHasTurns } from './hooks/use-chat-has-turns';
import { useChatContextControls, useChatPageMessages } from './hooks/use-chat-page-state';
import { requestComposerFocus, setComposerDraft } from './lib/composer-draft-store';
import { findInterruptedTurn } from './lib/interrupted-turn';

interface ChatPageProps {
  chatId: string | null;
  onSubmit: ComponentProps<typeof InputBar>['onSubmit'];
  disabled: boolean;
  isGenerating: boolean;
  /**
   * This page is reading the open chat's reply as it is written. False for a reply
   * it only follows, which another tab, or this one before a reload, started.
   */
  isReplyStreamedHere: boolean;
  onStop: () => void;
  /** Null when the active model has no thinking to configure. */
  thinking: ComposerThinking | null;
  contextInfo?: ContextInfo | null;
  /** Vendor-reported thread usage for the active chat; absent until a turn reports it. */
  threadUsage?: ExternalThreadUsage | null;
  fallbackNotice?: FallbackNotice | null;
  seedContextInfo?: (chatId: string, info: ContextInfo) => void;
  contextSettings: ContextSettings;
  isContextActionPending: boolean;
  /** Names the chat in the toasts of an action that can end after it was left. */
  chatTitle?: string;
  onCompactCurrentChat: () => Promise<void>;
  onStartSummarizedChat: () => Promise<string | undefined>;
  imageToolIntent: boolean;
  onImageToolIntentChange: (active: boolean) => void;
  activeModel?: string | null;
  /**
   * True while the model catalog has not answered. The page renders without
   * it, but nothing that would run a MangoStudio model — a send, an answer to
   * a question, a resume, a compaction — goes out until it has.
   */
  isModelResolving?: boolean;
  selectedAgentId?: string;
  agents?: ReadonlyArray<AgentProfile>;
  isAgentListLoading?: boolean;
  onSelectedAgentIdChange?: (agentId: string) => void;
  /** Read-only here now: the hub names it, and the header owns changing it. */
  environmentId?: string | null;
  workdir?: string | null;
  /** Jumping to another chat from the empty-state hub's uncommitted-work card. */
  onSelectChat?: (chatId: string) => void;
  /** Everything the composer needs to render the right controls for the runner. */
  composer?: ComposerRunnerProps;
  workspaceSettings?: WorkspaceSettings;
  onWorkspacePanelWidthChange?: (width: number) => void;
  isWorkdirPickerOpen?: boolean;
  onOpenWorkdirPicker?: () => void;
  onCloseWorkdirPicker?: () => void;
  onSelectWorkdir?: (path: string) => void | Promise<void>;
  restrictToolsToWorkdirOverride?: boolean | null;
  onRestrictToolsToWorkdirOverrideChange?: (value: boolean | null) => void | Promise<void>;
  onResumeInterruptedTurn: (messageId: string, retryCallIds: string[]) => Promise<void>;
  onDismissInterruptedTurn: (messageId: string) => Promise<void>;
  /** The last send refused because the chat's model has a deprecated provider. */
  modelUnavailable?: ModelUnavailableDetails | null;
  onDismissModelUnavailable?: () => void;
  /**
   * Forks this chat onto the vendor's CLI. Passed in rather than resolved from
   * app context here, because this component is rendered in tests without a
   * provider and a hidden `useApp()` would make every one of them a context
   * test.
   */
  onContinueWithExternalRunner?: (targetId: ExternalAgentTargetId) => void;
  isForkingRunner?: boolean;
  /** False when the vendor CLI the notice would fork onto cannot start a turn. */
  migrationRunnerAvailable?: boolean;
}

/**
 * The runner-shaped half of the composer.
 *
 * Grouped rather than spread across a dozen sibling props: they are one
 * decision — which runner this chat has — and splitting them would let a caller
 * pass an external descriptor alongside a MangoStudio runner.
 */
type ComposerRunnerProps = Pick<
  ComponentProps<typeof InputBar>,
  | 'runner'
  | 'activeModels'
  | 'modelCatalog'
  | 'lockedProvider'
  | 'isModelSelectorDisabled'
  | 'onModelChange'
  | 'onNewChat'
  | 'externalDescriptor'
  | 'externalModel'
  | 'externalEffort'
  | 'externalLevel'
  | 'externalRouting'
  | 'onExternalModelChange'
  | 'onExternalEffortChange'
  | 'onExternalSelectionGone'
  | 'onExternalPermissionsChange'
>;

export function ChatPage({
  chatId,
  onSubmit,
  disabled,
  isGenerating,
  isReplyStreamedHere,
  onStop,
  thinking,
  contextInfo,
  threadUsage = null,
  fallbackNotice,
  seedContextInfo,
  contextSettings,
  isContextActionPending,
  onCompactCurrentChat,
  onStartSummarizedChat,
  chatTitle,
  imageToolIntent,
  onImageToolIntentChange,
  activeModel = null,
  isModelResolving = false,
  selectedAgentId = 'default',
  agents = [],
  isAgentListLoading = false,
  onSelectedAgentIdChange,
  environmentId = null,
  workdir = null,
  onSelectChat,
  composer,
  workspaceSettings = DEFAULT_WORKSPACE_SETTINGS,
  onWorkspacePanelWidthChange,
  isWorkdirPickerOpen = false,
  onOpenWorkdirPicker,
  onCloseWorkdirPicker,
  onSelectWorkdir,
  restrictToolsToWorkdirOverride = null,
  onRestrictToolsToWorkdirOverrideChange,
  onResumeInterruptedTurn,
  onDismissInterruptedTurn,
  modelUnavailable = null,
  onDismissModelUnavailable,
  onContinueWithExternalRunner,
  isForkingRunner = false,
  migrationRunnerAvailable = false,
}: ChatPageProps) {
  // The picker opens by itself for a chat with no folder, so that chat asks for
  // the chunk now; every other chat warms it once the page is quiet, so the
  // folder chip opens it without a fetch.
  useEffect(() => {
    if (!workdir) {
      lazyWorkdirPickerDialog.preload();
      return undefined;
    }
    return preloadWhenIdle([lazyWorkdirPickerDialog.preload]);
  }, [workdir]);
  const { messages, status, older } = useChatPageMessages({ chatId, seedContextInfo });
  // Reads the same query as `messages` above; this is the conservative framing
  // (an unloaded transcript locks) rather than a bare `messages.length > 0`.
  const hasTurns = useChatHasTurns(chatId);
  const interruptedTurn = useMemo(() => findInterruptedTurn(messages), [messages]);
  const userName = useUserFirstName();
  // A starter fills the composer instead of sending: the point of a starter is
  // that you finish the sentence, and a one-click send spends a turn on a
  // prompt nobody read.
  const handleUsePrompt = useCallback(
    (prompt: string) => {
      setComposerDraft(chatId, prompt);
      requestComposerFocus();
    },
    [chatId]
  );
  // An external runner never reads the catalog, so only MangoStudio's turns wait.
  const awaitingModel = isModelResolving && composer?.runner?.kind !== 'external';
  // A compaction names the current model whatever runs the turns, so it waits
  // either way — including the automatic one, which retries once this clears.
  // It also waits for the reply: usage is reported after every step of a turn,
  // and the hub refuses to summarize one that is still being written. The rows
  // cover a reply that another tab, or this one before a reload, started.
  const replyInTranscript = messages.some((message) => message.isGenerating);
  const replyRunning = isGenerating || replyInTranscript;
  const contextActionUnavailable = isModelResolving || replyRunning;
  const contextControls = useChatContextControls({
    chatId,
    chatTitle,
    contextInfo,
    contextSettings,
    // Not a reply this page only follows: every open page would then summarize
    // the chat. Those ask instead, until the page that acts has done it.
    isReplyInProgress: isReplyStreamedHere,
    newestReplyId: messages.filter((message) => message.role === 'ai').at(-1)?.id,
    isContextActionBlocked: isContextActionPending || contextActionUnavailable,
    onCompactCurrentChat,
    onStartSummarizedChat,
  });
  // The automatic action above is held until the model resolves; a turn started
  // meanwhile — even on an external runner — would run before it, or alongside
  // it once the catalog lands.
  const autoContextActionDeferred = isModelResolving && contextControls.isAutoActionDue;
  const turnsHeldForModel = awaitingModel || autoContextActionDeferred;
  const turnsHeld = isContextActionPending || turnsHeldForModel;
  const railShowsTodos = workspaceSettings.sidePanel.visiblePanelIds.includes('todos');
  // Below `lg` the rail is a drawer, and its trigger is a chip in the composer's
  // tool row. The composer owns the slot and the rail draws into it, so the
  // transcript keeps the same edges as the composer instead of leaving a gutter
  // for a button floating over it. State rather than a ref: the rail must
  // re-render when the slot mounts.
  const [railTriggerSlot, setRailTriggerSlot] = useState<HTMLElement | null>(null);

  // The default and the recent folders are paths on Local. The picker of a chat on
  // another machine gets neither, and starts at that machine's home.
  const localFolders =
    (environmentId ?? LOCAL_ENVIRONMENT_ID) === LOCAL_ENVIRONMENT_ID ? workspaceSettings : null;

  return (
    <>
      <div className="flex h-full min-h-0">
        <div className="flex min-w-0 flex-1 flex-col">
          <ChatPageContent
            chatId={chatId}
            messages={messages}
            older={older}
            status={status}
            isGenerating={isGenerating}
            hub={{
              chatId,
              userName,
              workdir,
              environmentId,
              ...(composer?.runner?.kind === 'external'
                ? { activeTargetId: composer.runner.targetId }
                : {}),
              ...(onOpenWorkdirPicker ? { onChooseWorkdir: onOpenWorkdirPicker } : {}),
              ...(onSelectChat ? { onSelectChat } : {}),
              onUsePrompt: handleUsePrompt,
            }}
            onQuestionSubmit={
              isGenerating || disabled || contextControls.requiresDecision || turnsHeld
                ? undefined
                : onSubmit
            }
          />
          {/* The dock opens on an 8px band of canvas: the transcript clips one
              grid step above the first notice or the composer's border, so a
              line cut mid-scroll reads as passing under the dock rather than
              stacked on it. The feed's own bottom padding is the at-rest gap. */}
          <div className="flex shrink-0 flex-col pt-2">
            {/* Only the notices scroll when they outgrow the dock. Two stacked
                callouts are taller than a phone, and a dock that grows with them
                pushes the composer off the screen; capped, the notices scroll in
                place and the composer stays where it is. The cap is tighter on a
                phone, where 60dvh of notice and the composer left about 75px of
                transcript. */}
            <div className="app-scrollbar max-h-[40dvh] overflow-y-auto sm:max-h-[60dvh]">
              {fallbackNotice && <ChatFallbackNotice notice={fallbackNotice} />}
              {modelUnavailable?.reason === 'provider-deprecated' ? (
                <DeprecatedModelNotice
                  details={modelUnavailable}
                  isForking={isForkingRunner}
                  runnerAvailable={migrationRunnerAvailable}
                  onContinueWithRunner={(targetId) => onContinueWithExternalRunner?.(targetId)}
                  onDismiss={() => onDismissModelUnavailable?.()}
                />
              ) : null}
              {contextControls.requiresDecision && (
                <ChatContextDecisionNotice
                  warningMessage={contextControls.warningMessage}
                  isPending={isContextActionPending}
                  summaryActionsDisabled={contextActionUnavailable}
                  onCompact={() => void contextControls.handleCompactClick()}
                  onStartSummarizedChat={() => void contextControls.handleSummarizedChatClick()}
                  onContinue={contextControls.handleContinue}
                />
              )}
              {interruptedTurn && (
                <InterruptedTurnNotice
                  key={interruptedTurn.messageId}
                  messageId={interruptedTurn.messageId}
                  checkpoint={interruptedTurn.checkpoint}
                  disabled={disabled || isGenerating || turnsHeldForModel}
                  onResume={onResumeInterruptedTurn}
                  onDismiss={onDismissInterruptedTurn}
                  // One primary action per dock: while the context decision is
                  // up it holds it, and resuming is the quieter choice.
                  resumeVariant={contextControls.requiresDecision ? 'secondary' : 'primary'}
                />
              )}
            </div>
            {/*
              The rail surfaces todos instead — but only when the user kept that
              panel visible, so the pinned panel stays the fallback rather than
              todos vanishing entirely.
            */}
            {!railShowsTodos ? <PinnedTodoPanel chatId={chatId} /> : null}
            <InputBar
              onSubmit={onSubmit}
              chatId={chatId}
              disabled={disabled}
              submitDisabled={contextControls.requiresDecision || turnsHeld}
              isGenerating={isGenerating}
              onStop={onStop}
              thinking={thinking}
              contextInfo={contextInfo}
              threadUsage={threadUsage}
              imageToolIntent={imageToolIntent}
              onImageToolIntentChange={onImageToolIntentChange}
              activeModel={activeModel}
              selectedAgentId={selectedAgentId}
              agents={agents}
              isAgentListLoading={isAgentListLoading}
              onSelectedAgentIdChange={onSelectedAgentIdChange}
              hasTurns={hasTurns}
              workdir={workdir}
              railTriggerSlotRef={setRailTriggerSlot}
              {...composer}
            />
          </div>
        </div>
        {chatId ? (
          <WorkspaceRail
            key={chatId}
            chatId={chatId}
            workdir={workdir}
            environmentId={environmentId}
            settings={workspaceSettings.sidePanel}
            onWidthChange={onWorkspacePanelWidthChange}
            triggerSlot={railTriggerSlot}
          />
        ) : null}
      </div>
      {isWorkdirPickerOpen && onCloseWorkdirPicker && onSelectWorkdir ? (
        <lazyWorkdirPickerDialog.Overlay
          open
          chatId={chatId ?? undefined}
          environmentId={chatId ? (environmentId ?? undefined) : undefined}
          initialPath={workdir || localFolders?.defaultWorkdir}
          defaultWorkdir={localFolders?.defaultWorkdir}
          recentWorkdirs={localFolders?.recentWorkdirs}
          showRestrictToolsOverride={Boolean(chatId && onRestrictToolsToWorkdirOverrideChange)}
          globalRestrictToolsToWorkdir={workspaceSettings.restrictToolsToWorkdir}
          restrictToolsToWorkdirOverride={restrictToolsToWorkdirOverride}
          onRestrictToolsToWorkdirOverrideChange={onRestrictToolsToWorkdirOverrideChange}
          onSelect={onSelectWorkdir}
          onClose={onCloseWorkdirPicker}
          onLoadFailed={onCloseWorkdirPicker}
        />
      ) : null}
    </>
  );
}
