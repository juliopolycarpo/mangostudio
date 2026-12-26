import type { AgentProfile } from '@mangostudio/shared/agents';
import { isAgentId } from '@mangostudio/shared/agents';
import type { MultiAgentSettings } from '@mangostudio/shared/app-settings';
import type { McpElicitationPart } from '@mangostudio/shared/mcp';
import { isMcpToolName } from '@mangostudio/shared/mcp/tool-naming';
import type { ToolExecutionSnapshot } from '@mangostudio/shared/tool-executions';
import type { McpMediaPart, MessagePart, QuestionPart, TodoPart } from '@mangostudio/shared/types';
import type { Kysely } from 'kysely';

import type { Database } from '../../../db/types';
import { classifyMcpCallFailure } from '../../../services/mcp/call-failure';
import {
  bindElicitationSink,
  cancelPendingElicitations,
  type McpElicitationCancelReason,
  type McpElicitationStatusEvent,
  releaseElicitationSink,
} from '../../../services/mcp/elicitation-registry';
import { persistMcpMediaParts } from '../../../services/mcp/rich-content';
import {
  executeResolvedMcpTool,
  type ResolvedMcpToolExecution,
  resolveMcpCallTimeoutMs,
  resolveMcpToolExecution,
} from '../../../services/mcp/tool-bridge';
import { isAbortError } from '../../../services/runtime-client/remote-error-details';
import { executeTool, getSafeEffectiveToolSettings, getTool } from '../../../services/tools';
import { getRequiredString } from '../../../services/tools/arg-parsing';
import {
  ASK_USER_QUESTION_TOOL_NAME,
  parseAskUserQuestionArgs,
} from '../../../services/tools/builtin/ask-user-question';
import {
  DELEGATE_TO_AGENT_TOOL_NAME,
  parseDelegateArgs,
} from '../../../services/tools/builtin/delegate-to-agent';
import {
  GENERATE_IMAGE_TOOL_NAME,
  type GenerateImageToolResult,
  hasFailedImages,
} from '../../../services/tools/builtin/generate-image';
import { TODO_WRITE_TOOL_NAME, type TodoToolResult } from '../../../services/tools/builtin/todo';
import {
  resolveEffectiveToolTimeoutMs,
  ToolExecutionTimedOutError,
} from '../../../services/tools/execution-timeout';
import type {
  EffectiveToolSettings,
  GeneratedToolImage,
  RegisteredTool,
  WorkdirPolicy,
} from '../../../services/tools/types';
import { noteUncheckpointedSource } from '../../file-checkpoints/application/note-uncheckpointed-source';
import { setTurnWait } from './active-turn-registry';
import { shouldExposeDelegateTool } from './delegate-tool-availability';
import {
  type DelegateToSubagentRequest,
  runSubagentTurn,
  SubagentDelegationError,
  type SubagentProgressEvent,
  type SubagentRunResult,
} from './subagent-runner';
import { isSubagentRunResult } from './subagent-turn-types';
import {
  subagentStatusToTerminal,
  ToolExecutionLifecycle,
  type ToolExecutionTransitionEvent,
  ToolPolicyError,
} from './tool-execution-lifecycle';
import {
  errorToToolMessage,
  parseToolArgs,
  stringifyToolResult,
  toolFailureResult,
} from './tool-result-utils';
import { classifyToolRetrySafety } from './tool-retry-safety';

interface StandardToolExecution {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  resultStr: string;
  isError: boolean;
  /** Terminal lifecycle snapshot the execution owner recorded for this call. */
  execution: ToolExecutionSnapshot;
  subagentTrace?: Extract<MessagePart, { type: 'subagent_trace' }>;
  /** Persisted rich media (images, files) an MCP tool call produced. */
  mcpMedia?: McpMediaPart[];
  /** Mid-call MCP form elicitations presented while the tool was awaited. */
  mcpElicitations?: McpElicitationPart[];
  /** Questions an ask_user_question call presented, rendered as a chat card. */
  questionPart?: QuestionPart;
  /** Snapshot of the list a todo_write call produced, rendered as a checklist. */
  todoPart?: TodoPart;
}

