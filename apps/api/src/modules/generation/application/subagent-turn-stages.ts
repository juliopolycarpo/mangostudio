import type { AgentProfile } from '@mangostudio/shared/agents';
import { isMcpToolName } from '@mangostudio/shared/mcp/tool-naming';
import type { SubagentTracePart } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { createDiagnosticLogger } from '../../../lib/logger';
import { safeJsonParse } from '../../../lib/safe-parse';
import { executeMcpTool } from '../../../services/mcp/tool-bridge';
import { ProviderCredentialRejectedError } from '../../../services/providers/core/provider-credential-rejected';
import { getProvider } from '../../../services/providers/core/provider-registry';
import { buildGenerationConfig } from '../../../services/providers/core/provider-settings-policy';
import { streamAgentTurn } from '../../../services/providers/core/tool-wire-names';
import type {
  AgentTurnRequest,
  AIProvider,
  ToolDefinition,
} from '../../../services/providers/types';
import { getRuntimeClient } from '../../../services/runtime-client/runtime-connection-manager';
import { getSafeEffectiveToolSettings, getTool } from '../../../services/tools';
import { ASK_USER_QUESTION_TOOL_NAME } from '../../../services/tools/builtin/ask-user-question';
import { DELEGATE_TO_AGENT_TOOL_NAME } from '../../../services/tools/builtin/delegate-to-agent';
import {
  GENERATE_IMAGE_TOOL_NAME,
  type GenerateImageToolResult,
  hasFailedImages,
} from '../../../services/tools/builtin/generate-image';
import { TODO_READ_TOOL_NAME, TODO_WRITE_TOOL_NAME } from '../../../services/tools/builtin/todo';
import type {
  EffectiveToolSettings,
  ToolContext,
  WorkdirPolicy,
} from '../../../services/tools/types';
import { parseStringArray } from '../../../utils/json';
import { noteUncheckpointedSource } from '../../file-checkpoints/application/note-uncheckpointed-source';
import { appendSkillsPromptSection } from '../../skills/application/skills-prompt-section';
import { appendWorkdirPromptSection } from '../../workspaces/application/workdir-prompt-section';
import { resolveEnvironmentDisplayName } from './environment-display-name';
import { executeBuiltinTool } from './execute-builtin-tool';
import type { ResolvedAgentRuntime } from './resolve-agent-runtime';
import { resolveAgentRuntime } from './resolve-agent-runtime';
import type { ResolvedModel } from './resolve-model';
import { NoModelAvailableError, resolveModel } from './resolve-model';
import type {
  DelegateToSubagentRequest,
  SubagentRuntimeInput,
  SubagentStatus,
} from './subagent-turn-types';
import {
  SUBAGENT_EMPTY_TEXT_FALLBACK,
  SUBAGENT_FAILED_CODE,
  SUBAGENT_SUMMARIZE_PROMPT,
  SubagentCredentialRejectedError,
  SubagentDelegationError,
  SubagentModelUnavailableError,
  type SubagentRunResult,
} from './subagent-turn-types';
import { toolFailureResult } from './tool-result-utils';
import { describeTurnFailure } from './turn-failure';

const subagentLogger = createDiagnosticLogger('subagent');

type LogValue = string | number | boolean;
type LogMetadata = Record<string, LogValue>;

export function logSubagentEvent(event: string, metadata: LogMetadata): void {
  subagentLogger.warn(event, metadata);
}

export function logSubagentError(event: string, metadata: LogMetadata): void {
  subagentLogger.error(event, metadata);
}

/** Mutable session state threaded through all subagent turn stages. */
export interface SubagentTurnSession {
  readonly input: SubagentRuntimeInput & {
    readonly targetProfile: AgentProfile;
    readonly signal: AbortSignal;
  };
  readonly resolvedModel: ResolvedModel;
  readonly provider: AIProvider;
  readonly runtime: ResolvedAgentRuntime;
  readonly toolDefinitions: ToolDefinition[];
  readonly allowedToolNames: Set<string>;
  readonly prompt: string;
  readonly transcript: Array<{ role: 'assistant' | 'system'; text: string }>;
  /** Every call the model made, added when it starts; `isError` is set when it fails. */
  readonly tools: Array<{ callId: string; name: string; isError?: boolean }>;
  summary: string;
}

