/**
 * Output-token and extended-thinking budgets for Anthropic Messages requests.
 *
 * Single source of truth for the effort → token-budget mapping and `max_tokens`,
 * shared by the agentic tool loop and the plain text-streaming path.
 */

import type { ReasoningEffort } from '@mangostudio/shared/types';

export interface AnthropicThinkingConfig {
  type: 'enabled';
  budget_tokens: number;
}

const DEFAULT_BUDGET_TOKENS = 2048;
/** Smallest thinking budget the API accepts. */
const MIN_BUDGET_TOKENS = 1024;

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_MAX_TOKENS_WITH_THINKING = 16_000;

const BUDGET_TOKENS_BY_EFFORT: Record<ReasoningEffort, number> = {
  low: 1024,
  medium: 2048,
  high: 8192,
  xhigh: 8192,
  max: 8192,
};

/**
 * Builds the Anthropic `thinking` config, or undefined when thinking is off.
 *
 * `max_tokens` counts thinking too and must exceed the budget, so under a user
 * limit thinking takes at most half of it, and is left out when that half is
 * below the smallest budget the API accepts.
 */
// Usage: const thinking = buildAnthropicThinkingConfig(true, 'high');
export function buildAnthropicThinkingConfig(
  thinkingEnabled: boolean,
  effort: ReasoningEffort,
  maxOutputTokens = Number.POSITIVE_INFINITY
): AnthropicThinkingConfig | undefined {
  if (!thinkingEnabled) return undefined;
  const budgetTokens = Math.min(
    BUDGET_TOKENS_BY_EFFORT[effort] ?? DEFAULT_BUDGET_TOKENS,
    Math.floor(maxOutputTokens / 2)
  );
  if (budgetTokens < MIN_BUDGET_TOKENS) return undefined;
  return { type: 'enabled', budget_tokens: budgetTokens };
}

/** Resolves `max_tokens`: the user's limit, or a default with room for thinking. */
export function resolveAnthropicMaxTokens(
  thinkingConfig: AnthropicThinkingConfig | undefined,
  maxOutputTokens?: number
): number {
  return (
    maxOutputTokens ?? (thinkingConfig ? DEFAULT_MAX_TOKENS_WITH_THINKING : DEFAULT_MAX_TOKENS)
  );
}