interface ShapedToolExecutionResult {
  providerResult: unknown;
  resultStr: string;
  questionPart?: QuestionPart;
  todoPart?: TodoPart;
}

export interface DelegationRuntime {
  db: Kysely<Database>;
  userId: string;
  chatId: string;
  environmentId: string;
  /** Delegating turn's assistant message; subagent mutations share its checkpoint. */
  assistantMessageId?: string;
  parentAgentProfile: AgentProfile;
  parentModelName: string;
  workdir?: string;
  workdirPolicy?: WorkdirPolicy;
  settings: MultiAgentSettings;
  signal?: AbortSignal;
  state: { subagentCallCount: number };
  onEvent?: (event: ToolStreamEvent) => void;
}

/**
 * The subset of stream events emitted by the tool-execution layer: generic
 * system notices plus subagent delegation progress. The full streamTextTurn
 * union is a superset, so these flow through unchanged, except
 * `subagent_image`, which becomes an image of the delegating message.
 */
export type ToolStreamEvent =
  | { type: 'system_event'; event: string; detail: string }
  | ToolExecutionTransitionEvent
  | { type: 'mcp_elicitation'; part: McpElicitationPart }
  | ({ type: 'mcp_elicitation_status' } & McpElicitationStatusEvent)
  | { type: 'subagent_started'; callId: string; agentId: string; agentName: string; task: string }
  | { type: 'subagent_image'; callId: string; image: GeneratedToolImage }
  | { type: 'subagent_text'; callId: string; agentId: string; text: string }
  | {
      type: 'subagent_tool_call_started';
      callId: string;
      agentId: string;
      toolCallId: string;
      name: string;
    }
  | {
      type: 'subagent_completed';
      callId: string;
      agentId: string;
      agentName: string;
      summary: string;
      toolCallCount: number;
    }
  | { type: 'subagent_failed'; callId: string; agentId: string; agentName?: string; error: string };

export type ToolExecutionProgressItem =
  | { kind: 'event'; event: ToolStreamEvent }
  | { kind: 'execution'; execution: StandardToolExecution };

/** A call that has just moved to `running` and is about to start. */
export interface ToolStartMarker {
  callId: string;
  name: string;
  /** The `running` snapshot the call's lifecycle holds. */
  execution: ToolExecutionSnapshot;
}

export interface StandardToolExecutionContext {
  userId: string;
  chatId: string;
  environmentId: string;
  assistantMessageId?: string;
  workdir?: string;
  workdirPolicy?: WorkdirPolicy;
  settingsByToolName: ReadonlyMap<string, EffectiveToolSettings>;
  allowedToolNames: ReadonlySet<string>;
  delegationRuntime?: DelegationRuntime;
  /** Required to route `mcp__` tool calls to their owning server. */
  db?: Kysely<Database>;
  signal?: AbortSignal;
  /** Mid-flight progress (subagent + MCP elicitation) into the SSE turn. */
  onEvent?: (event: ToolStreamEvent) => void;
  /**
   * Awaited after a call that is not a plain read (`classifyToolRetrySafety`) moves to
   * `running` and before it starts. It must resolve only once that `running` state is
   * committed durably, so a crash cannot leave a call that ran recorded as not started.
   * A rejection means the marker could not be written: the call fails and never starts.
   */
  beforeToolStart?: (call: ToolStartMarker) => Promise<void>;
}

type PreparedStandardToolCall =
  | {
      kind: 'mcp';
      db: Kysely<Database>;
      target: ResolvedMcpToolExecution;
    }
  | {
      kind: 'delegation';
      runtime: DelegationRuntime;
    }
  | {
      kind: 'builtin';
      tool: RegisteredTool;
      effectiveSettings: EffectiveToolSettings;
    };