/** The pin's model, else the parent's. A refused pin is reported with the agent it belongs to. */
async function resolveSubagentModel(
  input: SubagentRuntimeInput & { readonly targetProfile: AgentProfile }
): Promise<ResolvedModel> {
  const { targetProfile, userId } = input;
  try {
    return await resolveModel({
      requestedModel: targetProfile.model ?? input.parentModelName,
      userId,
      type: 'text',
    });
  } catch (error) {
    // A pinned model outlives the connector or the switch that served it.
    if (
      targetProfile.model &&
      error instanceof NoModelAvailableError &&
      error.details.reason === 'model-removed'
    ) {
      throw new SubagentModelUnavailableError(targetProfile.id, targetProfile.model);
    }
    throw error;
  }
}

/**
 * Resolve model, provider, agent runtime, tool allowlist, and prompt for a
 * subagent turn. Returns the mutable session used by later stages.
 */
export async function prepareSubagentTurn(
  input: SubagentRuntimeInput & {
    readonly targetProfile: AgentProfile;
    readonly signal: AbortSignal;
  }
): Promise<SubagentTurnSession> {
  const resolvedModel = await resolveSubagentModel(input);
  const provider = getProvider(resolvedModel.providerType);
  const [runtimeClient, environmentName] = await Promise.all([
    getRuntimeClient(input.userId, input.environmentId, input.signal),
    resolveEnvironmentDisplayName(input.userId, input.environmentId),
  ]);
  const runtime = await resolveAgentRuntime({
    db: input.db,
    userId: input.userId,
    agentId: input.targetProfile.id,
    provider: provider.providerType,
    profile: input.targetProfile,
    runtimeManifest: runtimeClient.manifest,
    environmentId: input.environmentId,
    environmentName,
  });
  // Subagents can neither delegate further nor ask the human: their turn
  // result flows to the parent model, not the UI, so a question card would
  // never reach the user. The todo tools are also withheld — they operate on
  // the parent chat's single list, so a delegated task would clobber the
  // orchestrating plan.
  const subagentExcludedTools: ReadonlySet<string> = new Set([
    DELEGATE_TO_AGENT_TOOL_NAME,
    ASK_USER_QUESTION_TOOL_NAME,
    TODO_WRITE_TOOL_NAME,
    TODO_READ_TOOL_NAME,
  ]);
  const toolDefinitions = runtime.toolDefinitions.filter(
    (tool) => !subagentExcludedTools.has(tool.name)
  );
  const allowedToolNames = new Set(toolDefinitions.map((tool) => tool.name));
  const prompt = buildSubagentPrompt(input.request);

  const systemPrompt = appendWorkdirPromptSection(
    runtime.effectiveSystemPrompt,
    input.workdir,
    Boolean(input.workdirPolicy?.restricted)
  );

  return {
    input,
    resolvedModel,
    provider,
    runtime: {
      ...runtime,
      effectiveSystemPrompt: await appendSkillsPromptSection(
        input.db,
        input.userId,
        systemPrompt,
        allowedToolNames
      ),
    },
    toolDefinitions,
    allowedToolNames,
    prompt,
    transcript: [],
    tools: [],
    summary: '',
  };
}

/**
 * Re-expresses a provider's rejected-key error in the subagent's terms: which
 * agent, which model and which connector to fix. Any other error comes back
 * unchanged, so the caller can rethrow whatever this returns.
 *
 * The provider adapters know the provider, not the connector, so the connectors
 * are looked up the way routing finds them: rows of that provider that enable the
 * model. When several do, all are named, since the adapter's key resolution may
 * have picked any of them.
 *
 * Naming the connector is best effort: this runs inside the failure path, so a
 * failing lookup must not replace the rejection with a generic failure. It falls
 * back to an unnamed connector and keeps the typed code.
 */
