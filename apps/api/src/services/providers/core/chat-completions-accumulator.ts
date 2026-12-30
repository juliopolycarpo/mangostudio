import { randomUUID } from 'node:crypto';

import type { AgentEvent } from '../types';

interface ChatCompletionsToolCallDelta {
  index?: number;
  id?: string | null;
  function?: { name?: string | null; arguments?: string | null };
}

export interface ChatCompletionsDelta extends Record<string, unknown> {
  content?: string | null;
  tool_calls?: ChatCompletionsToolCallDelta[];
}

interface PendingToolCall {
  /** Stream index the call was opened at; absent when the provider sends none. */
  index: number | undefined;
  callId: string;
  name: string;
  argsStr: string;
  completionEmitted: boolean;
}

interface ChatCompletionsAccumulatorOptions {
  extractReasoningChunks(delta: Record<string, unknown>): string[];
}

export interface ChatCompletionsAccumulator {
  addDelta(delta: ChatCompletionsDelta): AgentEvent[];
  finishToolCalls(): AgentEvent[];
  buildAssistantMessage(): Record<string, unknown>;
}

/** Builds canonical AgentEvent deltas from Chat Completions stream chunks. */
// Usage: const accumulator = createChatCompletionsAccumulator({ extractReasoningChunks });
export function createChatCompletionsAccumulator(
  options: ChatCompletionsAccumulatorOptions
): ChatCompletionsAccumulator {
  let assistantText = '';
  let assistantReasoning = '';
  const pendingToolCalls: PendingToolCall[] = [];

  return {
    addDelta(delta) {
      return [
        ...addReasoningDelta(delta, options, (chunk) => {
          assistantReasoning += chunk;
        }),
        ...addAssistantTextDelta(delta, (chunk) => {
          assistantText += chunk;
        }),
        ...addToolCallDelta(delta, pendingToolCalls),
      ];
    },
    finishToolCalls() {
      return completeToolCalls(pendingToolCalls);
    },
    buildAssistantMessage() {
      return buildAssistantMessage(assistantText, assistantReasoning, pendingToolCalls);
    },
  };
}

function addReasoningDelta(
  delta: Record<string, unknown>,
  options: ChatCompletionsAccumulatorOptions,
  onChunk: (chunk: string) => void
): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const chunk of options.extractReasoningChunks(delta)) {
    onChunk(chunk);
    events.push({ type: 'reasoning_delta', text: chunk });
  }
  return events;
}

function addAssistantTextDelta(
  delta: ChatCompletionsDelta,
  onChunk: (chunk: string) => void
): AgentEvent[] {
  if (typeof delta.content !== 'string' || !delta.content) return [];
  onChunk(delta.content);
  return [{ type: 'assistant_text_delta', text: delta.content }];
}

function addToolCallDelta(
  delta: ChatCompletionsDelta,
  pendingToolCalls: PendingToolCall[]
): AgentEvent[] {
  if (!Array.isArray(delta.tool_calls)) return [];
  return delta.tool_calls.flatMap((toolCallDelta) =>
    addSingleToolCallDelta(toolCallDelta, pendingToolCalls)
  );
}

function addSingleToolCallDelta(
  toolCallDelta: ChatCompletionsToolCallDelta,
  pendingToolCalls: PendingToolCall[]
): AgentEvent[] {
  const index = typeof toolCallDelta.index === 'number' ? toolCallDelta.index : undefined;
  const id = typeof toolCallDelta.id === 'string' ? toolCallDelta.id : '';
  const name = readToolName(toolCallDelta.function);
  const argsDelta = readToolArguments(toolCallDelta.function);

  const pending = findPendingToolCall(index, id, pendingToolCalls);
  if (pending && !opensAnotherCall(pending, id, name, argsDelta)) {
    if (name) pending.name = name;
    if (!argsDelta) return [];
    pending.argsStr += argsDelta;
    return [{ type: 'tool_call_arguments_delta', callId: pending.callId, delta: argsDelta }];
  }
  if (!id && !name) return [];

  const toolCall: PendingToolCall = {
    index,
    // Undashed: OpenAI rejects a tool call id longer than 40 characters.
    callId: id || `call_${randomUUID().replaceAll('-', '')}`,
    name,
    argsStr: argsDelta,
    completionEmitted: false,
  };
  pendingToolCalls.push(toolCall);
  return createStartedEvents(toolCall, argsDelta);
}

/**
 * Whether a delta opens a call beside the pending one. The API sends the id once, but
 * compatible servers fill it on every chunk: empty, repeated, or newly generated each
 * time. So a tool name is required, and with it an unseen id, or, from a server that
 * sends no ids, a pending call whose arguments are already complete.
 */
function opensAnotherCall(
  pending: PendingToolCall,
  id: string,
  name: string,
  argsDelta: string
): boolean {
  if (!name) return false;
  if (id) return id !== pending.callId;
  return (argsDelta !== '' || name !== pending.name) && isCompleteJson(pending.argsStr);
}

function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The call a delta continues, unless its id and name open a new one. */
function findPendingToolCall(
  index: number | undefined,
  id: string,
  pendingToolCalls: PendingToolCall[]
): PendingToolCall | undefined {
  // The latest one wins: some servers send every parallel call at index 0.
  if (index !== undefined) return pendingToolCalls.filter((call) => call.index === index).at(-1);
  return pendingToolCalls.find((call) => id && call.callId === id) ?? pendingToolCalls.at(-1);
}

function createStartedEvents(toolCall: PendingToolCall, argsDelta: string): AgentEvent[] {
  const events: AgentEvent[] = [
    { type: 'tool_call_started', callId: toolCall.callId, name: toolCall.name || undefined },
  ];
  if (argsDelta) {
    events.push({ type: 'tool_call_arguments_delta', callId: toolCall.callId, delta: argsDelta });
  }
  return events;
}

function completeToolCalls(pendingToolCalls: PendingToolCall[]): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const toolCall of pendingToolCalls) {
    if (toolCall.completionEmitted) continue;
    toolCall.completionEmitted = true;
    events.push({
      type: 'tool_call_completed',
      callId: toolCall.callId,
      name: toolCall.name,
      arguments: toolCall.argsStr,
    });
  }
  return events;
}

function buildAssistantMessage(
  assistantText: string,
  assistantReasoning: string,
  pendingToolCalls: PendingToolCall[]
): Record<string, unknown> {
  if (pendingToolCalls.length === 0) {
    return { role: 'assistant', content: assistantText };
  }

  return {
    role: 'assistant',
    content: assistantText || null,
    tool_calls: pendingToolCalls.map((toolCall) => ({
      id: toolCall.callId,
      type: 'function',
      function: { name: toolCall.name, arguments: toolCall.argsStr },
    })),
    ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
  };
}

function readToolName(fn: ChatCompletionsToolCallDelta['function']): string {
  return typeof fn?.name === 'string' ? fn.name : '';
}

function readToolArguments(fn: ChatCompletionsToolCallDelta['function']): string {
  return typeof fn?.arguments === 'string' ? fn.arguments : '';
}