export async function* executeStandardToolCallsWithProgress(
  calls: ReadonlyArray<[string, { name: string; argsStr: string }]>,
  context: StandardToolExecutionContext
): AsyncGenerator<ToolExecutionProgressItem> {
  // No calls means no completion callbacks ever fire, so the queue would never
  // close and `yield* queue` would hang. Exit before arming the queue.
  if (calls.length === 0) return;

  const queue = createAsyncQueue<ToolExecutionProgressItem>();
  let remaining = calls.length;

  for (const [callId, call] of calls) {
    const onEvent = (event: ToolStreamEvent) => queue.push({ kind: 'event', event });
    const runtime = context.delegationRuntime
      ? {
          ...context.delegationRuntime,
          onEvent,
        }
      : undefined;
    // The lifecycle is announced as queued before the call is scheduled, so
    // consumers see every call enter the pipeline even when it never starts.
    const lifecycle = new ToolExecutionLifecycle(callId, call.name, onEvent);
    lifecycle.emitQueued();
    void executeStandardToolCall(callId, call.name, call.argsStr, lifecycle, {
      ...context,
      onEvent,
      delegationRuntime: runtime,
    })
      .then((execution) => queue.push({ kind: 'execution', execution }))
      .catch((error: unknown) =>
        queue.push({
          kind: 'execution',
          execution: createFailedToolExecution(callId, call.name, call.argsStr, lifecycle, error),
        })
      )
      .finally(() => {
        remaining -= 1;
        if (remaining === 0) queue.close();
      });
  }

  yield* queue;
}

async function executeStandardToolCall(
  callId: string,
  name: string,
  argsStr: string,
  lifecycle: ToolExecutionLifecycle,
  context: StandardToolExecutionContext
): Promise<StandardToolExecution> {
  const args = parseToolArgs(argsStr);
  let result: unknown;
  let isError = false;
  let didThrow = false;
  let thrownError: unknown;
  let shapedResult: ShapedToolExecutionResult;
  let subagentTrace: Extract<MessagePart, { type: 'subagent_trace' }> | undefined;
  let mcpMedia: McpMediaPart[] | undefined;
  let mcpElicitations: McpElicitationPart[] | undefined;

  try {
    const prepared = await prepareStandardToolCall(name, context);
    const timeoutMs = resolvePreparedToolTimeoutMs(prepared);
    lifecycle.start(timeoutMs, classifyToolRetrySafety(name));
    await recordToolStartBeforeRunning(name, callId, lifecycle, context);
    if (prepared.kind === 'mcp') {
      // Builtins record themselves from `executeTool`, off their declared
      // metadata. MCP tools never become a `RegisteredTool`, so this is the
      // only place the class can be named — and every call counts, because the
      // hub cannot know whether a foreign tool writes.
      await noteUncheckpointedSource(context, 'mcp');
      const mcpResult = await executeMcpToolCall(callId, args, lifecycle, context, prepared);
      result = mcpResult.result;
      isError = mcpResult.isError;
      mcpMedia = mcpResult.mediaParts;
      mcpElicitations = mcpResult.elicitationParts;
    } else if (prepared.kind === 'delegation') {
      result = await executeDelegationToolCall(
        callId,
        parseDelegationRequest(args),
        prepared.runtime
      );
    } else {
      const timeoutController = new AbortController();
      const parentSignal = context.signal;
      const onParentAbort = () => timeoutController.abort(parentSignal?.reason);
      if (parentSignal) {
        if (parentSignal.aborted) timeoutController.abort(parentSignal.reason);
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }

      try {
        const toolPromise = executeTool(
          name,
          args,
          {
            userId: context.userId,
            chatId: context.chatId,
            environmentId: context.environmentId,
            assistantMessageId: context.assistantMessageId,
            db: context.db,
            workdir: context.workdir,
            workdirPolicy: context.workdirPolicy,
            parameters: {},
            signal: timeoutController.signal,
          },
          prepared.effectiveSettings,
          prepared
        );

        // Tools that enforce their own timeout (e.g. shells) are not wrapped,
        // because a second, equally-long timer can win the race and reject
        // before the tool has finished killing and reaping its child process.
        result = prepared.tool.settings.managesOwnTimeout
          ? await toolPromise
          : await withToolTimeout(toolPromise, name, timeoutMs, timeoutController);
      } finally {
        parentSignal?.removeEventListener('abort', onParentAbort);
      }
    }
    if (isSubagentRunResult(result)) {
      subagentTrace = createSubagentTraceForTool(callId, result);
      isError = result.status !== 'completed';
    }
    // A sub-agent's image call runs here. The tool reports missing images in its result, not by
    // throwing, because the images it did make have to reach the model too.
    if (name === GENERATE_IMAGE_TOOL_NAME) {
      isError = hasFailedImages(result as GenerateImageToolResult);
    }
    // Result shaping is deliberately part of the fallible execution region.
    // A malformed successful result must fail before the terminal snapshot is
    // chosen, otherwise persisted lifecycle state can disagree with isError.
    shapedResult = shapeToolExecutionResult(callId, name, args, result, isError);
  } catch (error) {
    result = toolFailureResult(error);
    shapedResult = {
      providerResult: result,
      resultStr: stringifyToolResult(result),
    };
    isError = true;
    didThrow = true;
    thrownError = error;
  }

  // Exactly one terminal transition, applied after every fallible execution
  // and shaping step but before the result is surfaced.
  if (didThrow) {
    lifecycle.fail(thrownError, context.signal);
  } else if (isSubagentRunResult(result)) {
    const terminal = subagentStatusToTerminal(result.status);
    lifecycle.transition(terminal.status, terminal.reasonCode);
  } else {
    lifecycle.transition(isError ? 'failed' : 'succeeded', isError ? 'execution_error' : undefined);
  }

  return {
    callId,
    name,
    args,
    result: shapedResult.providerResult,
    resultStr: shapedResult.resultStr,
    isError,
    execution: lifecycle.current,
    ...(subagentTrace ? { subagentTrace } : {}),
    ...(mcpMedia?.length ? { mcpMedia } : {}),
    ...(mcpElicitations?.length ? { mcpElicitations } : {}),
    ...(shapedResult.questionPart ? { questionPart: shapedResult.questionPart } : {}),
    ...(shapedResult.todoPart ? { todoPart: shapedResult.todoPart } : {}),
  };
}