export async function attributeCredentialRejection(
  session: SubagentTurnSession,
  error: unknown
): Promise<unknown> {
  if (!(error instanceof ProviderCredentialRejectedError)) return error;
  const { input, resolvedModel } = session;
  const connectorNames = await findConnectorNamesForModel(session, error.provider).catch(
    (lookupError: unknown) => {
      logSubagentError('connector_lookup_failed', {
        chatId: input.chatId,
        userId: input.userId,
        targetAgentId: input.targetProfile.id,
        provider: error.provider,
        message: lookupError instanceof Error ? lookupError.message : String(lookupError),
      });
      return [];
    }
  );
  return new SubagentCredentialRejectedError(
    input.targetProfile.id,
    resolvedModel.modelId,
    error.provider,
    error.status,
    connectorNames
  );
}

async function findConnectorNamesForModel(
  session: SubagentTurnSession,
  provider: string
): Promise<string[]> {
  const { input, resolvedModel } = session;
  const rows = await input.db
    .selectFrom('secret_metadata')
    .select(['name', 'enabledModels'])
    .where('provider', '=', provider)
    .where('configured', '=', 1)
    .where((eb) => eb.or([eb('userId', '=', input.userId), eb('userId', 'is', null)]))
    .execute();
  return rows
    .filter((row) => parseStringArray(row.enabledModels).includes(resolvedModel.modelId))
    .map((row) => row.name);
}

/** Provider state after the stream loop completes, for downstream recovery. */
export interface SubagentStreamLoopResult {
  readonly providerState: string | null;
  /**
   * Results of the last tool calls when the turn limit was reached before the
   * model saw them. The provider state ends in those calls, so the next request
   * must answer them.
   */
  readonly unansweredToolResults: AgentTurnRequest['toolResults'];
}

/**
 * Run the agent-stream tool loop: stream provider events, execute tool calls,
 * and accumulate transcript/tools/summary on the session. Returns the final
 * provider state for the recovery stage.
 */
export async function runSubagentStreamLoop(
  session: SubagentTurnSession
): Promise<SubagentStreamLoopResult> {
  const { input, resolvedModel, runtime, toolDefinitions, provider } = session;
  const maxTurns = Math.min(
    input.request.maxTurns ?? input.settings.defaultMaxTurns,
    input.settings.defaultMaxTurns
  );
  let toolResults: AgentTurnRequest['toolResults'];
  let providerState: string | null = null;
  let isFirstIteration = true;

  for (let iteration = 0; iteration < maxTurns; iteration++) {
    assertSubagentActive(input.signal);
    const pendingCalls = new Map<string, { name: string; argsStr: string }>();
    let turnCompleted = false;
    // Scoped to the iteration: a tool round between two thoughts separates them.
    let openReasoningEntry: { role: 'system'; text: string } | undefined;

    for await (const event of streamAgentTurn(provider, {
      userId: input.userId,
      modelName: resolvedModel.modelId,
      agentId: runtime.profile.id,
      agentRuntimeHash: runtime.runtimeHash,
      systemPrompt: runtime.effectiveSystemPrompt,
      history: [],
      prompt: isFirstIteration ? session.prompt : undefined,
      toolResults,
      toolDefinitions,
      providerState,
      signal: input.signal,
      modelCapabilities: resolvedModel.capabilities,
      generationConfig: buildGenerationConfig(runtime.runtimeSettings),
    })) {
      assertSubagentActive(input.signal);
      // Reasoning arrives per token. The stored trace is embedded in the parent
      // message row that every checkpoint rewrites, so a run of consecutive
      // deltas is one transcript entry; any other event ends the run.
      if (event.type === 'reasoning_delta') {
        if (event.text) {
          if (openReasoningEntry) {
            openReasoningEntry.text += event.text;
          } else {
            openReasoningEntry = { role: 'system', text: event.text };
            session.transcript.push(openReasoningEntry);
          }
        }
        continue;
      }
      openReasoningEntry = undefined;
      if (event.type === 'assistant_text_delta') {
        session.summary += event.text;
        input.onEvent?.({ type: 'text', agentId: runtime.profile.id, text: event.text });
      }
      if (event.type === 'tool_call_started') {
        pendingCalls.set(event.callId, { name: event.name ?? '', argsStr: '' });
        input.onEvent?.({
          type: 'tool_call_started',
          agentId: runtime.profile.id,
          toolCallId: event.callId,
          name: event.name ?? '',
        });
      }
      if (event.type === 'tool_call_arguments_delta') {
        const call = pendingCalls.get(event.callId);
        if (call) call.argsStr += event.delta;
      }
      if (event.type === 'tool_call_completed') {
        pendingCalls.set(event.callId, { name: event.name, argsStr: event.arguments });
      }
      if (event.type === 'turn_completed') {
        providerState = event.providerState ?? null;
        turnCompleted = true;
      }
      if (event.type === 'turn_error') {
        throw new SubagentDelegationError(event.error, SUBAGENT_FAILED_CODE);
      }
    }

    // Without a completed turn the provider state is the previous one, which
    // these tool results still belong to.
    if (!turnCompleted) break;
    toolResults = undefined;
    if (pendingCalls.size === 0) break;
    toolResults = await executeSubagentTools({
      calls: pendingCalls,
      db: input.db,
      userId: input.userId,
      chatId: input.chatId,
      environmentId: input.environmentId,
      assistantMessageId: input.assistantMessageId,
      allowedToolNames: session.allowedToolNames,
      settingsByToolName: runtime.toolSettingsByName,
      tools: session.tools,
      workdir: input.workdir,
      workdirPolicy: input.workdirPolicy,
      signal: input.signal,
      // The child's messages are never shown, so its images go to the parent's.
      onImageGenerated: (image) => input.onEvent?.({ type: 'image_generated', image }),
    });
    isFirstIteration = false;
  }

  return { providerState, unansweredToolResults: toolResults };
}

