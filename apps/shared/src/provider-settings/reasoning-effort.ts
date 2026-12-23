import type { ReasoningPolicy } from './schemas';

type ReasoningEffort = ReasoningPolicy['defaultEffort'];

/**
 * The effort a provider uses when asked for `effort`: the same one when it
 * takes it, its highest for the two efforts above `high`, else its default.
 * The hub and the composer share it, so the chip names the effort that runs.
 *
 * @example
 * clampReasoningEffort('max', { supportedEfforts: ['low', 'high'], defaultEffort: 'low', maxEffort: 'high' }); // 'high'
 */
export function clampReasoningEffort(
  effort: ReasoningEffort,
  policy: Pick<ReasoningPolicy, 'supportedEfforts' | 'defaultEffort' | 'maxEffort'>
): ReasoningEffort {
  if (policy.supportedEfforts.includes(effort)) return effort;
  if (effort === 'max' || effort === 'xhigh') return policy.maxEffort ?? policy.defaultEffort;
  return policy.defaultEffort;
}
