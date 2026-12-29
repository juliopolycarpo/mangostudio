import { describe, expect, it } from 'bun:test';

import type { ExternalAgentEvent } from '@mangostudio/shared/external-agents';

import { restateOnHubClock } from '../../../../src/modules/external-agents/domain/external-hub-clock';

const HOUR_MS = 3_600_000;
const HUB_NOW = 1_800_000_000_000;

function approval(expiresAtMs: number): ExternalAgentEvent {
  return {
    type: 'approval_requested',
    request: {
      requestId: 'req-1',
      kind: 'command',
      title: 'Run the migration',
      options: [{ id: 'approve', isDestructive: false }],
      expiresAtMs,
    },
  };
}

describe('restateOnHubClock', () => {
  it.each([
    ['behind', -2 * HOUR_MS],
    ['ahead', 2 * HOUR_MS],
  ])('keeps the time an approval has left when the runtime clock is %s', (_label, offset) => {
    const runtimeNow = HUB_NOW + offset;

    const restated = restateOnHubClock(approval(runtimeNow + 60_000), runtimeNow, HUB_NOW);

    expect(restated).toEqual(approval(HUB_NOW + 60_000));
  });

  it('leaves no time on an approval whose deadline had already passed', () => {
    expect(restateOnHubClock(approval(0), HUB_NOW, HUB_NOW)).toEqual(approval(HUB_NOW));
  });

  it.each([
    ['behind', -2 * HOUR_MS],
    ['ahead', 2 * HOUR_MS],
  ])('keeps the age of a quota snapshot when the runtime clock is %s', (_label, offset) => {
    const runtimeNow = HUB_NOW + offset;
    const limits = (observedAtMs: number): ExternalAgentEvent => ({
      type: 'account_limits',
      limits: { targetId: 'codex', windows: [{ usedPercent: 42 }], observedAtMs },
    });

    const restated = restateOnHubClock(limits(runtimeNow - 1_000), runtimeNow, HUB_NOW);

    expect(restated).toEqual(limits(HUB_NOW - 1_000));
  });

  it('passes an event without a runtime time through', () => {
    const event: ExternalAgentEvent = { type: 'text_delta', text: 'a' };

    expect(restateOnHubClock(event, 1, HUB_NOW)).toBe(event);
  });
});
