import type { AgentId, AgentProfile } from '@mangostudio/shared/agents';
import type { MultiAgentSettings } from '@mangostudio/shared/app-settings';
import { DEFAULT_WORKSPACE_SETTINGS } from '@mangostudio/shared/app-settings';
import type { ContextSettings } from '@mangostudio/shared/chat';
import type { ToolIntent } from '@mangostudio/shared/generation';
import type { PromptSettings } from '@mangostudio/shared/prompt-rules';
import type { ProviderRuntimeSettings } from '@mangostudio/shared/provider-settings';
import type { ProviderType, ReasoningEffort } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import {
  getProvider,
  getProviderForModel,
} from '../../../services/providers/core/provider-registry';
import type { AIProvider, ToolDefinition } from '../../../services/providers/types';
import { getRuntimeClient } from '../../../services/runtime-client/runtime-connection-manager';
import { DELEGATE_TO_AGENT_TOOL_NAME } from '../../../services/tools/builtin/delegate-to-agent';
import { GENERATE_IMAGE_TOOL_NAME } from '../../../services/tools/builtin/generate-image';
import type { WorkdirPolicy } from '../../../services/tools/types';
import { getAppSettings } from '../../app-settings/application/app-settings-service';
import { getOwnedChatOrThrow } from '../../chats/domain/chat-ownership';
import type { OwnedChatRecord } from '../../chats/infrastructure/chat-repository';
import { chatHasUserMessage } from '../../messages/infrastructure/message-repository';
import {
  composeTextTurnRules,
  type TextTurnPromptRules,
} from '../../prompt-rules/application/prompt-composer';
import { appendSkillsPromptSection } from '../../skills/application/skills-prompt-section';
import { appendTodosPromptSection } from '../../todos/application/todos-prompt-section';
import {
  buildWorkdirPolicy,
  resolveEffectiveRestrictToolsToWorkdir,
} from '../../workspaces/application/workdir-policy';
import { appendWorkdirPromptSection } from '../../workspaces/application/workdir-prompt-section';
import { shouldExposeDelegateTool } from './delegate-tool-availability';
import { resolveEnvironmentDisplayName } from './environment-display-name';
import { resolveAgentRuntime, type ResolvedAgentRuntime } from './resolve-agent-runtime';
import { type ResolvedModel, resolveModel } from './resolve-model';
import { resolveRunnerAgentProfile } from './resolve-runner-agent';
import { assertTextTurnHasContent, normalizeTextTurnAttachmentIds } from './text-turn-content';

export interface TurnContextInput {
  chatId: string;
  userId: string;
  /** The owned chat binding recorded by a keyed admission. */
  admittedChat?: OwnedChatRecord;
  prompt: string;
  attachmentIds?: string[];
  model?: string;
  /** Clients still send it; the agent's own prompt is the base, so it is not read. */
  systemPrompt?: string;
  promptSettings?: PromptSettings;
  thinkingEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  maxToolIterations?: number;
  contextSettings?: ContextSettings;
  toolIntent?: ToolIntent;
  agentId?: AgentId;
  resolvedAgentProfile?: AgentProfile;
  signal?: AbortSignal;
  resolvedModel?: ResolvedModel;
}

export interface TurnContext {
  chatId: string;
  userId: string;
  environmentId: string;
  prompt: string;
  attachmentIds: string[];
  workdir: string | undefined;
  workdirPolicy: WorkdirPolicy | undefined;
  resolvedModel: ResolvedModel;
  provider: AIProvider;
  agentRuntime: ResolvedAgentRuntime;
  multiAgentSettings: MultiAgentSettings;
  toolDefinitions: ToolDefinition[];
  allowedToolNames: Set<string>;
  delegateToolAvailable: boolean;
  effectiveSystemPrompt: string | undefined;
  /**
   * The system prompt before the sections that differ between turns: the
   * first-turn rule files, the Create images hint and the todo list. Used for
   * the continuation hash, because hashing them would degrade stateful
   * continuation to replay on the second turn, around every turn that asks for
   * an image, and on nearly every turn of agent work.
   */
  continuationSystemPrompt: string | undefined;
  /** The user's rule files for this turn; the caller wraps the user prompt with them. */
  promptRules: TextTurnPromptRules;
}

