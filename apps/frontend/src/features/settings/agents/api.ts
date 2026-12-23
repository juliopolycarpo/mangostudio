import type {
  AgentMarkdownPreviewBody,
  AgentMarkdownPreviewResponse,
  AgentProfile,
  AgentProfileUpsertBody,
  CreateAgentProfileBody,
  DeleteAgentProfileResponse,
} from '@mangostudio/shared/agents';

import { client } from '@/lib/api-client';
import { unwrapApi } from '@/lib/utils';

export function updateAgentProfile(
  agentId: string,
  body: AgentProfileUpsertBody
): Promise<AgentProfile> {
  return unwrapApi(client.api.settings.agents({ agentId }).put(toMutableAgentBody(body)));
}

export function createAgentProfile(body: CreateAgentProfileBody): Promise<AgentProfile> {
  return unwrapApi(
    client.api.settings.agents.post({
      ...toMutableAgentBody(body),
      ...(body.slug ? { slug: body.slug } : {}),
    })
  );
}

export function deleteAgentProfile(agentId: string): Promise<DeleteAgentProfileResponse> {
  return unwrapApi(client.api.settings.agents({ agentId }).delete());
}

export function previewAgentMarkdown(
  body: AgentMarkdownPreviewBody
): Promise<AgentMarkdownPreviewResponse> {
  return unwrapApi(client.api.settings.agents.preview.post(body));
}

function toMutableAgentBody(body: AgentProfileUpsertBody) {
  return {
    ...body,
    toolNames: [...body.toolNames],
    subagentIds: [...body.subagentIds],
  };
}
