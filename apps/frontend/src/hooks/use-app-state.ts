import { useNavigate } from '@tanstack/react-router';
import { useCallback, useRef, useState } from 'react';

import { useChatHasTurns, useChatLastUsedModel } from '@/features/chat/hooks/use-chat-has-turns';
import { useChats } from '@/features/chat/hooks/use-chats';
import { useComposerThinking } from '@/features/chat/hooks/use-composer-thinking';
import { useOptimisticMessages } from '@/features/generation/hooks/use-optimistic-messages';
import { useTextGeneration } from '@/features/generation/hooks/use-text-generation';
import { useSettingsRealtimeInvalidation } from '@/features/settings/hooks/use-settings-realtime';

import { useActiveChatModel } from './use-active-chat-model';
import { useChatContextSync } from './use-chat-context-sync';
import { useChatRouteActions } from './use-chat-route-actions';
import { useExternalTurnRequest } from './use-external-turn-request';
import { useGenerationControls } from './use-generation-controls';
import { useGlobalSettings } from './use-global-settings';
import { useModelCatalog } from './use-model-catalog';
import { useRunnerSelection } from './use-runner-selection';

export function useAppState() {
  // What another tab saves in Settings changes what this one offers, on any page.
  useSettingsRealtimeInvalidation();
  const chats = useChats();
  const catalog = useModelCatalog();
  const settings = useGlobalSettings();
  const navigate = useNavigate();
  const optimistic = useOptimisticMessages();
  const currentChat = chats.currentChat;
  const currentChatHasTurns = useChatHasTurns(chats.currentChatId);
  const runnerSelection = useRunnerSelection({
    currentChatId: chats.currentChatId,
    currentChat,
    currentChatHasTurns,
    updateChat: chats.updateChat,
    defaultWorkdir: settings.workspaceSettings.defaultWorkdir,
    addRecentWorkdir: settings.addRecentWorkdir,
  });

  // Picked before the first message, while there is no chat to store it in.
  const [newChatModel, setNewChatModel] = useState<string | null>(null);
  const lastUsed = useChatLastUsedModel(chats.currentChatId);
  const modelState = useActiveChatModel({
    catalog: catalog.catalog,
    isCatalogResolved: catalog.isResolved,
    currentTextModel: chats.currentChatId ? currentChat?.textModel : newChatModel,
    hasTurns: currentChatHasTurns,
    currentChatModel: currentChat?.model,
    agentModel: runnerSelection.selectedAgent?.model,
    lastUsedModel: lastUsed.lastUsedModel,
    isChoicePending: runnerSelection.isAgentListLoading || lastUsed.isPending,
  });

  // Unknown until the agents load: one of them may set the values itself.
  const thinking = useComposerThinking(
    runnerSelection.isAgentListLoading ? null : modelState.activeProvider,
    runnerSelection.selectedAgent
  );

  // What the chat itself stored, so a model picked for this repository is back
  // after a reload. The hub resolves the per-target default below this, so the
  // composer shows the chat's own choice and nothing is written for merely
  // opening one.
  const {
    externalTurnRequest,
    setExternalTurnRequest,
    reconcileExternalTurnRequest,
    getExternalTurnRequest,
  } = useExternalTurnRequest(chats.currentChatId, {
    ...(currentChat?.runnerModelSelection ? { stored: currentChat.runnerModelSelection } : {}),
    // Handed the chat the pick was made in, and allowed to reject: the hook
    // coalesces a pick into one write and takes the selection back when that
    // write fails.
    persist: (chatId, runnerModelSelection) => chats.updateChat(chatId, { runnerModelSelection }),
  });

  // Read through a ref for the same reason the vendor options are: the send
  // path has to see the runner the composer shows now, not the one it showed
  // when the callback was created.
  //
  // This is the *selected* runner, which is what the turn header should name
  // while the turn streams. It can be ahead of the stored one, because the
  // selector writes optimistically. `whenRunnerPersisted` settles that before the
  // stream opens, and a refused write stops the send, so the hub dispatches on
  // the runner shown here.
  const runnerRef = useRef(runnerSelection.runner);
  runnerRef.current = runnerSelection.runner;
  const getExternalRunnerTargetId = useCallback(() => {
    const runner = runnerRef.current;
    return runner.kind === 'external' ? runner.targetId : undefined;
  }, []);

  /** Null, as `bindNewChat` answers it, stops the send: the chat does not hold what was picked. */
  const bindNewChat = async (chatId: string) => {
    if (newChatModel) {
      try {
        await chats.updateChat(chatId, { textModel: newChatModel });
      } catch {
        return null;
      }
      setNewChatModel(null);
    }
    return runnerSelection.bindNewChat(chatId);
  };

  const textGen = useTextGeneration({
    chats,
    getActiveModel: modelState.getActiveModel,
    isModelResolving: modelState.isModelResolving,
    promptSettings: settings.promptSettings,
    optimistic,
    thinkingEnabled: thinking?.enabled,
    reasoningEffort: thinking?.effort,
    contextSettings: settings.contextSettings,
    chatTitleSettings: settings.chatTitleSettings,
    currentChatId: chats.currentChatId,
    getAgentSelection: () => ({
      agentId: runnerSelection.turnAgentId ?? 'default',
      agentName: runnerSelection.selectedAgent?.name,
    }),
    getExternalTurnRequest,
    getExternalRunnerTargetId,
    whenRunnerPersisted: runnerSelection.whenRunnerPersisted,
    onChatCreated: bindNewChat,
  });
  useChatContextSync(chats.chats, textGen.seedContextInfo);

  const chatActions = useChatRouteActions({
    chats,
    navigate,
    holdWorkdirDefault: runnerSelection.holdWorkdirDefault,
    addRecentWorkdir: settings.addRecentWorkdir,
  });
  const generationControls = useGenerationControls({
    handleRespond: textGen.handleRespond,
    stopGeneration: textGen.handleStop,
  });

  return {
    imageToolIntent: generationControls.imageToolIntent,
    runner: runnerSelection.runner,
    runnerPermissions: runnerSelection.runnerPermissions,
    externalTurnRequest,
    setExternalTurnRequest,
    reconcileExternalTurnRequest,
    selectedAgentId: runnerSelection.selectedAgentId,
    agents: runnerSelection.agents,
    isAgentListLoading: runnerSelection.isAgentListLoading,
    currentWorkdir: runnerSelection.currentWorkdir,
    isWorkdirPickerOpen: runnerSelection.isWorkdirPickerOpen,
    isGenerating: textGen.isGenerating,
    isReplyStreamedHere: textGen.isReplyStreamedHere,
    chats: chats.chats,
    chatPaging: chats.chatPaging,
    chatSearch: chats.chatSearch,
    setChatSearchText: chats.setChatSearchText,
    pinnedChat: chats.pinnedChat,
    currentChatId: chats.currentChatId,
    currentChatTitle: currentChat?.title,
    currentEnvironmentId: currentChat?.environmentId ?? null,
    catalog: catalog.catalog,
    settings,
    activeModels: modelState.activeModels,
    activeModel: modelState.activeModel,
    isModelSelectorDisabled: modelState.isModelSelectorDisabled,
    isModelResolving: modelState.isModelResolving,
    contextInfo: textGen.contextInfo,
    threadUsage: textGen.threadUsage,
    fallbackNotice: textGen.fallbackNotice,
    seedContextInfo: textGen.seedContextInfo,
    contextCache: textGen.contextCache,
    isContextActionPending: textGen.isContextActionPending,
    modelUnavailable: textGen.modelUnavailable,
    dismissModelUnavailable: textGen.dismissModelUnavailable,
    lockedProvider: modelState.lockedProvider,
    thinking,

    setImageToolIntent: generationControls.setImageToolIntent,
    setSelectedAgentId: runnerSelection.setRunnerAgentId,
    setRunnerTarget: runnerSelection.setRunnerTarget,
    setRunnerPermissions: runnerSelection.setRunnerPermissions,
    openWorkdirPicker: runnerSelection.openWorkdirPicker,
    closeWorkdirPicker: runnerSelection.closeWorkdirPicker,
    selectWorkdir: runnerSelection.selectWorkdir,
    updateChat: chats.updateChat,
    deleteChat: chats.deleteChat,
    restrictToolsToWorkdirOverride: currentChat?.restrictToolsToWorkdir ?? null,
    handleNewChat: chatActions.handleNewChat,
    handleRenameChat: chatActions.handleRenameChat,
    handleChangeModel: (model: string) =>
      chats.currentChatId
        ? void chatActions.handleChangeChatModel(chats.currentChatId, model)
        : setNewChatModel(model),
    handleChangeToolRestriction: chatActions.handleChangeToolRestriction,
    handleNewChatWithRunner: chatActions.handleNewChatWithRunner,
    handleNewChatInWorkdir: chatActions.handleNewChatInWorkdir,
    handleSelectChat: chatActions.handleSelectChat,
    handleNavigate: chatActions.handleNavigate,
    handleSubmit: generationControls.handleSubmit,
    handleStop: generationControls.handleStop,
    handleReviewChanges: textGen.handleReviewChanges,
    handleCompactCurrentChat: textGen.handleCompactCurrentChat,
    handleStartSummarizedChat: textGen.handleStartSummarizedChat,
    handleResumeInterruptedTurn: textGen.handleResumeInterruptedTurn,
    handleDismissInterruptedTurn: textGen.handleDismissInterruptedTurn,
    refreshCatalog: catalog.refreshCatalog,
  };
}