export async function resolveTurnContext(
  input: TurnContextInput,
  db: Kysely<Database>
): Promise<TurnContext> {
  const chat = input.admittedChat ?? (await getOwnedChatOrThrow(input.chatId, input.userId, db));
  const attachmentIds = normalizeTextTurnAttachmentIds(input.attachmentIds);
  assertTextTurnHasContent(input.prompt, attachmentIds);

  const runnerAgent = input.resolvedAgentProfile
    ? { agentId: input.resolvedAgentProfile.id, profile: input.resolvedAgentProfile }
    : await resolveRunnerAgentProfile({
        db,
        userId: input.userId,
        runner: chat.runner,
        agentId: input.agentId,
      });
  const requestedAgentId = runnerAgent.agentId;
  const resolvedAgentProfile = runnerAgent.profile;
  const resolvedModel =
    input.resolvedModel ??
    (await resolveModel({
      requestedModel: input.model ?? resolvedAgentProfile.model,
      userId: input.userId,
      type: 'text',
    }));

  const { modelId, providerType } = resolvedModel;

  const provider = providerType
    ? getProvider(providerType)
    : await getProviderForModel(modelId, input.userId);
  const {
    workdir,
    workdirPolicy,
    agentRuntime,
    multiAgentSettings,
    delegateToolAvailable,
    toolDefinitions,
    allowedToolNames,
  } = await resolveTurnToolRuntime(
    {
      chat,
      userId: input.userId,
      agentId: requestedAgentId,
      profile: resolvedAgentProfile,
      provider: provider.providerType,
      requestRuntimeSettings: getRequestRuntimeSettings(provider.providerType, input),
    },
    db
  );

  const promptRules = composeTextTurnRules({
    settings: input.promptSettings,
    baseSystemPrompt: agentRuntime.effectiveSystemPrompt,
    // Without settings there is no rule whose frequency this could decide.
    isFirstTurn:
      input.promptSettings !== undefined && !(await chatHasUserMessage(input.chatId, db)),
  });
  let effectiveSystemPrompt = appendWorkdirPromptSection(
    promptRules.stableSystemPrompt,
    workdir,
    Boolean(workdirPolicy?.restricted)
  );
  effectiveSystemPrompt = await appendSkillsPromptSection(
    db,
    input.userId,
    effectiveSystemPrompt,
    allowedToolNames
  );
  const continuationSystemPrompt = effectiveSystemPrompt;
  if (promptRules.firstTurnSystemRules) {
    effectiveSystemPrompt = effectiveSystemPrompt
      ? `${effectiveSystemPrompt}\n\n${promptRules.firstTurnSystemRules}`
      : promptRules.firstTurnSystemRules;
  }
  if (
    provider.generateAgentTurnStream &&
    input.toolIntent === 'image_generation_requested' &&
    allowedToolNames.has(GENERATE_IMAGE_TOOL_NAME)
  ) {
    const hint =
      'The user explicitly clicked Create images for this turn. Use the image generation tool when appropriate.';
    effectiveSystemPrompt = effectiveSystemPrompt ? `${effectiveSystemPrompt}\n\n${hint}` : hint;
  }
  effectiveSystemPrompt = await appendTodosPromptSection(
    db,
    input.userId,
    input.chatId,
    effectiveSystemPrompt,
    allowedToolNames
  );

  return {
    chatId: input.chatId,
    userId: input.userId,
    environmentId: chat.environmentId,
    prompt: input.prompt,
    attachmentIds,
    workdir,
    workdirPolicy,
    resolvedModel,
    provider,
    agentRuntime,
    multiAgentSettings,
    toolDefinitions,
    allowedToolNames,
    delegateToolAvailable,
    effectiveSystemPrompt,
    continuationSystemPrompt,
    promptRules,
  };
}