/**
 * Waits for the write-ahead `running` marker of a call that may change something,
 * so the tool never starts ahead of its record. Read-only calls skip it. The turn
 * signal is checked on both sides of the wait: a cancel that lands while the marker
 * is being written must not start the tool. That leaves a `running` marker for a
 * call that never ran, which recovery reads as an unknown outcome and the model
 * verifies, the safe direction.
 */
async function recordToolStartBeforeRunning(
  name: string,
  callId: string,
  lifecycle: ToolExecutionLifecycle,
  context: StandardToolExecutionContext
): Promise<void> {
  if (!context.beforeToolStart || classifyToolRetrySafety(name) === 'safe_read') return;
  context.signal?.throwIfAborted();
  await context.beforeToolStart({ callId, name, execution: lifecycle.current });
  context.signal?.throwIfAborted();
}

function shapeToolExecutionResult(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  isError: boolean
): ShapedToolExecutionResult {
  const providerResult = isSubagentRunResult(result) ? createSubagentToolResult(result) : result;
  const questionPart =
    name === ASK_USER_QUESTION_TOOL_NAME && !isError ? createQuestionPart(callId, args) : undefined;
  const todoPart =
    name === TODO_WRITE_TOOL_NAME && !isError ? createTodoPart(callId, result) : undefined;

  return {
    providerResult,
    resultStr: stringifyToolResult(providerResult),
    ...(questionPart ? { questionPart } : {}),
    ...(todoPart ? { todoPart } : {}),
  };
}

/**
 * The wall-clock budget each kind of call runs under, read from the same place
 * that arms its timer so the lifecycle snapshot records what is enforced.
 */
function resolvePreparedToolTimeoutMs(prepared: PreparedStandardToolCall): number {
  switch (prepared.kind) {
    case 'mcp':
      return resolveMcpCallTimeoutMs(prepared.target.server);
    case 'delegation':
      return prepared.runtime.settings.timeoutMs;
    case 'builtin':
      return resolveEffectiveToolTimeoutMs(prepared.tool, prepared.effectiveSettings);
  }
}