/** What the follow-up turn wrote, and why it stopped when it failed. */
export interface SubagentSummaryRecovery {
  readonly text: string;
  readonly error?: string;
}

/**
 * Run a follow-up summarize turn when the model ran tools and either wrote no
 * text or reached its turn limit before it saw the last results, which go out
 * with this request. Appends nothing to the session: the orchestrator decides
 * whether to merge the text into the summary.
 */
export async function recoverSubagentSummary(
  session: SubagentTurnSession,
  { providerState, unansweredToolResults }: SubagentStreamLoopResult
): Promise<SubagentSummaryRecovery> {
  const { input, runtime } = session;
  const metadata = {
    chatId: input.chatId,
    userId: input.userId,
    agentId: runtime.profile.id,
    toolCallCount: session.tools.length,
  };

  logSubagentEvent(
    unansweredToolResults ? 'turn_limit_reached' : 'provider_completed_without_text',
    metadata
  );
  const { rawMessage, ...recovery } = await streamSubagentSummarizeTurn(
    session,
    providerState,
    unansweredToolResults
  );
  if (recovery.error !== undefined) {
    logSubagentError('summarize_turn_failed', {
      ...metadata,
      message: rawMessage ?? recovery.error,
    });
  } else if (recovery.text.trim()) {
    logSubagentEvent('summarize_turn_recovered', {
      ...metadata,
      summaryLength: recovery.text.length,
    });
  }
  return recovery;
}

/**
 * Enforce a non-empty summary, append the assistant message to the transcript,
 * and build the {@link SubagentRunResult}. With `summaryError` the run failed at
 * its last step: the result says so and still tells which tools ran, because
 * what they changed stays.
 */
export function assembleSubagentResult(
  session: SubagentTurnSession,
  durationMs: number,
  summaryError?: string
): SubagentRunResult {
  const trimmedSummary =
    summaryError === undefined
      ? enforceSubagentSummary(session.summary.trim(), session.tools)
      : describeFailure(`Subagent could not write its final summary: ${summaryError}`, session);
  session.transcript.push({ role: 'assistant', text: trimmedSummary });
  return createRunResult({
    profile: session.runtime.profile,
    error: summaryError,
    summary: trimmedSummary,
    messages: session.transcript,
    tools: session.tools,
    modelName: session.resolvedModel.modelId,
    durationMs,
  });
}

// -- Shared helpers (used by stages and the outer runner) -------------------

