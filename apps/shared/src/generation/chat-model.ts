/**
 * Which model answers a chat, in one order for the hub and the composer:
 *
 * 1. the model the request names;
 * 2. the model chosen for this chat (`textModel`, else `model`);
 * 3. the model of the agent that runs the turn;
 * 4. the model the chat last used;
 * 5. otherwise the first available one, which the caller picks.
 *
 * The answer is not checked against the catalog on purpose: a chat whose model
 * is gone must be refused, not moved to another provider with its history.
 */
export interface ChatTextModelSources {
  readonly requestedModel?: string | null;
  readonly chatTextModel?: string | null;
  readonly chatModel?: string | null;
  readonly agentModel?: string | null;
  readonly lastUsedModel?: string | null;
}

// Usage: const modelId = selectChatTextModel({ chatTextModel, agentModel }) ?? models[0]?.modelId;
export function selectChatTextModel(sources: ChatTextModelSources): string | undefined {
  return [
    sources.requestedModel,
    sources.chatTextModel,
    sources.chatModel,
    sources.agentModel,
    sources.lastUsedModel,
  ]
    .map((modelId) => modelId?.trim())
    .find(Boolean);
}