/** Resolves every policy decision before a call is marked as running. */
async function prepareStandardToolCall(
  name: string,
  context: StandardToolExecutionContext
): Promise<PreparedStandardToolCall> {
  if (!context.allowedToolNames.has(name)) {
    throw new ToolPolicyError(`Tool "${name}" is not allowed for this agent.`, 'not_allowed');
  }

  if (isMcpToolName(name)) {
    if (!context.db) {
      throw new ToolPolicyError(`Tool "${name}" is not available in this context.`, 'not_allowed');
    }
    if (context.settingsByToolName.get(name)?.enabled === false) {
      throw new ToolPolicyError(`Tool "${name}" is disabled for this user.`, 'tool_disabled');
    }
    try {
      return {
        kind: 'mcp',
        db: context.db,
        target: await resolveMcpToolExecution(
          context.db,
          context.userId,
          name,
          context.environmentId
        ),
      };
    } catch (error) {
      throw new ToolPolicyError(errorToToolMessage(error), 'unknown_tool');
    }
  }

  const tool = getTool(name);
  if (!tool) throw new ToolPolicyError(`Unknown tool: "${name}"`, 'unknown_tool');
  const effectiveSettings = getSafeEffectiveToolSettings(
    tool,
    context.settingsByToolName.get(name)
  );
  if (!effectiveSettings.enabled) {
    throw new ToolPolicyError(`Tool "${name}" is disabled for this user.`, 'tool_disabled');
  }

  const runtime = context.delegationRuntime;
  if (name === DELEGATE_TO_AGENT_TOOL_NAME && runtime) {
    return { kind: 'delegation', runtime };
  }
  return { kind: 'builtin', tool, effectiveSettings };
}

/**
 * Routes a namespaced `mcp__<slug>__<tool>` call to the bridge. The per-call
 * timeout comes from the server row (SDK-enforced, so a timed-out request is
 * actually cancelled); a user-disabled tool is rejected before any connect.
 * Rich content blocks of a successful call are persisted as media parts.
 */
async function executeMcpToolCall(
  callId: string,
  args: Record<string, unknown>,
  lifecycle: ToolExecutionLifecycle,
  context: StandardToolExecutionContext,
  prepared: Extract<PreparedStandardToolCall, { kind: 'mcp' }>
): Promise<{
  result: unknown;
  isError: boolean;
  mediaParts?: McpMediaPart[];
  elicitationParts?: McpElicitationPart[];
}> {
  const elicitationParts: McpElicitationPart[] = [];
  let openForms = 0;
  bindElicitationSink(
    context.userId,
    prepared.target.server.id,
    callId,
    (part) => {
      elicitationParts.push(part);
      openForms += 1;
      setTurnWait(context.chatId, part.elicitationId, true);
      // The call is now blocked on user input; it resumes when the
      // elicitation reaches a terminal status.
      lifecycle.transition('awaiting_user');
      context.onEvent?.({ type: 'mcp_elicitation', part });
    },
    (statusEvent) => {
      openForms -= 1;
      // Another of the call's forms may still be waiting.
      if (openForms === 0) lifecycle.transition('running');
      setTurnWait(context.chatId, statusEvent.elicitationId, false);
      context.onEvent?.({ type: 'mcp_elicitation_status', ...statusEvent });
    }
  );

  let cancelReason: McpElicitationCancelReason = 'tool_finished';
  try {
    const mcpResult = await executeResolvedMcpTool(context.userId, prepared.target, args, {
      signal: context.signal,
      toolCallId: callId,
    });
    // MCP tools usually report failure in CallToolResult (`isError: true`)
    // rather than throwing; treat that the same as a thrown tool failure for
    // any elicitation left pending when the call returns.
    const { isError } = mcpResult;
    if (isError) cancelReason = 'tool_failed';
    const mediaParts = isError
      ? undefined
      : await persistMcpMediaParts(mcpResult.content, {
          db: prepared.db,
          userId: context.userId,
          chatId: context.chatId,
          toolCallId: callId,
          serverSlug: prepared.target.parsed.serverSlug,
          toolName: prepared.target.parsed.toolName,
        });
    return {
      result: isError ? { error: mcpResult.contentText } : mcpResult.contentText,
      isError,
      ...(mediaParts?.length ? { mediaParts } : {}),
      ...(elicitationParts.length ? { elicitationParts } : {}),
    };
  } catch (error) {
    cancelReason = classifyMcpElicitationCancelReason(error, context.signal);
    throw error;
  } finally {
    releaseElicitationSink(context.userId, prepared.target.server.id, callId);
    cancelPendingElicitations(
      elicitationParts.map((part) => part.elicitationId),
      cancelReason
    );
  }
}

