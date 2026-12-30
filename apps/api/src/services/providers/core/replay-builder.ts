/**
 * Canonical replay builder: reconstructs provider-native chat history
 * from persisted ChatTurnContext (with structured parts).
 *
 * Each provider needs its own format:
 * - OpenAI Responses API: input items with role + content, function_call + function_call_output
 * - Gemini Interactions: a flat step list — user_input/model_output, function_call, function_result
 * - OpenAI-compatible (Chat Completions): ChatCompletionMessageParam with tool_calls + tool results
 * - Anthropic Messages: MessageParam with tool_use blocks, answered by tool_result blocks
 *
 * Falls back to plain text when no structured parts are available (backward compatible
 * with messages persisted before the parts system existed).
 *
 * Note: thinking parts are excluded from replay — models do not need their own prior
 * reasoning tokens in replay input. Error parts are UI artifacts and are also excluded.
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { MessagePart } from '@mangostudio/shared/types';
import type OpenAI from 'openai';

import type { ChatTurnContext } from '../types';

type TextPart = Extract<MessagePart, { type: 'text' }>;
type ToolCallPart = Extract<MessagePart, { type: 'tool_call' }>;
type ToolResultPart = Extract<MessagePart, { type: 'tool_result' }>;

/**
 * The parts of an AI turn that a model gets back, in the order they happened, with
 * text that was streamed in pieces joined. An allowlist: every other kind, a
 * display-only `external_notice` among them, is left out.
 */
function replayedParts(
  parts: readonly MessagePart[]
): Array<TextPart | ToolCallPart | ToolResultPart> {
  const replayed: Array<TextPart | ToolCallPart | ToolResultPart> = [];
  for (const part of parts) {
    if (part.type === 'tool_call' || part.type === 'tool_result') {
      replayed.push(part);
    } else if (part.type === 'text' && part.text) {
      const last = replayed.at(-1);
      if (last?.type === 'text') {
        replayed[replayed.length - 1] = { ...last, text: last.text + part.text };
      } else {
        replayed.push(part);
      }
    }
  }
  return replayed;
}

/** One model response of an AI turn: what it said, then the calls it made together. */
interface ReplayedStep {
  readonly texts: string[];
  readonly calls: Array<{ readonly call: ToolCallPart; readonly result: ToolResultPart }>;
}

/**
 * Splits an AI turn into its steps, for the APIs that want each message with calls
 * answered right after it. Text after a call, and a call after a result, start the
 * next step. A call without a result is left out, because these APIs refuse it.
 */
function answeredSteps(parts: readonly MessagePart[]): ReplayedStep[] {
  const replayed = replayedParts(parts);
  const resultsByCallId = new Map(
    replayed.flatMap((part) =>
      part.type === 'tool_result' ? [[part.toolCallId, part] as const] : []
    )
  );
  const steps: ReplayedStep[] = [];
  let step: ReplayedStep = { texts: [], calls: [] };
  let callsAnswered = false;
  const startNextStep = () => {
    if (step.texts.length > 0 || step.calls.length > 0) steps.push(step);
    step = { texts: [], calls: [] };
    callsAnswered = false;
  };

  for (const part of replayed) {
    if (part.type === 'text') {
      if (!part.text.trim()) continue;
      if (step.calls.length > 0) startNextStep();
      step.texts.push(part.text);
    } else if (part.type === 'tool_call') {
      const result = resultsByCallId.get(part.toolCallId);
      if (!result) continue;
      if (callsAnswered) startNextStep();
      step.calls.push({ call: part, result });
    } else {
      callsAnswered = true;
    }
  }
  startNextStep();
  return steps;
}

// ---------------------------------------------------------------------------
// OpenAI Responses API replay
// ---------------------------------------------------------------------------

/**
 * Builds OpenAI Responses API input items from rich history, in the order the turn happened.
 *
 * Structured parts are reconstructed into:
 * - { role: 'user', content: text }
 * - { role: 'assistant', content: text }
 * - { type: 'function_call', call_id, name, arguments }
 * - { type: 'function_call_output', call_id, output }
 *
 * Falls back to plain text when parts are absent.
 */
