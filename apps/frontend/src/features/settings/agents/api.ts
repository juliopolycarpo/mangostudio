import type {
  AgentMarkdownPreviewBody,
  AgentMarkdownPreviewResponse,
  AgentProfileUpsertBody,
  CreateAgentProfileBody,
  DeleteAgentProfileResponse,
  StoredAgentProfile,
} from '@mangostudio/shared/agents';

import { client } from '@/lib/api-client';
import { revisionedWriteHeaders, tabWriterHeaders } from '@/lib/realtime/writer-id';
import { unwrapApi } from '@/lib/utils';

/** Replaces an agent. The hub answers 409 when `revision` is no longer the stored one. */
export function updateAgentProfile(
  agentId: string,
  body: AgentProfileUpsertBody,
  revision?: string
): Promise<StoredAgentProfile> {
  return unwrapApi(
    client.api.settings
      .agents({ agentId })
      .put(toMutableAgentBody(body), { headers: revisionedWriteHeaders(revision) })
  );
}

export function createAgentProfile(body: CreateAgentProfileBody): Promise<StoredAgentProfile> {
  return unwrapApi(
    client.api.settings.agents.post(
      {
        ...toMutableAgentBody(body),
        ...(body.slug ? { slug: body.slug } : {}),
      },
      { headers: tabWriterHeaders() }
    )
  );
}

export function deleteAgentProfile(agentId: string): Promise<DeleteAgentProfileResponse> {
  return unwrapApi(
    client.api.settings.agents({ agentId }).delete(undefined, { headers: tabWriterHeaders() })
  );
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
