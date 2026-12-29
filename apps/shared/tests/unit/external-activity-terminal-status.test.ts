import { describe, expect, it } from 'bun:test';

import {
  EXTERNAL_TURN_TERMINAL_REASONS,
  type ExternalActivityStatus,
  externalActivityStatusForTerminal,
  type ExternalTurnTerminalReason,
  unansweredApprovalSourceForTerminal,
} from '../../src/external-agents';

const EXPECTED_STATUSES = {
  completed: 'completed',
  'cancelled-by-user': 'cancelled',
  interrupted: 'cancelled',
  'vendor-error': 'failed',
  'runtime-disconnected': 'failed',
  'hub-restarted': 'failed',
  'sequence-gap': 'failed',
  'limit-exceeded': 'failed',
  'consent-revoked': 'cancelled',
  'disclosure-withdrawn': 'cancelled',
  'session-lost': 'failed',
  'acceptance-unknown': 'failed',
} satisfies Record<ExternalTurnTerminalReason, ExternalActivityStatus>;

describe('an approval nobody answered', () => {
  it.each([...EXTERNAL_TURN_TERMINAL_REASONS])('ends as the turn did on %s', (reason) => {
    expect(unansweredApprovalSourceForTerminal(reason)).toBe(
      reason === 'cancelled-by-user' ? 'cancelled' : 'expired'
    );
  });
});

describe('external activity terminal fallback', () => {
  it.each([...EXTERNAL_TURN_TERMINAL_REASONS])('uses the intended status for %s', (reason) => {
    expect(externalActivityStatusForTerminal(reason)).toBe(EXPECTED_STATUSES[reason]);
  });
});