/**
 * Maps a thrown MCP call failure to the terminal reason exposed to elicitations.
 * Abort precedence mirrors `classifyToolExecutionFailure`: MCP SDK aborts can
 * surface as RequestTimeout, so the parent turn signal is authoritative.
 */
export function classifyMcpElicitationCancelReason(
  error: unknown,
  parentSignal?: AbortSignal
): McpElicitationCancelReason {
  if (isAbortError(error) || parentSignal?.aborted) return 'turn_aborted';
  const failure = classifyMcpCallFailure(error);
  if (failure === 'timeout') return 'tool_timeout';
  if (failure === 'server_closed') return 'server_closed';
  return 'tool_failed';
}

export function createDelegationRuntime(
  input: Omit<DelegationRuntime, 'onEvent'>
): DelegationRuntime | undefined {
  if (
    !shouldExposeDelegateTool({
      profile: input.parentAgentProfile,
      settings: input.settings,
    })
  ) {
    return undefined;
  }
  return input;
}

async function executeDelegationToolCall(
  callId: string,
  request: DelegateToSubagentRequest,
  runtime: DelegationRuntime
): Promise<SubagentRunResult> {
  if (runtime.state.subagentCallCount >= runtime.settings.maxSubagentCalls) {
    throw new SubagentDelegationError('Maximum subagent calls per turn reached.', 'MAX_CALLS');
  }

  runtime.state.subagentCallCount += 1;
  runtime.onEvent?.({
    type: 'system_event',
    event: 'subagent_delegation_started',
    detail: `call=${callId} target=${request.agentId}`,
  });

  let result: SubagentRunResult;
  try {
    result = await runSubagentTurn({
      db: runtime.db,
      userId: runtime.userId,
      chatId: runtime.chatId,
      environmentId: runtime.environmentId,
      assistantMessageId: runtime.assistantMessageId,
      workdir: runtime.workdir,
      workdirPolicy: runtime.workdirPolicy,
      parentAgentProfile: runtime.parentAgentProfile,
      parentModelName: runtime.parentModelName,
      settings: runtime.settings,
      request,
      depth: 0,
      signal: runtime.signal,
      onEvent: (event) => runtime.onEvent?.(toSubagentStreamEvent(callId, event)),
    });
  } catch (error) {
    // A refusal before the run starts has announced the delegation but no run
    // that could report its own end, so the card is closed here.
    reportDelegationFailure(callId, request.agentId, error, runtime);
    throw error;
  }

  runtime.onEvent?.({
    type: 'system_event',
    event:
      result.status === 'completed'
        ? 'subagent_delegation_completed'
        : 'subagent_delegation_failed',
    detail: `call=${callId} target=${result.agentId} status=${result.status} durationMs=${result.durationMs}`,
  });

  return result;
}

function reportDelegationFailure(
  callId: string,
  agentId: string,
  error: unknown,
  runtime: DelegationRuntime
): void {
  runtime.onEvent?.({
    type: 'system_event',
    event: 'subagent_delegation_failed',
    detail: `call=${callId} target=${agentId} status=failed`,
  });
  runtime.onEvent?.({
    type: 'subagent_failed',
    callId,
    agentId,
    error: error instanceof Error ? error.message : String(error),
  });
}

