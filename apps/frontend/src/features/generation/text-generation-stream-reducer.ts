import type { Message } from '@mangostudio/shared/chat';
import type {
  ExternalAgentError,
  ExternalAgentRemedy,
  ExternalAgentTargetId,
  ExternalThreadUsage,
  ExternalTurnTerminalReason,
  ExternalTurnWaitCause,
  ExternalUsage,
} from '@mangostudio/shared/external-agents';
import {
  canAddExternalNotice,
  externalActivityStatusForTerminal,
  externalNoticePart,
  lastContentIndex,
  unansweredApprovalSourceForTerminal,
} from '@mangostudio/shared/external-agents/values';
import type { StreamChunk } from '@mangostudio/shared/streaming';
import type {
  ExternalActivityPart,
  ExternalTurnPart,
  GeneratedImagePart,
  MessagePart,
  SubagentTraceEvent,
  SubagentTraceEventName,
} from '@mangostudio/shared/types';

interface TextGenerationStreamReducerOptions {
  readonly pendingSubagentName: string;
}

interface CreateTextGenerationStreamStateOptions {
  readonly userMessageId: string;
  readonly aiMessageId: string;
}

export interface TextGenerationStreamMessageUpdate {
  readonly targetMessageId: string;
  readonly patch: Partial<Message>;
}

export interface TextGenerationStreamState {
  readonly text: string;
  readonly parts: MessagePart[];
  readonly currentUserMessageId: string;
  readonly currentAiMessageId: string;
  readonly receivedServerUserMessageId: boolean;
  readonly receivedServerAiMessageId: boolean;
  /**
   * Where in `parts` the reasoning phase an external turn opened sits, until
   * `external_reasoning_ended` closes it.
   *
   * Mirrors `ExternalTurnTranscript`'s `#openThinking`, by index rather than
   * by reference because this state is rebuilt on every chunk. The vendor's
   * own statement of where the turn is — see `reduceExternalTurnCompleted`.
   */
  readonly openExternalThinkingIndex: number | null;
  readonly userMessageUpdate: TextGenerationStreamMessageUpdate | null;
  readonly aiMessageUpdate: TextGenerationStreamMessageUpdate | null;
  /**
   * Whether some chunk has already taken the assistant row off `isGenerating`.
   *
   * Not every stream ends with one: a cancelled turn is closed by
   * `finalizeInterruptedTurn`, which yields no `done`. The caller reads this to
   * decide whether the row still needs a terminal patch once the stream returns.
   */
  readonly sealed: boolean;
  /** Cumulative thread usage from the vendor — separate from per-turn `usage` on the turn part. */
  readonly threadUsage: ExternalThreadUsage | null;
}

interface ParsedSubagentEvent {
  readonly callId: string;
  readonly agentId?: string;
  readonly event: SubagentTraceEventName;
  readonly detail?: string;
}

const SUBAGENT_SYSTEM_EVENTS: Readonly<Record<string, SubagentTraceEventName>> = {
  subagent_delegation_started: 'delegation_started',
  subagent_delegation_completed: 'delegation_completed',
  subagent_delegation_failed: 'delegation_failed',
};

/** Creates the initial reducer state for one streamed text generation turn.
 * Usage: `const state = createTextGenerationStreamState({ userMessageId, aiMessageId })`
 */
export function createTextGenerationStreamState({
  userMessageId,
  aiMessageId,
}: CreateTextGenerationStreamStateOptions): TextGenerationStreamState {
  return {
    text: '',
    parts: [],
    currentUserMessageId: userMessageId,
    currentAiMessageId: aiMessageId,
    receivedServerUserMessageId: false,
    receivedServerAiMessageId: false,
    openExternalThinkingIndex: null,
    userMessageUpdate: null,
    aiMessageUpdate: null,
    threadUsage: null,
    sealed: false,
  };
}

/**
 * Settles every `generated_image` part still at `generating` onto `error`.
 *
 * A card only moves off `generating` when its `image_generation_completed` or
 * `image_generation_failed` event arrives, so any stream that ends before those
 * are read — a torn-down reader, a dropped socket, a provider that threw —
 * leaves it pulsing with nothing left to settle it. Returns `parts` unchanged
 * when none is pending, so a caller can tell "nothing to write" from "wrote the
 * same array".
 *
 * Usage: `const parts = settleUnfinishedImageParts(state.parts, t.errors.imageGenerationInterrupted)`
 */
export function settleUnfinishedImageParts(parts: MessagePart[], error: string): MessagePart[] {
  if (!parts.some(isUnfinishedImagePart)) return parts;
  return parts.map((part) =>
    isUnfinishedImagePart(part) ? { ...part, status: 'error' as const, error } : part
  );
}

function isUnfinishedImagePart(part: MessagePart): part is GeneratedImagePart {
  return part.type === 'generated_image' && part.status === 'generating';
}

/**
 * Marks a still-active vendor turn record terminal when the reader ends before
 * the vendor's own terminal chunk does.
 *
 * The turn record is the second piece of evidence `isRunning` consults — it
 * survives `isGenerating: false`, so without this a killed or dropped external
 * stream keeps the row on `working` and its actions hidden forever. The reason
 * is provisional by the same contract as the rest of the local seal: the next
 * transcript read replaces the part with the server's own record. Returns the
 * same state when no active turn record exists, mirroring
 * `settleUnfinishedImageParts`'s same-array contract.
 *
 * @example
 * streamState = settleUnfinishedExternalTurn(streamState, 'cancelled-by-user');
 */
export function settleUnfinishedExternalTurn(
  state: TextGenerationStreamState,
  reason: ExternalTurnTerminalReason
): TextGenerationStreamState {
  const turn = state.parts.find((part) => part.type === 'external_turn');
  if (turn?.status !== 'active') return state;
  return reduceExternalTurnCompleted(state, reason);
}

