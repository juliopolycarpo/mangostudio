import type { AgentId, AgentProfile } from '@mangostudio/shared/agents';
import { AgentProfileValidationError, parseAgentMarkdown } from '@mangostudio/shared/agents';

import { AgentSettingsError, normalizeAgentProfile } from '../domain/agent-profile';

export function parseAgentMarkdownProfile(
  markdown: string,
  options: { readonly id: AgentId; readonly path?: string }
): AgentProfile {
  try {
    return normalizeAgentProfile(parseAgentMarkdown(markdown, options));
  } catch (error) {
    if (error instanceof AgentProfileValidationError) {
      throw new AgentSettingsError(error.message, 422, 'VALIDATION');
    }
    throw error;
  }
}
