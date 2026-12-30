/**
 * Context windows of Claude models: the one the Models API reported, else the
 * curated table.
 */

import { getModelContextLimit } from '../core/context-policy';

/** `max_input_tokens` by model id, kept from the last listing in this process. */
const reportedLimitByModel = new Map<string, number>();

/** Remembers a listed model's window; the API sends `null` when it does not know one. */
export function recordReportedContextLimit(
  modelId: string,
  maxInputTokens: number | null | undefined
): void {
  if (maxInputTokens) reportedLimitByModel.set(modelId, maxInputTokens);
}

/** Input window of a Claude model, for the catalog and for a turn's context usage. */
// Usage: getAnthropicContextLimit('claude-opus-5-6'); // 1000000
export function getAnthropicContextLimit(modelId: string): number {
  return reportedLimitByModel.get(modelId) ?? getModelContextLimit(modelId);
}