/** Reduces one streamed chunk into the next optimistic text generation state.
 * Usage: `state = reduceTextGenerationStreamChunk(state, chunk, { pendingSubagentName })`
 */
export function reduceTextGenerationStreamChunk(
  state: TextGenerationStreamState,
  chunk: StreamChunk,
  options: TextGenerationStreamReducerOptions
): TextGenerationStreamState {
  const nextState = clearChunkUpdates(state);
  // Terminal handling owns the final external parts. Late vendor output must
  // not reopen activity/reasoning or overwrite an explicit or settled result.
  if (
    chunk.type.startsWith('external_') &&
    state.parts.some((part) => part.type === 'external_turn' && part.status === 'terminal')
  ) {
    return nextState;
  }

  switch (chunk.type) {
    case 'user_message_id':
      return withUserMessageUpdate(nextState, { id: chunk.messageId }, chunk.messageId, true);
    case 'assistant_message_id':
      return withAiMessageUpdate(nextState, { id: chunk.messageId }, chunk.messageId, true);
    case 'error':
      return reduceStreamError(nextState, chunk);
    case 'thinking_start':
      return reduceThinkingStart(nextState);
    case 'thinking':
      return reduceThinkingDelta(nextState, chunk.text);
    case 'text':
      return reduceTextDelta(nextState, chunk.text);
    case 'tool_call_started':
      return reduceToolCallStarted(nextState, chunk.callId, chunk.name);
    case 'tool_call_completed':
      return reduceToolCallCompleted(nextState, chunk.callId, chunk.arguments);
    case 'tool_result':
      return reduceToolResult(nextState, chunk.callId, chunk.result, chunk.isError);
    case 'tool_execution':
      return reduceToolExecution(nextState, chunk);
    case 'subagent_started':
      return reduceSubagentStarted(nextState, chunk);
    case 'subagent_text':
      return reduceSubagentText(nextState, chunk.callId, chunk.text);
    case 'subagent_tool_call_started':
      return reduceSubagentToolCallStarted(nextState, chunk.callId, chunk.toolCallId, chunk.name);
    case 'subagent_completed':
      return reduceSubagentCompleted(nextState, chunk.callId, chunk.summary, chunk.toolCallCount);
    case 'subagent_failed':
      return reduceSubagentFailed(nextState, chunk.callId, chunk.error);
    case 'mcp_media':
      return reduceMcpMedia(nextState, chunk);
    case 'question':
      return reduceQuestion(nextState, chunk);
    case 'mcp_elicitation_request':
      return reduceMcpElicitation(nextState, chunk);
    case 'mcp_elicitation_status':
      return reduceMcpElicitationStatus(nextState, chunk);
    case 'todo_update':
      return reduceTodoUpdate(nextState, chunk);
    case 'image_generation_started':
      return reduceImageGenerationStarted(nextState, chunk);
    case 'image_generation_completed':
      return reduceImageGenerationCompleted(nextState, chunk);
    case 'image_generation_failed':
      return reduceImageGenerationFailed(nextState, chunk);
    case 'continuation_transition':
      return reduceContinuationTransition(nextState, chunk);
    case 'system_event':
      return reduceSystemEvent(nextState, chunk.event, chunk.detail, options.pendingSubagentName);
    case 'external_session_started':
      return reduceExternalSessionStarted(nextState, chunk);
    case 'external_text':
      return reduceExternalText(nextState, chunk.text);
    case 'external_reasoning_started':
      // Opens the same empty trailing `thinking` part a `thinking_start`
      // chunk opens for an internal turn — `display: "omitted"` is the API
      // default on current models, so this is often the only signal a whole
      // reasoning phase produces.
      return reduceExternalReasoningStarted(nextState);
    case 'external_reasoning_ended':
      return reduceExternalReasoningEnded(nextState);
    case 'external_reasoning':
      return reduceExternalReasoning(nextState, chunk.text);
    case 'external_activity_started':
      return reduceExternalActivityStarted(nextState, chunk);
    case 'external_activity_updated':
      return reduceExternalActivityUpdated(nextState, chunk);
    case 'external_activity_completed':
      return reduceExternalActivityCompleted(nextState, chunk);
    case 'external_approval_request':
      return reduceExternalApprovalRequest(nextState, chunk);
    case 'external_approval_status':
      return reduceExternalApprovalStatus(nextState, chunk);
    case 'external_usage':
      return reduceExternalUsage(nextState, chunk.usage);
    case 'external_thread_usage':
      return reduceExternalThreadUsage(nextState, chunk.usage);
    case 'external_steer':
      return reduceExternalSteer(nextState, chunk);
    case 'external_notice':
      return reduceExternalNotice(nextState, chunk);
    case 'external_error':
      return reduceExternalError(nextState, chunk.error, chunk.remedy, {
        ...(chunk.unavailableReason ? { unavailableReason: chunk.unavailableReason } : {}),
        ...(chunk.requiredVersion ? { requiredVersion: chunk.requiredVersion } : {}),
      });
    case 'external_turn_waiting':
      return reduceExternalTurnWaiting(nextState, chunk.cause);
    case 'external_turn_completed':
      return reduceExternalTurnCompleted(nextState, chunk.reason);
    case 'done':
      return reduceDone(nextState, chunk.messageId, chunk.generationTime);
    // Handled by the caller, not by the transcript: an account quota belongs to
    // the machine's signed-in account, not to this turn's messages, and the send
    // path files it in the shared query cache the quota surfaces read. A slash
    // command catalog is filed the same way, for the same reason — it says what
    // the user may type next, which is a property of the session rather than of
    // any message in it.
    case 'external_account_limits':
    case 'external_commands':
    case 'context_info':
    case 'fallback_notice':
      return nextState;
    default: {
      const _exhaustive: never = chunk;
      return _exhaustive;
    }
  }
}

