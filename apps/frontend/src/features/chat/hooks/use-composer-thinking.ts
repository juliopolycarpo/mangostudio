import type { AgentProfile } from '@mangostudio/shared/agents';
import {
  clampReasoningEffort,
  type ProviderRuntimeSettings,
} from '@mangostudio/shared/provider-settings';
import type { ProviderType, ReasoningEffort } from '@mangostudio/shared/types';

import {
  useProviderSettings,
  useSaveProviderThinking,
} from '@/features/settings/providers/hooks/use-provider-settings';

/** The composer's thinking chips: what the next turn uses, and how to change it. */
export interface ComposerThinking {
  readonly enabled: boolean;
  readonly effort: ReasoningEffort;
  /** The efforts the provider takes, in the order it lists them. */
  readonly efforts: ReadonlyArray<ReasoningEffort>;
  /** The selected agent sets this value itself, so the provider's setting cannot change it. */
  readonly enabledSetByAgent: boolean;
  readonly effortSetByAgent: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly onEffortChange: (effort: ReasoningEffort) => void;
}

/**
 * Resolves the thinking and effort a turn will use, in the hub's order: a value
 * set on the saved agent, then the provider's setting. The composer shows and
 * sends the same resolved values, and a click saves to the provider.
 *
 * Null while the provider's settings are unknown, or when the provider has no
 * thinking to turn on. The request then leaves both fields out and the hub
 * applies the provider's setting itself.
 *
 * // Usage: const thinking = useComposerThinking(activeProvider, selectedAgent);
 */
export function useComposerThinking(
  provider: ProviderType | null,
  agent: Pick<AgentProfile, 'thinkingEnabled' | 'reasoningEffort'> | null
): ComposerThinking | null {
  const { descriptor } = useProviderSettings(provider);
  const { mutate: save } = useSaveProviderThinking();
  if (!provider || !descriptor?.reasoning.thinkingToggleSupported) return null;

  const { reasoning } = descriptor;
  const settings: Partial<ProviderRuntimeSettings> = descriptor.settings;
  return {
    enabled: agent?.thinkingEnabled ?? settings.thinkingEnabled ?? false,
    effort: clampReasoningEffort(
      agent?.reasoningEffort ?? settings.reasoningEffort ?? reasoning.defaultEffort,
      reasoning
    ),
    efforts: reasoning.supportedEfforts,
    enabledSetByAgent: agent?.thinkingEnabled !== undefined,
    effortSetByAgent: agent?.reasoningEffort !== undefined,
    onToggle: (thinkingEnabled) => save({ provider, change: { thinkingEnabled } }),
    onEffortChange: (reasoningEffort) => save({ provider, change: { reasoningEffort } }),
  };
}
