/**
 * Model-family-aware reasoning configuration for Gemini.
 *
 * Gemini 3+ uses `thinkingLevel` (enum: LOW/MEDIUM/HIGH/MINIMAL).
 * Gemini 2.5 uses `thinkingBudget` (integer token count) via the generateContent
 * SDK. The Interactions API has no `thinking_budget` field, but does support
 * `thinking_summaries: 'auto'` to stream thought content at the model's default
 * budget. Gemini 2.0 and older do not support thinking at all.
 */

import type { ReasoningEffort } from '@mangostudio/shared/types';
import { getGeminiFamily } from '@mangostudio/shared/utils/model-detection';

/**
 * Models that accept the `minimal` level: Gemini 3 Flash and Flash-Lite up to 3.6,
 * Gemini Helium and Robotics-ER 2. Gemini 3.8 Flash and the other Gemini 4 models
 * answer it with an error, so a model not listed gets `low`, which they all accept.
 * https://ai.google.dev/gemini-api/docs/thinking#thinking-levels
 */
const MINIMAL_LEVEL_MODELS = /^gemini-(?:3(?:\.[0-6])?-flash|helium|robotics-er-2)(?:-|$)/i;

/** The lowest level a Gemini 3+ model accepts; none of them can turn thinking off. */
function lowestThinkingLevel(modelName: string): 'minimal' | 'low' {
  return MINIMAL_LEVEL_MODELS.test(modelName) ? 'minimal' : 'low';
}

// ---------------------------------------------------------------------------
// Text API config (generateContentStream → config.thinkingConfig)
// ---------------------------------------------------------------------------

export interface GeminiTextThinkingConfig {
  includeThoughts: boolean;
  thinkingLevel?: string;
  thinkingBudget?: number;
}

const TEXT_LEVEL_MAP: Record<ReasoningEffort, string> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'HIGH',
  max: 'HIGH',
};

const TEXT_BUDGET_MAP: Record<ReasoningEffort, number> = {
  low: 1024,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
  max: 32768,
};

function isGemini25Pro(modelName: string): boolean {
  return /gemini-2\.5-pro/i.test(modelName);
}

export function buildTextThinkingConfig(
  modelName: string,
  thinkingEnabled: boolean,
  reasoningEffort: ReasoningEffort
): GeminiTextThinkingConfig | undefined {
  const family = getGeminiFamily(modelName);

  // Gemini 2.0 and older have no thinking support
  if (family === 'gemini-legacy') return undefined;

  if (family === 'gemini-2.5') {
    if (!thinkingEnabled) {
      // 2.5 Pro cannot fully disable — use minimum (128)
      // 2.5 Flash/Flash-Lite can disable (budget=0)
      const budget = isGemini25Pro(modelName) ? 128 : 0;
      return { includeThoughts: false, thinkingBudget: budget };
    }
    const budget =
      reasoningEffort === 'high' && isGemini25Pro(modelName)
        ? 32768
        : TEXT_BUDGET_MAP[reasoningEffort];
    return { includeThoughts: true, thinkingBudget: budget };
  }

  // Gemini 3+
  if (!thinkingEnabled) {
    return { includeThoughts: false, thinkingLevel: lowestThinkingLevel(modelName).toUpperCase() };
  }
  return { includeThoughts: true, thinkingLevel: TEXT_LEVEL_MAP[reasoningEffort] };
}

// ---------------------------------------------------------------------------
// Interactions API config (generation_config for interactions.create)
//
// The Interactions API GenerationConfig schema supports `thinking_level` and
// `thinking_summaries`. It does NOT have a `thinking_budget` field.
// Gemini 2.5 models don't support `thinking_level`, but they do support
// `thinking_summaries: 'auto'` to stream thought content at the model's
// default budget.
// ---------------------------------------------------------------------------

export interface GeminiInteractionsThinkingConfig {
  thinking_level?: string;
  thinking_summaries?: string;
}

const INTERACTIONS_LEVEL_MAP: Record<ReasoningEffort, string> = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
};

export function buildInteractionsThinkingConfig(
  modelName: string,
  thinkingEnabled: boolean,
  reasoningEffort: ReasoningEffort
): GeminiInteractionsThinkingConfig | undefined {
  const family = getGeminiFamily(modelName);

  // Gemini 2.0 and older — no thinking support
  if (family === 'gemini-legacy') return undefined;

  if (family === 'gemini-2.5') {
    // The Interactions API schema has no thinking_budget or thinking_level for
    // Gemini 2.5. thinking_summaries is the only knob: set it to 'auto' so
    // the model returns thought content at its default budget. When thinking
    // is disabled, omit the config entirely to avoid unexpected API errors.
    if (!thinkingEnabled) return undefined;
    return { thinking_summaries: 'auto' };
  }

  // Gemini 3+
  if (!thinkingEnabled) {
    return { thinking_level: lowestThinkingLevel(modelName), thinking_summaries: 'auto' };
  }
  return {
    thinking_level: INTERACTIONS_LEVEL_MAP[reasoningEffort],
    thinking_summaries: 'auto',
  };
}