function toSubagentStreamEvent(callId: string, event: SubagentProgressEvent): ToolStreamEvent {
  switch (event.type) {
    case 'started':
      return {
        type: 'subagent_started',
        callId,
        agentId: event.agentId,
        agentName: event.agentName,
        task: event.task,
      };
    case 'text':
      return { type: 'subagent_text', callId, agentId: event.agentId, text: event.text };
    case 'image_generated':
      return { type: 'subagent_image', callId, image: event.image };
    case 'tool_call_started':
      return {
        type: 'subagent_tool_call_started',
        callId,
        agentId: event.agentId,
        toolCallId: event.toolCallId,
        name: event.name,
      };
    case 'completed':
      return {
        type: 'subagent_completed',
        callId,
        agentId: event.agentId,
        agentName: event.agentName,
        summary: event.summary,
        toolCallCount: event.toolCallCount,
      };
    case 'failed':
      return {
        type: 'subagent_failed',
        callId,
        agentId: event.agentId,
        agentName: event.agentName,
        error: event.error,
      };
  }
}

function parseDelegationRequest(args: Record<string, unknown>): DelegateToSubagentRequest {
  const rawAgentId = getRequiredString(args.agentId, 'agentId');
  if (!isAgentId(rawAgentId)) {
    throw new SubagentDelegationError(
      `Invalid delegation target agent id "${rawAgentId}".`,
      'INVALID_AGENT_ID'
    );
  }
  return { ...parseDelegateArgs(args), agentId: rawAgentId };
}

function createSubagentTraceForTool(
  callId: string,
  result: SubagentRunResult
): Extract<MessagePart, { type: 'subagent_trace' }> {
  return {
    type: 'subagent_trace',
    toolCallId: callId,
    agentId: result.agentId,
    agentName: result.agentName,
    status: result.status,
    summary: result.summary,
    toolCallCount: result.toolCallCount,
    ...(result.trace.lastMessage ? { lastMessage: result.trace.lastMessage } : {}),
    messages: result.trace.messages,
    tools: result.trace.tools,
    ...(result.trace.events ? { events: result.trace.events } : {}),
    ...(result.trace.error ? { error: result.trace.error } : {}),
  };
}

function createSubagentToolResult(result: SubagentRunResult): Record<string, unknown> {
  return {
    agentId: result.agentId,
    agentName: result.agentName,
    status: result.status,
    summary: result.summary,
    toolCallCount: result.toolCallCount,
    durationMs: result.durationMs,
    ...(result.error ? { error: result.error.message } : {}),
  };
}

/**
 * Rebuilds the question card payload from the args a successful
 * ask_user_question execution already validated.
 */
function createQuestionPart(callId: string, args: Record<string, unknown>): QuestionPart {
  return {
    type: 'question',
    toolCallId: callId,
    questions: parseAskUserQuestionArgs(args).questions,
  };
}

/**
 * Builds the checklist snapshot from a successful todo_write result, which
 * already carries the validated, persisted list.
 */
function createTodoPart(callId: string, result: unknown): TodoPart {
  const { todos } = result as TodoToolResult;
  return { type: 'todo', toolCallId: callId, todos };
}

function createFailedToolExecution(
  callId: string,
  name: string,
  argsStr: string,
  lifecycle: ToolExecutionLifecycle,
  error: unknown
): StandardToolExecution {
  lifecycle.fail(error);
  const result = { error: errorToToolMessage(error) };
  return {
    callId,
    name,
    args: parseToolArgs(argsStr),
    result,
    resultStr: stringifyToolResult(result),
    isError: true,
    execution: lifecycle.current,
  };
}

function createAsyncQueue<T>(): AsyncIterable<T> & {
  push: (item: T) => void;
  close: () => void;
} {
  const items: T[] = [];
  const waiters: Array<(result: IteratorResult<T>) => void> = [];
  let closed = false;

  return {
    push(item: T) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter({ value: item, done: false });
        return;
      }
      items.push(item);
    },
    close() {
      closed = true;
      while (waiters.length > 0) {
        waiters.shift()?.({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<T>> {
          const item = items.shift();
          if (item !== undefined) return Promise.resolve({ value: item, done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
}

function withToolTimeout<T>(
  promise: Promise<T>,
  name: string,
  timeoutMs: number,
  abortController?: AbortController
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abortController?.abort();
      reject(new ToolExecutionTimedOutError(`Tool "${name}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}
