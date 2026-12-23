/**
 * Typed narrowing helpers for Google GenAI Interactions SDK boundaries.
 *
 * Accepts streaming events from the Interactions API and provides
 * well-typed accessors so the provider file stays free of unsafe casts.
 */
import type { Interactions } from '@google/genai/web';

import { describeCutShortReply } from '../core/cut-short-reply';

type StepStart = Interactions.StepStart;
type StepDelta = Interactions.StepDelta;
type FunctionCallStep = Interactions.FunctionCallStep;
export type InteractionSSEEvent = Interactions.InteractionSSEEvent;
type GeminiUsage = Interactions.Usage;
type CreateModelInteractionParamsStreaming = Interactions.CreateModelInteractionParamsStreaming;

// ---------------------------------------------------------------------------
// SDK boundary cast — Gemini Interactions API
//
// The Interactions SDK's CreateModelInteractionParamsStreaming type is strict
// about its property shapes, but our builder constructs params dynamically
// (optional tools, thinking config, history replay). This wrapper contains
// the single cast.
// ---------------------------------------------------------------------------

export function toInteractionParams(
  params: Record<string, unknown>
): CreateModelInteractionParamsStreaming {
  return params as unknown as CreateModelInteractionParamsStreaming;
}

// ---------------------------------------------------------------------------
// Step-start narrowing
// ---------------------------------------------------------------------------

/** Check whether a step.start event opens a function_call step. */
export function isFunctionCallStart(step: StepStart['step']): step is FunctionCallStep {
  return step.type === 'function_call';
}

/**
 * Extracts the text a `model_output` / `thought` step.start already carries.
 *
 * A `step.start` can open with the turn's first chunk already attached, with
 * subsequent `step.delta` events continuing (not repeating) it — the
 * documented v2 shape is concatenation, so this text is a prefix to render,
 * not a duplicate of what the deltas will send.
 *
 * Usage: extractInlineStepText({ type: 'model_output', content: [{ type: 'text', text: 'Hi' }] })
 *        -> 'Hi'
 */
export function extractInlineStepText(step: StepStart['step']): string {
  const content =
    step.type === 'model_output' ? step.content : step.type === 'thought' ? step.summary : [];
  return (content ?? [])
    .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

// ---------------------------------------------------------------------------
// Interaction status narrowing
// ---------------------------------------------------------------------------

/**
 * Interaction statuses that end a turn without a finished reply, and the reason
 * to report for each.
 *
 * Deliberately narrow. `requires_action` is absent because it is the ordinary
 * terminal status of a turn that called a tool and is waiting for its result.
 * `budget_exceeded` is present because it only ever arrives on
 * `interaction.status_update`, never on `interaction.completed`: the API halted
 * the interaction rather than finishing it.
 */
const ABANDONED_INTERACTION_REASONS = new Map<string, string>([
  ['budget_exceeded', 'Gemini halted the interaction: the token budget was exceeded.'],
  ['cancelled', 'Gemini cancelled the interaction before it produced a result.'],
  ['failed', 'Gemini reported that the interaction failed.'],
]);

/**
 * Describe an interaction status that the turn must not treat as a success.
 *
 * Returns the reason to report, or `undefined` for any other status. The API
 * defines `incomplete` as completed with incomplete results, such as at the
 * output limit: the text stays, and the user is told that it was cut short.
 *
 * Usage: describeAbandonedInteraction('failed')
 *        -> 'Gemini reported that the interaction failed.'
 */
export function describeAbandonedInteraction(status: string): string | undefined {
  if (status === 'incomplete') return describeCutShortReply(status);
  return ABANDONED_INTERACTION_REASONS.get(status);
}

// ---------------------------------------------------------------------------
// Step-delta narrowing
// ---------------------------------------------------------------------------

export type NarrowedGeminiDelta =
  | { kind: 'thought_summary'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'arguments_delta'; arguments: string }
  | { kind: 'thought_signature' }
  | { kind: 'other' };

/** Narrow a StepDelta's delta union into a simple discriminated shape. */
export function narrowGeminiDelta(delta: StepDelta['delta']): NarrowedGeminiDelta {
  switch (delta.type) {
    case 'thought_summary': {
      const text = delta.content && 'text' in delta.content ? delta.content.text : '';
      return { kind: 'thought_summary', text };
    }
    case 'text':
      return { kind: 'text', text: delta.text };
    case 'arguments_delta':
      return { kind: 'arguments_delta', arguments: delta.arguments ?? '' };
    case 'thought_signature':
      return { kind: 'thought_signature' };
    default:
      return { kind: 'other' };
  }
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

export interface GeminiCacheUsageResult {
  cachedTokens: number;
  totalInputTokens: number;
}

/** Extract cache-aware usage stats from a Gemini Interaction. */
export function extractGeminiUsage(usage: GeminiUsage | undefined): GeminiCacheUsageResult {
  return {
    cachedTokens: usage?.total_cached_tokens ?? 0,
    totalInputTokens: usage?.total_input_tokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// generateContent outcome — shared by text, text streaming and images
// ---------------------------------------------------------------------------

/** The parts of a `generateContent` response that say whether it was refused or cut short. */
export interface GeminiResponseOutcome {
  promptFeedback?: { blockReason?: string };
  candidates?: ReadonlyArray<{ finishReason?: unknown }>;
}

/** Throws when Gemini blocked the prompt or stopped for any reason other than `STOP`. */
export function assertGeminiResponse(response: GeminiResponseOutcome): void {
  if (response.promptFeedback?.blockReason) {
    throw new Error(`Prompt blocked: ${response.promptFeedback.blockReason}`);
  }

  const finishReason = formatGeminiFinishReason(response.candidates?.[0]?.finishReason);
  if (finishReason && finishReason !== 'STOP') {
    // Gemini spells the reasons other vendors share in capitals, such as `MAX_TOKENS`.
    throw new Error(
      describeCutShortReply(finishReason.toLowerCase()) ?? `Generation stopped: ${finishReason}`
    );
  }
}

function formatGeminiFinishReason(finishReason: unknown): string | null {
  if (typeof finishReason === 'string') return finishReason;
  if (typeof finishReason === 'number' || typeof finishReason === 'boolean') {
    return `${finishReason}`;
  }
  return null;
}
