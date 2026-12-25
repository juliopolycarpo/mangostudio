import {
  type AgentProfile,
  BUILT_IN_DEFAULT_AGENT,
  BUILT_IN_EXPLORE_AGENT,
} from '@mangostudio/shared/agents';
import type { LoadedMessages } from '@mangostudio/shared/i18n';

/**
 * An agent's description in the reader's language: the page's own text for a built-in agent as
 * it ships, and what is stored for one the user wrote or changed.
 *
 * @example agentDescription(agent, t.settings.agents); // 'Perfil padrão, voltado para executar tarefas.'
 */
export function agentDescription(
  { id, description }: Pick<AgentProfile, 'id' | 'description'>,
  { builtInDescriptions }: LoadedMessages<'settings'>['settings']['agents']
): string {
  for (const shipped of [BUILT_IN_DEFAULT_AGENT, BUILT_IN_EXPLORE_AGENT]) {
    if (shipped.id === id && shipped.description === description) {
      return builtInDescriptions[id as keyof typeof builtInDescriptions];
    }
  }
  return description;
}