function enforceSubagentSummary(summary: string, tools: ReadonlyArray<{ name: string }>): string {
  const trimmed = summary.trim();
  if (trimmed) return trimmed;
  if (tools.length === 0) return SUBAGENT_EMPTY_TEXT_FALLBACK;
  return `${SUBAGENT_EMPTY_TEXT_FALLBACK} ${describeExecutedTools(tools)}`;
}

/** The failure, then what the run had done by then, so the parent model does not repeat it. */
function describeFailure(failure: string, session?: SubagentTurnSession): string {
  const tools = session?.tools ?? [];
  const text = session?.summary.trim();
  return [
    failure,
    ...(tools.length > 0 ? [describeExecutedTools(tools)] : []),
    ...(text ? [`Text before the failure:\n${text}`] : []),
  ].join('\n');
}

function describeExecutedTools(tools: ReadonlyArray<{ name: string }>): string {
  const names = tools.map((tool) => tool.name).filter(Boolean);
  const unique = Array.from(new Set(names));
  const shown = unique.slice(0, 8);
  const suffix = unique.length > shown.length ? ` (+${unique.length - shown.length} more)` : '';
  return `Tools executed: ${shown.join(', ')}${suffix}.`;
}

export function enforceSubagentRunResult(result: SubagentRunResult): SubagentRunResult {
  const summary = enforceSubagentSummary(result.summary, result.tools);
  const messages = result.messages.some(
    (message) => message.role === 'assistant' && message.text.trim()
  )
    ? result.messages
    : [...result.messages, { role: 'assistant' as const, text: summary }];
  const trace = {
    ...result.trace,
    summary,
    messages,
    ...(result.trace.lastMessage ? {} : { lastMessage: summary }),
  };
  return {
    ...result,
    summary,
    messages,
    trace,
    toolCallCount: result.tools.length,
  };
}

function createRunResult(input: {
  readonly profile: AgentProfile;
  readonly summary: string;
  readonly messages: ReadonlyArray<{ role: 'assistant' | 'system'; text: string }>;
  readonly tools: ReadonlyArray<{ callId: string; name: string; isError?: boolean }>;
  readonly modelName?: string;
  readonly durationMs: number;
  /** Set when the run failed. */
  readonly error?: string;
}): SubagentRunResult {
  const status = input.error === undefined ? 'completed' : 'failed';
  const trace = createTracePart({
    profile: input.profile,
    status,
    summary: input.summary,
    messages: input.messages,
    tools: input.tools,
    error: input.error,
  });
  return {
    agentId: input.profile.id,
    agentName: input.profile.name,
    status,
    summary: input.summary,
    messages: input.messages,
    toolCallCount: input.tools.length,
    tools: input.tools,
    modelName: input.modelName,
    durationMs: input.durationMs,
    ...(input.error === undefined
      ? {}
      : { error: { code: SUBAGENT_FAILED_CODE, message: input.error } }),
    trace,
  };
}

/**
 * Builds the result of a run that threw, was stopped or ran out of time. It keeps
 * what the session did until then: tools that ran have changed what they changed.
 * Without a session the run failed before its first model call.
 */
export function createFailedResult(input: {
  readonly profile: AgentProfile;
  readonly session?: SubagentTurnSession;
  readonly status: Exclude<SubagentStatus, 'completed'>;
  readonly code: string;
  readonly message: string;
  readonly durationMs: number;
}): SubagentRunResult {
  const summary = describeFailure(input.message, input.session);
  // Copies: a child abandoned at its deadline may still be writing to the session.
  const tools = structuredClone(input.session?.tools ?? []);
  const messages = [
    ...structuredClone(input.session?.transcript ?? []),
    { role: 'assistant' as const, text: summary },
  ];
  const trace = createTracePart({
    profile: input.profile,
    status: input.status,
    summary,
    messages,
    tools,
    error: input.message,
  });
  return {
    agentId: input.profile.id,
    agentName: input.profile.name,
    status: input.status,
    summary,
    messages,
    toolCallCount: tools.length,
    tools,
    modelName: input.session?.resolvedModel.modelId,
    durationMs: input.durationMs,
    error: { code: input.code, message: input.message },
    trace,
  };
}

