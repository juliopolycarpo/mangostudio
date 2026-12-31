import type { ExternalActivityPart } from '@mangostudio/shared/types';

/** A completed Codex shell call as it appears in a message. */
export function activityPart(overrides: Partial<ExternalActivityPart> = {}): ExternalActivityPart {
  return {
    type: 'external_activity',
    targetId: 'codex',
    callId: 'call-1',
    name: 'shell',
    kind: 'command',
    title: 'bun run build',
    status: 'completed',
    ...overrides,
  };
}