function clearChunkUpdates(state: TextGenerationStreamState): TextGenerationStreamState {
  return { ...state, userMessageUpdate: null, aiMessageUpdate: null };
}

function reduceStreamError(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'error' }>
) {
  const parts = [
    ...state.parts,
    {
      type: 'error',
      text: chunk.error,
      // Only an external agent that could not start sets these: the client presents the reason
      // and remedy itself, and `text` is the English fallback.
      ...(chunk.unavailableReason ? { unavailableReason: chunk.unavailableReason } : {}),
      ...(chunk.remedy ? { remedy: chunk.remedy } : {}),
      ...(chunk.requiredVersion ? { requiredVersion: chunk.requiredVersion } : {}),
      ...(chunk.code ? { code: chunk.code } : {}),
    } satisfies MessagePart,
  ];
  return withAiMessageUpdate(
    { ...state, parts },
    { isGenerating: false, text: state.text || chunk.error, parts }
  );
}

/**
 * Explicitly opens a new reasoning segment, unconditionally.
 *
 * Unlike a delta, which only opens a segment when the trailing part isn't
 * already one, `thinking_start` always appends a fresh empty `thinking` part
 * — even back-to-back with another one — because it is the provider's own
 * word that a new phase began, not an inference from adjacency.
 */
function reduceThinkingStart(state: TextGenerationStreamState) {
  const parts = [...state.parts, { type: 'thinking', text: '' } satisfies MessagePart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

/**
 * Same rule `reduceTextDelta` and `reduceExternalReasoning` apply: a run ends
 * the moment a part of another kind is appended. Reading `parts` structurally
 * rather than tracking which index is "active" is what keeps this agreeing
 * with `mergeMessageParts`'s adjacency rule on the persisted side — a
 * `continuation_transition` (or any other part) spliced in between two
 * reasoning phases ends the first one, even on a runtime old enough, or a
 * server bookkeeping bug stale enough, to never send a second `thinking_start`.
 */
function reduceThinkingDelta(state: TextGenerationStreamState, text: string) {
  const parts = appendTrailingText(state.parts, 'thinking', text);
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceTextDelta(state: TextGenerationStreamState, textDelta: string) {
  // `state.text` still accumulates every delta for the legacy `msg.text` patch;
  // the parts array gets the delta alone, appended to the trailing text part.
  const text = `${state.text}${textDelta}`;
  const parts = appendTrailingText(state.parts, 'text', textDelta);
  return withAiMessageUpdate({ ...state, text, parts }, { text, parts });
}

function reduceToolCallStarted(state: TextGenerationStreamState, callId: string, name: string) {
  const parts = [
    ...state.parts,
    { type: 'tool_call', toolCallId: callId, name, args: {} } satisfies MessagePart,
  ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceToolCallCompleted(
  state: TextGenerationStreamState,
  callId: string,
  argumentsText: string
) {
  const parsedArgs = parseToolArguments(argumentsText);
  const parts = state.parts.map((part) =>
    part.type === 'tool_call' && part.toolCallId === callId ? { ...part, args: parsedArgs } : part
  );
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceToolResult(
  state: TextGenerationStreamState,
  callId: string,
  result: unknown,
  isError: boolean | undefined
) {
  const parts = [
    ...state.parts,
    {
      type: 'tool_result',
      toolCallId: callId,
      content: JSON.stringify(result),
      isError,
    } satisfies MessagePart,
  ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceToolExecution(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'tool_execution' }>
) {
  const exists = state.parts.some(
    (part) => part.type === 'tool_call' && part.toolCallId === chunk.callId
  );
  // The queued transition normally follows tool_call_started, so the part
  // exists; a missing part (e.g. provider skipped start events) is created so
  // the lifecycle is never dropped.
  const parts = exists
    ? state.parts.map((part) =>
        part.type === 'tool_call' && part.toolCallId === chunk.callId
          ? { ...part, execution: chunk.execution }
          : part
      )
    : [
        ...state.parts,
        {
          type: 'tool_call',
          toolCallId: chunk.callId,
          name: chunk.name,
          args: {},
          execution: chunk.execution,
        } satisfies MessagePart,
      ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSubagentStarted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'subagent_started' }>
) {
  const parts = upsertSubagentTracePart(state.parts, {
    type: 'subagent_trace',
    toolCallId: chunk.callId,
    agentId: chunk.agentId,
    agentName: chunk.agentName,
    status: 'running',
    summary: chunk.task,
    toolCallCount: 0,
    messages: [],
    tools: [],
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSubagentText(state: TextGenerationStreamState, callId: string, text: string) {
  const parts = updateSubagentTracePart(state.parts, callId, (part) => {
    const previous = part.messages.at(-1);
    const messages =
      previous?.role === 'assistant'
        ? [
            ...part.messages.slice(0, -1),
            { role: 'assistant' as const, text: `${previous.text}${text}` },
          ]
        : [...part.messages, { role: 'assistant' as const, text }];
    const lastMessage = messages.at(-1)?.text;
    return { ...part, ...(lastMessage ? { lastMessage } : {}), messages };
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSubagentToolCallStarted(
  state: TextGenerationStreamState,
  callId: string,
  toolCallId: string,
  name: string
) {
  const parts = updateSubagentTracePart(state.parts, callId, (part) => ({
    ...part,
    toolCallCount: part.toolCallCount + 1,
    tools: [...part.tools, { callId: toolCallId, name }],
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSubagentCompleted(
  state: TextGenerationStreamState,
  callId: string,
  summary: string,
  toolCallCount: number
) {
  const parts = updateSubagentTracePart(state.parts, callId, (part) => ({
    ...part,
    status: 'completed',
    summary,
    toolCallCount,
    lastMessage: summary,
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSubagentFailed(state: TextGenerationStreamState, callId: string, error: string) {
  const parts = updateSubagentTracePart(state.parts, callId, (part) => ({
    ...part,
    status: 'failed',
    summary: error,
    error,
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceMcpMedia(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'mcp_media' }>
) {
  const mediaPart: MessagePart = {
    type: 'mcp_media',
    toolCallId: chunk.toolCallId,
    serverSlug: chunk.serverSlug,
    toolName: chunk.toolName,
    kind: chunk.kind,
    mimeType: chunk.mimeType,
    url: chunk.url,
    ...(chunk.uri ? { uri: chunk.uri } : {}),
  };
  const exists = state.parts.some(
    (part) =>
      part.type === 'mcp_media' && part.toolCallId === chunk.toolCallId && part.url === chunk.url
  );
  const parts = exists ? state.parts : [...state.parts, mediaPart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceQuestion(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'question' }>
) {
  const exists = state.parts.some(
    (part) => part.type === 'question' && part.toolCallId === chunk.toolCallId
  );
  const questionPart: MessagePart = {
    type: 'question',
    toolCallId: chunk.toolCallId,
    questions: chunk.questions,
  };
  const parts = exists ? state.parts : [...state.parts, questionPart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceMcpElicitation(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'mcp_elicitation_request' }>
) {
  const exists = state.parts.some(
    (part) => part.type === 'mcp_elicitation' && part.elicitationId === chunk.elicitationId
  );
  const elicitationPart: MessagePart = {
    type: 'mcp_elicitation',
    elicitationId: chunk.elicitationId,
    toolCallId: chunk.toolCallId,
    serverSlug: chunk.serverSlug,
    message: chunk.message,
    fields: chunk.fields,
    status: chunk.status,
  };
  // A repeated request for a known id updates the existing part in place so a
  // status carried by the duplicate is never dropped.
  const parts = exists
    ? updateElicitationStatus(state.parts, chunk.elicitationId, chunk.status)
    : [...state.parts, elicitationPart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceMcpElicitationStatus(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'mcp_elicitation_status' }>
) {
  const parts = updateElicitationStatus(
    state.parts,
    chunk.elicitationId,
    chunk.status,
    chunk.reason
  );
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function updateElicitationStatus(
  parts: MessagePart[],
  elicitationId: string,
  status: Extract<MessagePart, { type: 'mcp_elicitation' }>['status'],
  reason?: Extract<MessagePart, { type: 'mcp_elicitation' }>['reason']
): MessagePart[] {
  // The first terminal status wins; a late or duplicate event never moves it.
  return parts.map((part) =>
    part.type === 'mcp_elicitation' &&
    part.elicitationId === elicitationId &&
    part.status === 'pending' &&
    part.status !== status
      ? { ...part, status, ...(reason ? { reason } : {}) }
      : part
  );
}

function reduceTodoUpdate(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'todo_update' }>
) {
  const exists = state.parts.some(
    (part) => part.type === 'todo' && part.toolCallId === chunk.toolCallId
  );
  const todoPart: MessagePart = {
    type: 'todo',
    toolCallId: chunk.toolCallId,
    todos: chunk.todos,
  };
  const parts = exists ? state.parts : [...state.parts, todoPart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceImageGenerationStarted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'image_generation_started' }>
) {
  const parts = upsertGeneratedImagePart(state.parts, {
    type: 'generated_image',
    imageId: chunk.imageId,
    toolCallId: chunk.toolCallId,
    status: 'generating',
    prompt: chunk.prompt,
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceImageGenerationCompleted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'image_generation_completed' }>
) {
  const parts = upsertGeneratedImagePart(state.parts, {
    type: 'generated_image',
    imageId: chunk.imageId,
    toolCallId: chunk.toolCallId,
    status: 'completed',
    prompt: chunk.prompt,
    imageUrl: chunk.imageUrl,
    modelName: chunk.modelName,
    generationTime: chunk.generationTime,
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceImageGenerationFailed(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'image_generation_failed' }>
) {
  const parts = upsertGeneratedImagePart(state.parts, {
    type: 'generated_image',
    imageId: chunk.imageId,
    toolCallId: chunk.toolCallId,
    status: 'error',
    prompt: chunk.prompt,
    error: chunk.error,
    errorCode: chunk.errorCode,
    modelName: chunk.modelName,
    generationTime: chunk.generationTime,
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceContinuationTransition(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'continuation_transition' }>
) {
  const parts = [
    ...state.parts,
    {
      type: 'continuation_transition',
      provider: chunk.provider,
      modelName: chunk.modelName,
      fromProvider: chunk.fromProvider,
      fromMode: chunk.fromMode,
      toMode: chunk.toMode,
      reasonCode: chunk.reasonCode,
      detail: chunk.detail,
      recovered: false,
    } satisfies MessagePart,
  ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceSystemEvent(
  state: TextGenerationStreamState,
  event: string,
  detail: string | undefined,
  pendingSubagentName: string
) {
  const subagentEvent = parseSubagentSystemEvent(event, detail);
  const parts = subagentEvent
    ? appendSubagentTraceEvent(state.parts, subagentEvent, pendingSubagentName)
    : [...state.parts, { type: 'system_event', event, detail } satisfies MessagePart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceDone(
  state: TextGenerationStreamState,
  messageId: string | undefined,
  generationTime: string | undefined
) {
  return withAiMessageUpdate(
    state,
    {
      isGenerating: false,
      text: state.text,
      parts: [...state.parts],
      generationTime,
      ...(messageId ? { id: messageId } : {}),
    },
    messageId,
    messageId ? true : state.receivedServerAiMessageId
  );
}

/**
 * An external turn's own reduction, deliberately separate from the internal one.
 *
 * The hub builds the durable transcript from the same neutral events these
 * chunks were projected from, so every function below has an exact counterpart
 * in `ExternalTurnTranscript` and has to agree with it.
 *
 * `apps/frontend/tests/unit/features/generation/external-turn-live-vs-reload.test.ts`
 * drives both paths from one event sequence and compares the results, and
 * `internal-turn-live-vs-reload.test.ts` does the same for the internal one.
 */
function reduceExternalSessionStarted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_session_started' }>
) {
  const existing = state.parts.findIndex((part) => part.type === 'external_turn');
  if (existing >= 0) return reduceExternalSessionRebound(state, existing, chunk);
  const parts = [
    ...state.parts,
    {
      type: 'external_turn',
      version: 1,
      targetId: chunk.targetId,
      sessionId: chunk.sessionId,
      status: 'active',
      ...(chunk.conversationReset ? { conversationReset: chunk.conversationReset } : {}),
      // Server-owned bookkeeping. The live view has no honest value for any of
      // them — the hub counts what it persisted, not what it sent — and the
      // stored record replaces this part wholesale on the next read.
      startedAt: 0,
      updatedAt: 0,
      lastSequence: 0,
      eventCount: 0,
      persistedBytes: 0,
    } satisfies MessagePart,
  ];
  // The hub's resolved model replaces the client's optimistic label. Absent
  // means the vendor's own default, which the hub cannot name either — the
  // header renders the bare target id as the vendor's localized name, so
  // leaving it alone is the honest answer rather than inventing one.
  return withAiMessageUpdate(
    { ...state, parts },
    { parts, ...(chunk.model !== undefined ? { modelName: chunk.model } : {}) }
  );
}

/**
 * A later announcement of the session a turn runs in: a reopen replaced the first one.
 *
 * Mirrors `ExternalTurnTranscript#rebindSession` and `#markConversationReset`, so the live view
 * names the session that ran the turn and says what the stored turn will say. The turn's progress
 * and everything else on the part stay as they are.
 */
function reduceExternalSessionRebound(
  state: TextGenerationStreamState,
  index: number,
  chunk: Extract<StreamChunk, { type: 'external_session_started' }>
) {
  const current = state.parts[index];
  if (current?.type !== 'external_turn') return state;
  if (
    current.sessionId === chunk.sessionId &&
    current.conversationReset === chunk.conversationReset
  ) {
    return state;
  }
  const { conversationReset: _earlier, ...kept } = current;
  const rebound: MessagePart = {
    ...kept,
    sessionId: chunk.sessionId,
    ...(chunk.conversationReset ? { conversationReset: chunk.conversationReset } : {}),
  };
  const parts = state.parts.map((part, at) => (at === index ? rebound : part));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalText(state: TextGenerationStreamState, textDelta: string) {
  const text = `${state.text}${textDelta}`;
  const parts = appendTrailingText(state.parts, 'text', textDelta);
  return withAiMessageUpdate({ ...state, text, parts }, { text, parts });
}

/**
 * Appends reasoning to the phase the vendor has open, even when a notice was appended after it.
 *
 * Mirrors `ExternalTurnTranscript#appendReasoning`: a notice is an aside, so it must not split
 * one phase into two blocks, one of which `openExternalThinkingIndex` would no longer name.
 */
function reduceExternalReasoning(state: TextGenerationStreamState, textDelta: string) {
  const open = state.openExternalThinkingIndex;
  const phase = open === null ? undefined : state.parts[open];
  if (open !== null && phase?.type === 'thinking' && open === lastContentIndex(state.parts)) {
    const parts = [
      ...state.parts.slice(0, open),
      { ...phase, text: `${phase.text}${textDelta}` },
      ...state.parts.slice(open + 1),
    ];
    return withAiMessageUpdate({ ...state, parts }, { parts });
  }
  const parts = appendTrailingText(state.parts, 'thinking', textDelta);
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

/**
 * Opens the reasoning phase and remembers where it sits.
 *
 * A phase still open when the next one starts was displaced by output the
 * vendor produced in between and never closed in word — what a runtime too old
 * to send `external_reasoning_ended` always produces. Closing it first discards
 * it when it is empty, instead of stranding a blank block mid-transcript.
 * `appendTrailingText` then coalesces onto a trailing `thinking` part, so a
 * phase that already received text is not opened a second time.
 */
function reduceExternalReasoningStarted(state: TextGenerationStreamState) {
  const closed = closeThinkingAt(state.parts, state.openExternalThinkingIndex);
  const parts = appendTrailingText(closed.parts, 'thinking', '');
  return withAiMessageUpdate(
    { ...state, parts, openExternalThinkingIndex: parts.length - 1 },
    { parts }
  );
}

/**
 * Closes the reasoning phase the vendor just ended.
 *
 * Mirrors `ExternalTurnTranscript`'s `reasoning_ended`: a phase that closes
 * with nothing in it was withheld rather than still running, so it is dropped
 * at the moment that becomes knowable rather than by a rule about which part
 * happens to be last.
 */
function reduceExternalReasoningEnded(state: TextGenerationStreamState) {
  const { parts } = closeThinkingAt(state.parts, state.openExternalThinkingIndex);
  return withAiMessageUpdate({ ...state, parts, openExternalThinkingIndex: null }, { parts });
}

function reduceExternalActivityStarted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_activity_started' }>
) {
  const parts = [
    ...state.parts,
    {
      type: 'external_activity',
      targetId: externalTargetId(state.parts),
      callId: chunk.callId,
      name: chunk.name,
      kind: chunk.kind,
      title: chunk.title,
      ...(chunk.detail !== undefined ? { detail: chunk.detail } : {}),
      status: 'running',
      ...(chunk.truncated ? { truncated: true } : {}),
    } satisfies MessagePart,
  ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalActivityUpdated(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_activity_updated' }>
) {
  const parts = updateExternalActivity(state.parts, chunk.callId, (part) => ({
    ...part,
    ...(chunk.update.title !== undefined ? { title: chunk.update.title } : {}),
    ...(chunk.update.detail !== undefined ? { detail: chunk.update.detail } : {}),
    ...(chunk.update.truncated ? { truncated: true } : {}),
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalActivityCompleted(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_activity_completed' }>
) {
  const parts = updateExternalActivity(state.parts, chunk.callId, (part) => ({
    ...part,
    status: chunk.status,
    ...(chunk.detail !== undefined ? { detail: chunk.detail } : {}),
    ...(chunk.isError ? { isError: true } : {}),
    ...(chunk.truncated ? { truncated: true } : {}),
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalApprovalRequest(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_approval_request' }>
) {
  const exists = state.parts.some(
    (part) => part.type === 'external_approval' && part.requestId === chunk.requestId
  );
  if (exists) return state;
  const parts = [
    ...state.parts,
    {
      type: 'external_approval',
      targetId: externalTargetId(state.parts),
      requestId: chunk.requestId,
      kind: chunk.kind,
      title: chunk.title,
      ...(chunk.detail !== undefined ? { detail: chunk.detail } : {}),
      // The vendor's option set, in the vendor's order, untouched.
      options: chunk.options,
      expiresAtMs: chunk.expiresAtMs,
      ...(chunk.truncated ? { truncated: true } : {}),
    } satisfies MessagePart,
  ];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalApprovalStatus(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_approval_status' }>
) {
  // The first resolution wins, exactly as it does on the transcript: a late echo
  // must not rewrite a decision that is already recorded.
  const parts = state.parts.map((part) =>
    part.type === 'external_approval' &&
    part.requestId === chunk.requestId &&
    part.decisionSource === undefined
      ? {
          ...part,
          decision: chunk.decision.optionId,
          decisionSource: chunk.decision.source,
        }
      : part
  );
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalUsage(state: TextGenerationStreamState, usage: ExternalUsage) {
  // Sparse by design: a later report that omits a field must not erase it.
  const parts = updateExternalTurn(state.parts, (part) => ({
    ...part,
    usage: { ...part.usage, ...usage },
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalThreadUsage(state: TextGenerationStreamState, usage: ExternalThreadUsage) {
  // Scopes stay separate: never fold thread totals into the per-turn part.
  return {
    ...state,
    threadUsage: {
      last:
        usage.last !== undefined
          ? { ...state.threadUsage?.last, ...usage.last }
          : state.threadUsage?.last,
      total:
        usage.total !== undefined
          ? { ...state.threadUsage?.total, ...usage.total }
          : state.threadUsage?.total,
      // Sparse like the rest: the window is a property of the model, not of
      // this report, so a later report that omits it must not blank the ring.
      contextWindowTokens: usage.contextWindowTokens ?? state.threadUsage?.contextWindowTokens,
    },
  };
}

function reduceExternalSteer(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_steer' }>
) {
  // One chunk per attempt, arriving resolved — see `ExternalTurnTranscript`'s
  // steer methods, which write the same part twice server-side but never
  // notify until the outcome is known. Appending is therefore correct on the
  // first delivery, and idempotent against a duplicate: a `clientMessageId`
  // this state has already rendered is a no-op rather than a second row.
  if (
    state.parts.some(
      (part) => part.type === 'external_steer' && part.clientMessageId === chunk.clientMessageId
    )
  ) {
    return state;
  }
  // `reasonCode` exists only on a rejection, so the other two statuses carry
  // none, exactly as the stored part does.
  const steerPart = {
    type: 'external_steer' as const,
    targetId: externalTargetId(state.parts),
    clientMessageId: chunk.clientMessageId,
    text: chunk.text,
    status: chunk.status,
    ...(chunk.status === 'rejected' ? { reasonCode: chunk.reasonCode } : {}),
    createdAt: 0,
  };
  const parts = [...state.parts, steerPart satisfies MessagePart];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

/**
 * Keeps a vendor notice where it happened, as its own part and never as text.
 *
 * `ExternalTurnTranscript` builds the same part from the same event under the same cap, so a
 * reload shows what the stream showed. A notice past the cap is dropped by both.
 */
function reduceExternalNotice(
  state: TextGenerationStreamState,
  chunk: Extract<StreamChunk, { type: 'external_notice' }>
) {
  if (!canAddExternalNotice(state.parts)) return state;
  const parts = [...state.parts, externalNoticePart(chunk)];
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

/**
 * Records that the turn is waiting on the runtime to be resubmitted, or that it no longer is.
 *
 * Mirrors `ExternalTurnTranscript#markWaiting`. A settled turn never gets here: the reducer drops
 * every `external_*` chunk once the turn part is terminal, so a late chunk cannot revive a wait.
 */
function reduceExternalTurnWaiting(
  state: TextGenerationStreamState,
  cause: ExternalTurnWaitCause | undefined
) {
  const parts = updateExternalTurn(state.parts, (part) => {
    const { waiting: _earlier, ...kept } = part;
    return cause === undefined ? kept : { ...kept, waiting: cause };
  });
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalError(
  state: TextGenerationStreamState,
  error: ExternalAgentError,
  remedy?: ExternalAgentRemedy,
  refusal: Pick<ExternalTurnPart, 'unavailableReason' | 'requiredVersion'> = {}
) {
  // `ExternalTurnTranscript.recordError` keeps the same fields, so a reload shows what the stream showed.
  const parts = updateExternalTurn(state.parts, (part) => ({
    ...part,
    error,
    ...(remedy ? { remedy } : {}),
    ...refusal,
  }));
  return withAiMessageUpdate({ ...state, parts }, { parts });
}

function reduceExternalTurnCompleted(
  state: TextGenerationStreamState,
  reason: ExternalTurnTerminalReason
) {
  // Mirrors `ExternalTurnTranscript.finalize` exactly. A reasoning phase the
  // vendor never closed is where the turn stopped, so it is the part that
  // carries the marker; an empty one is dropped and marks nothing, because
  // there is no text to have been cut off. With no phase open the turn stopped
  // in whatever is trailing, which is the case that predates this rule.
  const closed = closeThinkingAt(state.parts, state.openExternalThinkingIndex);
  const marked =
    reason === 'completed' ? closed.parts : markIncompleteAt(closed.parts, closed.stoppedInside);
  const activityStatus = externalActivityStatusForTerminal(reason);
  const settled = marked.map((part) => {
    // Nobody can answer it any more, and a status that arrives now is dropped as late.
    if (part.type === 'external_approval' && part.decisionSource === undefined) {
      return { ...part, decisionSource: unansweredApprovalSourceForTerminal(reason) };
    }
    if (part.type !== 'external_activity' || part.status !== 'running') return part;
    return {
      ...part,
      status: activityStatus,
      ...(activityStatus === 'failed' ? { isError: true } : {}),
    };
  });
  const parts = updateExternalTurn(settled, (part) => {
    if (part.status === 'terminal') return part;
    // A settled turn is not waiting for anything; `finalize` drops the field the same way.
    const { waiting: _waiting, ...kept } = part;
    return { ...kept, status: 'terminal', terminalReason: reason };
  });
  return withAiMessageUpdate({ ...state, parts, openExternalThinkingIndex: null }, { parts });
}

/**
 * Closes the open reasoning phase, and says which part the turn stopped inside.
 *
 * Mirrors `ExternalTurnTranscript#closeThinking` exactly, so a live render and
 * a reload never disagree. An empty phase is dropped — the common case on a
 * model whose API default withholds `thinking_delta` text, and one that would
 * otherwise survive as a permanently blank collapsed block — and nothing is
 * left to mark. A phase with text is where the turn stopped. With no phase
 * open at all, the turn stopped in whatever is trailing.
 *
 * Usage: `closeThinkingAt(parts, state.openExternalThinkingIndex)`
 */
function closeThinkingAt(
  parts: MessagePart[],
  open: number | null
): { readonly parts: MessagePart[]; readonly stoppedInside: number } {
  if (open === null) return { parts, stoppedInside: lastContentIndex(parts) };
  const phase = parts[open];
  if (phase?.type !== 'thinking') return { parts, stoppedInside: lastContentIndex(parts) };
  // Displaced by output the vendor produced after it — closed in fact if not
  // in word, which is what a runtime too old to send `reasoning_ended` always
  // produces. An empty one still goes; the marker belongs on the trailing part.
  const displaced = open !== lastContentIndex(parts);
  if (phase.text.length > 0) {
    return { parts, stoppedInside: displaced ? lastContentIndex(parts) : open };
  }
  const kept = [...parts.slice(0, open), ...parts.slice(open + 1)];
  return { parts: kept, stoppedInside: displaced ? lastContentIndex(kept) : -1 };
}

/**
 * Marks one part as cut short. No vendor event describes a sentence stopping
 * mid-word, so the part the turn was inside when it stopped is the closest
 * true statement available. An index of -1 marks nothing.
 */
function markIncompleteAt(parts: MessagePart[], index: number): MessagePart[] {
  const part = parts[index];
  if (!part || (part.type !== 'text' && part.type !== 'thinking')) return parts;
  const marked: MessagePart = { ...part, incomplete: true };
  return [...parts.slice(0, index), marked, ...parts.slice(index + 1)];
}

/**
 * Which vendor produced this turn.
 *
 * Read off the turn part rather than carried on every chunk: the session chunk
 * always precedes vendor output, and repeating the target on each event would
 * be a second place for it to be wrong. `codex` is a last resort that only a
 * malformed stream can reach.
 */
function externalTargetId(parts: readonly MessagePart[]): ExternalAgentTargetId {
  const turn = parts.find((part) => part.type === 'external_turn');
  return turn?.type === 'external_turn' ? turn.targetId : 'codex';
}

function updateExternalTurn(
  parts: MessagePart[],
  update: (current: ExternalTurnPart) => ExternalTurnPart
): MessagePart[] {
  return parts.map((part) => (part.type === 'external_turn' ? update(part) : part));
}

function updateExternalActivity(
  parts: MessagePart[],
  callId: string,
  update: (current: ExternalActivityPart) => ExternalActivityPart
): MessagePart[] {
  return parts.map((part) =>
    part.type === 'external_activity' && part.callId === callId ? update(part) : part
  );
}

/**
 * Appends to the trailing part when it is already of this kind.
 *
 * A stream of deltas becomes one block, and interleaved activity still splits
 * the prose where the producer split it — which is what the persisted
 * transcript records, so it is what a live render has to produce. True of a
 * vendor CLI and of MangoStudio's own harness alike: prose written before a
 * tool call belongs before it, and the previous rule — remove the text part,
 * re-append it with the whole accumulated text — moved it after.
 */
function appendTrailingText(
  parts: MessagePart[],
  kind: 'text' | 'thinking',
  text: string
): MessagePart[] {
  const last = parts.at(-1);
  if (last?.type === kind) {
    return [...parts.slice(0, -1), { ...last, text: `${last.text}${text}` }];
  }
  return [...parts, kind === 'text' ? { type: 'text', text } : { type: 'thinking', text }];
}

function withUserMessageUpdate(
  state: TextGenerationStreamState,
  patch: Partial<Message>,
  nextMessageId = state.currentUserMessageId,
  receivedServerUserMessageId = state.receivedServerUserMessageId
): TextGenerationStreamState {
  return {
    ...state,
    currentUserMessageId: nextMessageId,
    receivedServerUserMessageId,
    userMessageUpdate: { targetMessageId: state.currentUserMessageId, patch },
  };
}

function withAiMessageUpdate(
  state: TextGenerationStreamState,
  patch: Partial<Message>,
  nextMessageId = state.currentAiMessageId,
  receivedServerAiMessageId = state.receivedServerAiMessageId
): TextGenerationStreamState {
  return {
    ...state,
    currentAiMessageId: nextMessageId,
    receivedServerAiMessageId,
    // Read off the patch rather than set by each terminal reducer: this is the
    // one funnel every assistant-row update goes through, so a future chunk
    // that ends a turn cannot forget to say so.
    sealed: state.sealed || patch.isGenerating === false,
    aiMessageUpdate: { targetMessageId: state.currentAiMessageId, patch },
  };
}

function replacePartAt(parts: MessagePart[], index: number, nextPart: MessagePart): MessagePart[] {
  return parts.map((part, partIndex) => (partIndex === index ? nextPart : part));
}

function parseToolArguments(argumentsText: string): Record<string, unknown> {
  try {
    return JSON.parse(argumentsText) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function upsertGeneratedImagePart(parts: MessagePart[], generatedImagePart: GeneratedImagePart) {
  const existingIndex = parts.findIndex(
    (part) =>
      part.type === 'generated_image' &&
      part.imageId === generatedImagePart.imageId &&
      part.toolCallId === generatedImagePart.toolCallId
  );
  if (existingIndex === -1) return [...parts, generatedImagePart];
  return replacePartAt(parts, existingIndex, generatedImagePart);
}

function upsertSubagentTracePart(
  parts: MessagePart[],
  tracePart: Extract<MessagePart, { type: 'subagent_trace' }>
) {
  const existingIndex = parts.findIndex(
    (part) => part.type === 'subagent_trace' && part.toolCallId === tracePart.toolCallId
  );
  if (existingIndex === -1) return [...parts, tracePart];
  return parts.map((part, index) => {
    if (index !== existingIndex || part.type !== 'subagent_trace') return part;
    return {
      ...tracePart,
      messages: tracePart.messages.length > 0 ? tracePart.messages : part.messages,
      tools: tracePart.tools.length > 0 ? tracePart.tools : part.tools,
      events: mergeSubagentTraceEvents(part.events, tracePart.events),
    };
  });
}

function updateSubagentTracePart(
  parts: MessagePart[],
  toolCallId: string,
  update: (
    current: Extract<MessagePart, { type: 'subagent_trace' }>
  ) => Extract<MessagePart, { type: 'subagent_trace' }>
) {
  return parts.map((part) => {
    if (part.type !== 'subagent_trace' || part.toolCallId !== toolCallId) return part;
    return update(part);
  });
}

/** Appends `next` to `current`, leaving out an event that is already there. */
function mergeSubagentTraceEvents(
  current: ReadonlyArray<SubagentTraceEvent> | undefined,
  next: ReadonlyArray<SubagentTraceEvent> | undefined
): ReadonlyArray<SubagentTraceEvent> | undefined {
  if (!current?.length) return next;
  if (!next?.length) return current;
  const merged = [...current];
  for (const event of next) {
    const exists = merged.some(
      (item) => item.event === event.event && item.detail === event.detail
    );
    if (!exists) merged.push(event);
  }
  return merged;
}

function appendSubagentTraceEvent(
  parts: MessagePart[],
  event: ParsedSubagentEvent,
  pendingSubagentName: string
) {
  const existingIndex = parts.findIndex(
    (part) => part.type === 'subagent_trace' && part.toolCallId === event.callId
  );
  const traceEvent: SubagentTraceEvent = {
    event: event.event,
    ...(event.detail ? { detail: event.detail } : {}),
  };

  if (existingIndex === -1) {
    return [
      ...parts,
      {
        type: 'subagent_trace',
        toolCallId: event.callId,
        agentId: event.agentId ?? event.callId,
        agentName: event.agentId ?? pendingSubagentName,
        status: 'running',
        summary: '',
        toolCallCount: 0,
        messages: [],
        tools: [],
        events: [traceEvent],
      } satisfies MessagePart,
    ];
  }

  return parts.map((part, index) => {
    if (index !== existingIndex || part.type !== 'subagent_trace') return part;
    const agentName =
      part.agentName === pendingSubagentName && event.agentId ? event.agentId : part.agentName;
    return {
      ...part,
      agentId: event.agentId ?? part.agentId,
      agentName,
      events: mergeSubagentTraceEvents(part.events, [traceEvent]),
    };
  });
}

function parseSubagentSystemEvent(
  event: string,
  detail: string | undefined
): ParsedSubagentEvent | null {
  const lifecycleEvent = SUBAGENT_SYSTEM_EVENTS[event];
  if (!lifecycleEvent) return null;
  const callId = readDetailField(detail, 'call');
  if (!callId) return null;
  const agentId = readDetailField(detail, 'agent') ?? readDetailField(detail, 'target');
  return {
    callId,
    event: lifecycleEvent,
    ...(agentId ? { agentId } : {}),
    ...(detail ? { detail } : {}),
  };
}

function readDetailField(detail: string | undefined, field: string) {
  const match = detail?.match(new RegExp(`(?:^|\\s)${field}=([^\\s]+)`));
  return match?.[1];
}