function createTracePart(input: {
  readonly profile: AgentProfile;
  readonly status: SubagentStatus;
  readonly summary: string;
  readonly messages: ReadonlyArray<{ role: 'assistant' | 'system'; text: string }>;
  readonly tools: ReadonlyArray<{ callId: string; name: string; isError?: boolean }>;
  readonly error?: string;
}): SubagentTracePart {
  const summaryText = input.summary.trim();
  const lastMessage =
    [...input.messages].reverse().find((message) => message.text.trim())?.text ??
    (summaryText ? summaryText : undefined);
  return {
    type: 'subagent_trace',
    toolCallId: '',
    agentId: input.profile.id,
    agentName: input.profile.name,
    status: input.status,
    summary: input.summary,
    toolCallCount: input.tools.length,
    ...(lastMessage ? { lastMessage } : {}),
    messages: input.messages,
    tools: input.tools,
    ...(input.error ? { error: input.error } : {}),
  };
}

// -- Private helpers (stage-local) -----------------------------------------

function buildSubagentPrompt(request: DelegateToSubagentRequest): string {
  const sections = [
    `Task:\n${request.task}`,
    'Response requirements:\n- Always end with a concise, plain-text summary of your findings.\n- If you only used tools, summarise the tool outcomes instead of returning an empty response.\n- Do not finish immediately after tool calls without a final summary.',
  ];
  if (request.context) sections.push(`Context:\n${request.context}`);
  if (request.expectedOutput) sections.push(`Expected output:\n${request.expectedOutput}`);
  return sections.join('\n\n');
}

/**
 * One follow-up streaming turn that makes the subagent write its final text.
 * `toolChoice: 'none'` keeps it from answering with another tool call. A
 * provider failure is returned with the text written so far; an abort and a
 * rejected key are thrown, as in the tool loop. `rawMessage` is for the hub log only.
 */
async function streamSubagentSummarizeTurn(
  { input, provider, resolvedModel, runtime, toolDefinitions }: SubagentTurnSession,
  providerState: string | null,
  toolResults: AgentTurnRequest['toolResults']
): Promise<SubagentSummaryRecovery & { rawMessage?: string }> {
  let text = '';
  try {
    for await (const event of streamAgentTurn(provider, {
      userId: input.userId,
      modelName: resolvedModel.modelId,
      agentId: runtime.profile.id,
      agentRuntimeHash: runtime.runtimeHash,
      systemPrompt: runtime.effectiveSystemPrompt,
      history: [],
      prompt: SUBAGENT_SUMMARIZE_PROMPT,
      toolResults,
      toolDefinitions,
      toolChoice: 'none',
      providerState,
      signal: input.signal,
      modelCapabilities: resolvedModel.capabilities,
      generationConfig: buildGenerationConfig(runtime.runtimeSettings, {
        parallelToolCallsEnabled: false,
      }),
    })) {
      assertSubagentActive(input.signal);
      if (event.type === 'assistant_text_delta') {
        text += event.text;
        input.onEvent?.({ type: 'text', agentId: runtime.profile.id, text: event.text });
      }
      if (event.type === 'turn_error') throw new Error(event.error);
      if (event.type === 'turn_completed') break;
    }
  } catch (error) {
    if (input.signal.aborted || error instanceof ProviderCredentialRejectedError) throw error;
    const { message, rawMessage } = describeTurnFailure(error);
    return { text, error: message, rawMessage };
  }
  return { text };
}

