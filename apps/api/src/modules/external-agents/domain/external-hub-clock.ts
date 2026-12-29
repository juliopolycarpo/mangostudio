import type { ExternalAgentEvent } from '@mangostudio/shared/external-agents';

/**
 * Restates the runtime machine's times in a live event on the hub's clock.
 *
 * The two clocks can be hours apart, so a runtime time is only meaningful beside another one:
 * `emittedAtMs` is read on the same clock, which makes the difference a duration the hub can add
 * to its own `now`. Times the vendor's service issues (`resetsAtMs`) are left alone.
 *
 * Usage: restateOnHubClock(envelope.event, envelope.emittedAtMs, Date.now())
 */
export function restateOnHubClock(
  event: ExternalAgentEvent,
  emittedAtMs: number,
  now: number
): ExternalAgentEvent {
  if (event.type === 'approval_requested') {
    const timeLeftMs = Math.max(0, event.request.expiresAtMs - emittedAtMs);
    return { ...event, request: { ...event.request, expiresAtMs: now + timeLeftMs } };
  }
  if (event.type === 'account_limits') {
    const ageMs = Math.max(0, emittedAtMs - event.limits.observedAtMs);
    return { ...event, limits: { ...event.limits, observedAtMs: Math.max(0, now - ageMs) } };
  }
  return event;
}
