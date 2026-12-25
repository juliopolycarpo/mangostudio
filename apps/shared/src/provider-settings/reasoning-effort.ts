import type { ReasoningPolicy } from './schemas';

type ReasoningEffort = ReasoningPolicy['defaultEffort'];

/**
 * The effort a provider uses when asked for `effort`: the same one when it
 * takes it, `high` for `xhigh`, its highest for `max`, else its default.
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
  // Never more than was asked for: a provider can take `max` and not `xhigh`.
  if (effort === 'xhigh' && policy.supportedEfforts.includes('high')) return 'high';
  if (effort === 'max' || effort === 'xhigh') return policy.maxEffort ?? policy.defaultEffort;
  return policy.defaultEffort;
}