// Migrated from ESLint
async function executeSubagentTools(input: {
  readonly calls: ReadonlyMap<string, { name: string; argsStr: string }>;
  readonly db: Kysely<Database>;
  readonly userId: string;
  readonly chatId: string;
  readonly environmentId: string;
  readonly assistantMessageId?: string;
  readonly workdir?: string;
  readonly workdirPolicy?: WorkdirPolicy;
  readonly allowedToolNames: ReadonlySet<string>;
  readonly settingsByToolName: ReadonlyMap<string, EffectiveToolSettings>;
  readonly tools: Array<{ callId: string; name: string; isError?: boolean }>;
  readonly signal: AbortSignal;
  readonly onImageGenerated: ToolContext['onImageGenerated'];
}): Promise<NonNullable<AgentTurnRequest['toolResults']>> {
  return Promise.all(
    Array.from(input.calls.entries()).map(async ([callId, call]) => {
      let result: unknown;
      let isError = false;
      const startedAt = Date.now();
      const toolRecord: SubagentTurnSession['tools'][number] = { callId, name: call.name };
      input.tools.push(toolRecord);
      logSubagentEvent('tool_call', {
        chatId: input.chatId,
        userId: input.userId,
        callId,
        tool: call.name,
        argsBytes: call.argsStr.length,
      });
      try {
        if (call.name === DELEGATE_TO_AGENT_TOOL_NAME) {
          throw new SubagentDelegationError(
            'Subagents cannot delegate to other agents.',
            'MAX_DEPTH'
          );
        }
        if (!input.allowedToolNames.has(call.name)) {
          throw new SubagentDelegationError(
            `Tool "${call.name}" is not allowed for this subagent.`,
            'TOOL_NOT_ALLOWED'
          );
        }
        if (isMcpToolName(call.name)) {
          if (input.settingsByToolName.get(call.name)?.enabled === false) {
            throw new SubagentDelegationError(
              `Tool "${call.name}" is disabled for this user.`,
              'TOOL_NOT_ALLOWED'
            );
          }
          // A subagent's uncheckpointed writes are the delegating turn's to
          // report, exactly as its checkpointed ones are. Builtins record
          // themselves from `executeTool`; MCP tools have no registration to
          // declare it on, so they are named here.
          await noteUncheckpointedSource(
            { chatId: input.chatId, assistantMessageId: input.assistantMessageId, db: input.db },
            'mcp'
          );
          const mcpResult = await executeMcpTool(
            input.db,
            input.userId,
            call.name,
            safeJsonParse(call.argsStr) ?? {},
            { signal: input.signal, toolCallId: callId, environmentId: input.environmentId }
          );
          if (mcpResult.isError) {
            result = { error: mcpResult.contentText };
            isError = true;
          } else {
            result = mcpResult.contentText;
          }
        } else {
          const tool = getTool(call.name);
          if (!tool)
            throw new SubagentDelegationError(`Unknown tool: "${call.name}"`, 'UNKNOWN_TOOL');
          const effectiveSettings = getSafeEffectiveToolSettings(
            tool,
            input.settingsByToolName.get(call.name)
          );
          result = await executeBuiltinTool(
            { tool, effectiveSettings },
            safeJsonParse(call.argsStr) ?? {},
            {
              userId: input.userId,
              chatId: input.chatId,
              environmentId: input.environmentId,
              // A subagent's file mutations belong to the delegating turn, so they
              // land in the same per-message checkpoint the Revert affordance uses.
              assistantMessageId: input.assistantMessageId,
              db: input.db,
              workdir: input.workdir,
              workdirPolicy: input.workdirPolicy,
              parameters: {},
              // Same signal the MCP branch above already forwards. Without it a
              // builtin a subagent runs — `generate_image` among them — keeps its
              // provider request in flight after the delegating turn is stopped,
              // which is the hard kill this signal exists to replace.
              signal: input.signal,
              onImageGenerated: input.onImageGenerated,
            }
          );
          // The image tool reports missing images in its result, not by throwing, because
          // the images it did make have to reach the model too.
          if (call.name === GENERATE_IMAGE_TOOL_NAME) {
            isError = hasFailedImages(result as GenerateImageToolResult);
          }
        }
      } catch (error) {
        result = toolFailureResult(error);
        isError = true;
      }

      if (isError) toolRecord.isError = true;
      logSubagentEvent(isError ? 'tool_error' : 'tool_completed', {
        chatId: input.chatId,
        userId: input.userId,
        callId,
        tool: call.name,
        durationMs: Date.now() - startedAt,
      });
      return {
        callId,
        name: call.name,
        result: stringifySubagentToolResult(result),
        isError,
      };
    })
  );
}

function assertSubagentActive(signal: AbortSignal): void {
  if (signal.aborted) throw new SubagentDelegationError('Subagent aborted.', 'ABORTED');
}

function stringifySubagentToolResult(result: unknown): string {
  const serialized = JSON.stringify(result);
  return typeof serialized === 'string' ? serialized : 'null';
}