export function buildOpenAIResponsesReplay(
  history: ChatTurnContext[]
): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];

  for (const turn of history) {
    if (!turn.parts || turn.parts.length === 0) {
      // Fallback: plain text
      items.push({
        role: turn.role === 'ai' ? 'assistant' : 'user',
        content: turn.text,
      });
      continue;
    }

    // User turns always emit plain text — users don't have structured parts
    if (turn.role === 'user') {
      items.push({ role: 'user', content: turn.text });
      continue;
    }

    for (const part of replayedParts(turn.parts)) {
      if (part.type === 'text') {
        items.push({ role: 'assistant', content: part.text });
      } else if (part.type === 'tool_call') {
        items.push({
          type: 'function_call',
          call_id: part.toolCallId,
          name: part.name,
          arguments: JSON.stringify(part.args),
        });
      } else {
        items.push({
          type: 'function_call_output',
          call_id: part.toolCallId,
          output: part.content,
        });
      }
    }
  }

  return items;
}

// ---------------------------------------------------------------------------
// Gemini Interactions API replay
// ---------------------------------------------------------------------------

/**
 * Wraps plain text as a Gemini Interactions input or output step.
 *
 * @param type - `user_input` for a user turn, `model_output` for an AI turn.
 * @param text - The turn's plain text.
 * @returns A step carrying a single text content block.
 *
 * Usage: geminiTextStep('user_input', 'Hello')
 *        -> { type: 'user_input', content: [{ type: 'text', text: 'Hello' }] }
 */
function geminiTextStep(
  type: 'user_input' | 'model_output',
  text: string
): Record<string, unknown> {
  return { type, content: [{ type: 'text', text }] };
}

/**
 * Builds a Gemini Interactions step list from rich history, in the order the turn happened.
 *
 * `@google/genai` 2.x dropped the `{ role, content }` turn from the
 * Interactions input union; the input is now a flat list of steps.
 *
 * Structured parts are reconstructed into:
 * - { type: 'user_input', content: [{ type: 'text', ... }] }
 * - { type: 'model_output', content: [{ type: 'text', ... }] }
 * - { type: 'function_call', id, name, arguments }        (tool calls)
 * - { type: 'function_result', call_id, name, result }    (tool results)
 *
 * Falls back to plain text when parts are absent.
 */
export function buildGeminiInteractionsReplay(
  history: ChatTurnContext[]
): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = [];

  for (const turn of history) {
    if (!turn.parts || turn.parts.length === 0) {
      if (!turn.text.trim()) continue;
      steps.push(geminiTextStep(turn.role === 'ai' ? 'model_output' : 'user_input', turn.text));
      continue;
    }

    // User turns always emit plain text
    if (turn.role === 'user') {
      if (!turn.text.trim()) continue;
      steps.push(geminiTextStep('user_input', turn.text));
      continue;
    }

    const toolNameByCallId = new Map<string, string>();
    for (const part of replayedParts(turn.parts)) {
      if (part.type === 'text') {
        steps.push(geminiTextStep('model_output', part.text));
      } else if (part.type === 'tool_call') {
        toolNameByCallId.set(part.toolCallId, part.name);
        steps.push({
          type: 'function_call',
          id: part.toolCallId,
          name: part.name,
          arguments: part.args,
        });
      } else {
        steps.push({
          type: 'function_result',
          call_id: part.toolCallId,
          name: toolNameByCallId.get(part.toolCallId) ?? '',
          result: part.content,
          is_error: part.isError ?? false,
        });
      }
    }
  }

  return steps;
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions (openai-compatible) replay
// ---------------------------------------------------------------------------

