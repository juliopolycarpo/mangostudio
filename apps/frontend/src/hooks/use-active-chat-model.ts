import { selectChatTextModel } from '@mangostudio/shared/generation/values';
import type { ProviderType } from '@mangostudio/shared/types';
import { useCallback, useMemo } from 'react';

import type { useModelCatalog } from './use-model-catalog';

interface UseActiveChatModelParams {
  readonly catalog: ReturnType<typeof useModelCatalog>['catalog'];
  /** Whether the hub has answered with a catalog yet (`useModelCatalog().isResolved`). */
  readonly isCatalogResolved: boolean;
  readonly currentTextModel?: string | null;
  /** Replies tie a chat to their provider; before the first one, any model may be picked. */
  readonly hasTurns: boolean;
  /** `chat.model`, which a chat created through the API may carry. */
  readonly currentChatModel?: string | null;
  /** The model of the selected agent, when it sets one. */
  readonly agentModel?: string | null;
  /** The model of the chat's newest reply; see `useChatLastUsedModel`. */
  readonly lastUsedModel?: string | null;
  /** True while the agent or the transcript that would name a model is still loading. */
  readonly isChoicePending?: boolean;
}

export function useActiveChatModel({
  catalog,
  isCatalogResolved,
  currentTextModel,
  hasTurns,
  currentChatModel,
  agentModel,
  lastUsedModel,
  isChoicePending = false,
}: UseActiveChatModelParams) {
  const activeModels = catalog.textModels;
  // The order the hub uses, so the composer names the model that answers. A
  // chat's model that left the catalog is kept: the hub refuses it by name.
  const activeModel =
    selectChatTextModel({
      chatTextModel: currentTextModel,
      chatModel: currentChatModel,
      agentModel,
      lastUsedModel,
    }) ??
    activeModels[0]?.modelId ??
    '';
  const getActiveModel = useCallback(() => activeModel, [activeModel]);
  const isModelSelectorDisabled = catalog.status !== 'ready' || activeModels.length === 0;
  // Until the catalog answers, `activeModel` is '' for every chat — not the
  // chat's model, and not a choice anyone made. A turn sent then would run on
  // whatever the hub resolves, not on what the composer is about to show.
  const isModelResolving =
    !isCatalogResolved || (!(currentTextModel || currentChatModel) && isChoicePending);

  const lockedProvider = useMemo((): ProviderType | null => {
    if (!currentTextModel || !hasTurns) return null;
    const modelOption = activeModels.find((model) => model.modelId === currentTextModel);
    return modelOption?.provider ?? null;
  }, [activeModels, currentTextModel, hasTurns]);

  // Whose settings the next turn uses. Unlike `lockedProvider` it is known for
  // a chat with no model stored yet, which runs on the first active model.
  const activeProvider =
    activeModels.find((model) => model.modelId === activeModel)?.provider ?? null;

  return {
    activeModels,
    activeModel,
    getActiveModel,
    isModelSelectorDisabled,
    isModelResolving,
    lockedProvider,
    activeProvider,
  };
}
