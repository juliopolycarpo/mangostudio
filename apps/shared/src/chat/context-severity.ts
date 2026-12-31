/**
 * The band a context-window ratio falls in.
 *
 * The hub persists one beside every snapshot it estimates, and the app's
 * context rings band the ratio again by the user's own thresholds, so a ring
 * escalates where the chat's warning banner does.
 */

import type { Static } from 'typebox';

import type { ContextSettings, ContextSeveritySchema } from './schemas';

/**
 * Threshold category for UI display.
 *
 * Derived from the schema that already carries it on `ContextInfo`, so the
 * wire shape and the band this file computes cannot name different sets.
 */
export type ContextSeverity = Static<typeof ContextSeveritySchema>;

/** The settings that move the bands. */
export type ContextThresholds = Pick<
  ContextSettings,
  'warningThreshold' | 'dangerThreshold' | 'hardStopThreshold'
>;

/** The context settings nobody has changed; the bands below default to them. */
export const DEFAULT_CONTEXT_SETTINGS: ContextSettings = {
  compactionBehavior: 'ask',
  warningThreshold: 0.85,
  dangerThreshold: 0.92,
  hardStopThreshold: 0.97,
  preferredSummaryModel: 'current_model',
};

/** Where `info` starts. No setting moves it: nothing but a log level reads it. */
const CONTEXT_INFO_THRESHOLD = 0.7;

/**
 * `warning`, `danger` and `critical` start at the warning, danger and hard stop
 * thresholds. Pass the user's to agree with what they configured.
 *
 * @example getContextSeverity(0.8, { ...DEFAULT_CONTEXT_SETTINGS, warningThreshold: 0.75 }) // 'warning'
 */
export function getContextSeverity(
  ratio: number,
  thresholds: ContextThresholds = DEFAULT_CONTEXT_SETTINGS
): ContextSeverity {
  if (ratio >= thresholds.hardStopThreshold) return 'critical';
  if (ratio >= thresholds.dangerThreshold) return 'danger';
  if (ratio >= thresholds.warningThreshold) return 'warning';
  return ratio >= CONTEXT_INFO_THRESHOLD ? 'info' : 'normal';
}