export interface TurnToolRuntimeInput {
  chat: OwnedChatRecord;
  userId: string;
  agentId: AgentId;
  profile: AgentProfile;
  provider: ProviderType;
  requestRuntimeSettings?: Partial<ProviderRuntimeSettings>;
}

export interface TurnToolRuntime {
  workdir: string | undefined;
  workdirPolicy: WorkdirPolicy | undefined;
  agentRuntime: ResolvedAgentRuntime;
  multiAgentSettings: MultiAgentSettings;
  delegateToolAvailable: boolean;
  toolDefinitions: ToolDefinition[];
  allowedToolNames: Set<string>;
}

/**
 * Everything a turn needs to decide which tools may run and under what limits:
 * the agent's resolved runtime for this chat's machine, the workdir policy, and
 * the allow-list. It needs no model or prompt, so a tool-only turn (a user's
 * retry of one call) resolves the same allow-list and settings a model turn does.
 *
 * // Usage: const { agentRuntime, allowedToolNames } = await resolveTurnToolRuntime(input, db);
 */
export async function resolveTurnToolRuntime(
  input: TurnToolRuntimeInput,
  db: Kysely<Database>
): Promise<TurnToolRuntime> {
  const { chat } = input;
  const workdir = chat.workdir ?? undefined;
  const [runtimeClient, environmentName] = await Promise.all([
    getRuntimeClient(input.userId, chat.environmentId),
    resolveEnvironmentDisplayName(input.userId, chat.environmentId),
  ]);

  const [agentRuntime, appSettings] = await Promise.all([
    resolveAgentRuntime({
      db,
      userId: input.userId,
      agentId: input.agentId,
      provider: input.provider,
      requestRuntimeSettings: input.requestRuntimeSettings,
      profile: input.profile,
      runtimeManifest: runtimeClient.manifest,
      environmentId: chat.environmentId,
      environmentName,
    }),
    getAppSettings(db, input.userId),
  ]);

  const multiAgentSettings = appSettings.multiAgentSettings;
  const restrictToolsToWorkdir = resolveEffectiveRestrictToolsToWorkdir(
    appSettings.workspaceSettings?.restrictToolsToWorkdir ??
      DEFAULT_WORKSPACE_SETTINGS.restrictToolsToWorkdir,
    chat.restrictToolsToWorkdir
  );
  const workdirPolicy = buildWorkdirPolicy(workdir, restrictToolsToWorkdir);
  const delegateToolAvailable = shouldExposeDelegateTool({
    profile: agentRuntime.profile,
    settings: multiAgentSettings,
  });

  const toolDefinitions = agentRuntime.toolDefinitions.filter(
    (tool) => tool.name !== DELEGATE_TO_AGENT_TOOL_NAME || delegateToolAvailable
  );
  const allowedToolNames = new Set(toolDefinitions.map((tool) => tool.name));
  return {
    workdir,
    workdirPolicy,
    agentRuntime,
    multiAgentSettings,
    delegateToolAvailable,
    toolDefinitions,
    allowedToolNames,
  };
}

function getRequestRuntimeSettings(
  provider: ProviderType,
  input: TurnContextInput
): Partial<ProviderRuntimeSettings> {
  return {
    provider,
    ...(input.thinkingEnabled !== undefined ? { thinkingEnabled: input.thinkingEnabled } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.maxToolIterations !== undefined
      ? { maxToolIterations: input.maxToolIterations }
      : {}),
    ...(input.contextSettings?.providerCompactionEnabled !== undefined
      ? { providerCompactionEnabled: input.contextSettings.providerCompactionEnabled }
      : {}),
  };
}