/**
 * Builds OpenAI Chat Completions message array from rich history, in the order the turn happened.
 *
 * Structured parts are reconstructed into:
 * - { role: 'user', content }
 * - { role: 'assistant', content, tool_calls? }
 * - { role: 'tool', tool_call_id, content }
 *
 * Falls back to plain text when parts are absent.
 */
export function buildChatCompletionsReplay(
  history: ChatTurnContext[]
): Array<OpenAI.ChatCompletionMessageParam> {
  const messages: Array<OpenAI.ChatCompletionMessageParam> = [];

  for (const turn of history) {
    if (!turn.parts || turn.parts.length === 0) {
      messages.push({
        role: turn.role === 'ai' ? 'assistant' : 'user',
        content: turn.text,
      });
      continue;
    }

    // User turns always emit plain text
    if (turn.role === 'user') {
      messages.push({ role: 'user', content: turn.text });
      continue;
    }

    const steps = answeredSteps(turn.parts);
    if (steps.length === 0) messages.push({ role: 'assistant', content: turn.text });
    for (const { texts, calls } of steps) {
      const content = texts.join('') || null;
      if (calls.length === 0) {
        messages.push({ role: 'assistant', content });
        continue;
      }
      messages.push({
        role: 'assistant',
        content,
        tool_calls: calls.map(({ call }) => ({
          id: call.toolCallId,
          type: 'function' as const,
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      });
      for (const { result } of calls) {
        messages.push({ role: 'tool', tool_call_id: result.toolCallId, content: result.content });
      }
    }
  }

  return messages;
}

// ---------------------------------------------------------------------------
// Anthropic Messages replay
// ---------------------------------------------------------------------------

/** Characters the Messages API accepts in a `tool_use` id. */
const ANTHROPIC_TOOL_USE_ID = /^[a-zA-Z0-9_-]+$/;

/**
 * Builds Anthropic messages from rich history, in the order the turn happened.
 *
 * Structured parts are reconstructed into:
 * - { role: 'user', content: text }
 * - { role: 'assistant', content: [text | tool_use, ...] }
 * - { role: 'user', content: [tool_result, ...] }
 *
 * The API rejects a request whose history breaks one of these rules, so:
 * - blank text is left out, and a turn with nothing else is skipped;
 * - a call without a result is left out, and each `tool_use` is answered in the
 *   message right after it;
 * - `tool_use` ids are unique and well-formed, though a chat that switched
 *   providers can hold ids that are neither.
 *
 * Pass `includeToolCalls: false` when the request defines no tools.
 */
export function buildAnthropicReplay(
  history: ReadonlyArray<Pick<ChatTurnContext, 'role' | 'text' | 'parts'>>,
  options: { readonly includeToolCalls: boolean }
): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];
  const claimedIds = new Set<string>();

  const claimToolUseId = (callId: string): string => {
    const base = ANTHROPIC_TOOL_USE_ID.test(callId) ? callId : 'replayed_call';
    let id = base;
    for (let copy = 2; claimedIds.has(id); copy++) id = `${base}_${copy}`;
    claimedIds.add(id);
    return id;
  };

  for (const turn of history) {
    const turnStart = messages.length;

    if (turn.role === 'ai' && turn.parts) {
      const parts = options.includeToolCalls
        ? turn.parts
        : turn.parts.filter((part) => part.type === 'text');
      for (const { texts, calls } of answeredSteps(parts)) {
        const content: Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> = texts.map(
          (text) => ({ type: 'text', text })
        );
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const { call, result } of calls) {
          const id = claimToolUseId(call.toolCallId);
          content.push({ type: 'tool_use', id, name: call.name, input: call.args });
          results.push({
            type: 'tool_result',
            tool_use_id: id,
            content: result.content,
            is_error: result.isError ?? false,
          });
        }
        messages.push({ role: 'assistant', content });
        if (results.length > 0) messages.push({ role: 'user', content: results });
      }
    }

    if (messages.length === turnStart && turn.text.trim()) {
      messages.push({ role: turn.role === 'ai' ? 'assistant' : 'user', content: turn.text });
    }
  }

  return messages;
}
