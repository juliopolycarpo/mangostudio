import { describe, expect, it } from 'bun:test';

import {
  type ExternalAgentEvent,
  type ExternalTurnTerminalReason,
  MAX_EXTERNAL_NOTICES_PER_TURN,
} from '@mangostudio/shared/external-agents';
import { mergeMessageParts } from '@mangostudio/shared/generation';
import type {
  ExternalActivityPart,
  ExternalApprovalPart,
  ExternalSteerPart,
} from '@mangostudio/shared/types';

import { ExternalTurnTranscript } from '../../../../src/modules/external-agents/domain/external-turn-transcript';

function transcript(overrides: { maxBytes?: number; maxEvents?: number } = {}) {
  return new ExternalTurnTranscript({
    targetId: 'codex',
    sessionId: 'session-1',
    startedAt: 1_000,
    ...overrides,
  });
}

function feed(
  target: ExternalTurnTranscript,
  events: readonly ExternalAgentEvent[],
  startSequence = 1
) {
  return events.map((event, index) =>
    target.apply(event, { sequence: startSequence + index, at: 2_000 + index })
  );
}

const APPROVAL: Extract<ExternalAgentEvent, { type: 'approval_requested' }> = {
  type: 'approval_requested',
  request: {
    requestId: 'req-1',
    kind: 'command',
    title: 'Run rm -rf build',
    options: [
      { id: 'approve', isDestructive: false },
      { id: 'deny', isDestructive: true },
    ],
    expiresAtMs: 9_999,
  },
};

const TERMINAL_ACTIVITY_STATUSES = {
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
} satisfies Record<ExternalTurnTerminalReason, ExternalActivityPart['status']>;

describe('ExternalTurnTranscript', () => {
  it('opens with the turn record so a transcript always names its owner', () => {
    const parts = transcript().parts;

    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      type: 'external_turn',
      targetId: 'codex',
      sessionId: 'session-1',
      status: 'active',
    });
  });

  it('accumulates prose into one block and keeps reasoning separate', () => {
    const target = transcript();
    feed(target, [
      { type: 'text_delta', text: 'Hello ' },
      { type: 'text_delta', text: 'world' },
      { type: 'reasoning_delta', text: 'thinking' },
      { type: 'text_delta', text: '!' },
    ]);

    expect(target.text).toBe('Hello world!');
    expect(target.parts.map((part) => part.type)).toEqual([
      'external_turn',
      'text',
      'thinking',
      'text',
    ]);
  });

  it('holds one part per run while deltas stream, already in merged form', () => {
    const target = transcript();
    feed(target, [
      ...Array.from({ length: 1_024 }, () => ({ type: 'reasoning_delta' as const, text: 'r' })),
      ...Array.from({ length: 1_024 }, () => ({ type: 'text_delta' as const, text: 'abcd' })),
    ]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'thinking', 'text']);
    expect(JSON.stringify(mergeMessageParts(target.parts))).toBe(JSON.stringify(target.parts));
  });

  it('opens an empty thinking part when a reasoning phase starts', () => {
    const target = transcript();
    feed(target, [{ type: 'reasoning_started' }]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'thinking']);
    expect(target.parts.at(-1)).toMatchObject({ type: 'thinking', text: '' });
  });

  /**
   * `display: "omitted"` is the API default on current models, so a reasoning
   * phase producing zero characters is the common case. Left sealed, a reload
   * would show a completed, permanently empty collapsed block for every
   * ordinary turn — not a bug the user did anything to cause.
   */
  it('drops a trailing reasoning phase that received no text once the turn ends', () => {
    const target = transcript();
    feed(target, [{ type: 'reasoning_started' }, { type: 'completed' }]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn']);
  });

  it('keeps a reasoning phase that received text, even though the block started empty', () => {
    const target = transcript();
    feed(target, [
      { type: 'reasoning_started' },
      { type: 'reasoning_delta', text: 'weighing it' },
      { type: 'completed' },
    ]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'thinking']);
    expect(target.parts.at(-1)).toMatchObject({ type: 'thinking', text: 'weighing it' });
  });

  /**
   * The vendor closing an empty phase is a statement that it was withheld, not
   * that it is still running — so it goes at that moment, wherever it sits.
   * Position never enters into it: a blank collapsed block in the middle of a
   * transcript is exactly as unreadable as one at the end.
   */
  it('drops an empty reasoning phase the vendor closed, mid-transcript', () => {
    const target = transcript();
    feed(target, [
      { type: 'reasoning_started' },
      { type: 'reasoning_ended' },
      {
        type: 'activity_started',
        callId: 'call-1',
        activity: { name: 'shell', kind: 'command', title: 'ls' },
      },
      { type: 'completed' },
    ]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'external_activity']);
  });

  it('keeps a closed reasoning phase that received text', () => {
    const target = transcript();
    feed(target, [
      { type: 'reasoning_started' },
      { type: 'reasoning_delta', text: 'weighing it' },
      { type: 'reasoning_ended' },
      { type: 'text_delta', text: 'here it is' },
      { type: 'completed' },
    ]);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'thinking', 'text']);
  });

  it('records activity as external_activity, never as a tool call', () => {
    const target = transcript();
    feed(target, [
      {
        type: 'activity_started',
        callId: 'call-1',
        activity: { name: 'shell', kind: 'command', title: 'ls -la' },
      },
      { type: 'activity_updated', callId: 'call-1', update: { detail: 'running' } },
      { type: 'activity_completed', callId: 'call-1', result: { status: 'failed' } },
    ]);

    const activity = target.parts.find(
      (part): part is ExternalActivityPart => part.type === 'external_activity'
    );
    expect(activity).toMatchObject({
      callId: 'call-1',
      name: 'shell',
      detail: 'running',
      status: 'failed',
      isError: true,
    });
    expect(target.parts.some((part) => part.type === 'tool_call')).toBe(false);
    expect(target.parts.some((part) => part.type === 'tool_result')).toBe(false);
  });

  it.each(Object.entries(TERMINAL_ACTIVITY_STATUSES))(
    'settles all open activities and reasoning on %s when close events are omitted',
    (reason, status) => {
      const target = transcript();
      feed(target, [
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'before the work' },
        {
          type: 'activity_started',
          callId: 'call-1',
          activity: { name: 'shell', kind: 'command', title: 'ls', detail: 'listing' },
        },
        {
          type: 'activity_started',
          callId: 'call-2',
          activity: { name: 'read', kind: 'other', title: 'README.md', truncated: true },
        },
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'after the work' },
      ]);
      target.finalize(reason as ExternalTurnTerminalReason, 5_000);

      // The writer persists this exact JSON projection, including part order.
      const persisted = JSON.parse(JSON.stringify(target.parts));
      expect(persisted.map((part: { type: string }) => part.type)).toEqual([
        'external_turn',
        'thinking',
        'external_activity',
        'external_activity',
        'thinking',
      ]);
      expect(persisted[0]).toMatchObject({
        status: 'terminal',
        terminalReason: reason,
        updatedAt: 5_000,
        lastSequence: 6,
        eventCount: 6,
      });
      expect(persisted[1]).toEqual({ type: 'thinking', text: 'before the work' });
      expect(persisted[2]).toMatchObject({ callId: 'call-1', detail: 'listing', status });
      expect(persisted[3]).toMatchObject({ callId: 'call-2', truncated: true, status });
      expect(persisted[2].isError).toBe(status === 'failed' ? true : undefined);
      expect(persisted[3].isError).toBe(status === 'failed' ? true : undefined);
      expect(persisted[4]).toEqual({
        type: 'thinking',
        text: 'after the work',
        ...(reason === 'completed' ? {} : { incomplete: true }),
      });
      expect(target.terminated).toBe(true);

      const snapshot = JSON.stringify(target.parts);
      target.finalize('completed', 6_000);
      target.finalize('vendor-error', 7_000);
      expect(JSON.stringify(target.parts)).toBe(snapshot);
    }
  );

  it.each(['completed', 'cancelled', 'error'] as const)(
    'settles an omitted activity close when the vendor sends %s',
    (terminalType) => {
      const target = transcript();
      const terminalEvents: ExternalAgentEvent[] =
        terminalType === 'error'
          ? [{ type: 'error', error: { code: 'adapter-stream', message: 'vendor failed' } }]
          : terminalType === 'cancelled'
            ? [{ type: 'cancelled' }, { type: 'completed' }]
            : [{ type: 'completed' }];
      const applications = feed(target, [
        {
          type: 'activity_started',
          callId: 'call-1',
          activity: { name: 'shell', kind: 'command', title: 'ls' },
        },
        { type: 'reasoning_started' },
        ...terminalEvents,
      ]);
      const reason =
        terminalType === 'error'
          ? 'vendor-error'
          : terminalType === 'cancelled'
            ? 'interrupted'
            : 'completed';

      expect(applications.at(-1)).toEqual({ durable: true, terminal: reason });
      expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'external_activity']);
      expect(target.parts[1]).toMatchObject({ status: TERMINAL_ACTIVITY_STATUSES[reason] });
      expect(target.turnPart.terminalReason).toBe(reason);

      const snapshot = JSON.stringify(target.parts);
      const lateCloses = feed(
        target,
        [
          {
            type: 'activity_completed',
            callId: 'call-1',
            result: { status: 'completed', detail: 'late success' },
          },
          { type: 'reasoning_ended' },
        ],
        applications.length + 1
      );
      expect(lateCloses).toEqual([{ durable: false }, { durable: false }]);
      expect(JSON.stringify(target.parts)).toBe(snapshot);
    }
  );

  it.each(['completed', 'failed', 'cancelled'] as const)(
    'preserves an explicit %s result through terminal settlement and ignores late closes',
    (status) => {
      const target = transcript();
      feed(target, [
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'a finished thought' },
        { type: 'reasoning_ended' },
        {
          type: 'activity_started',
          callId: 'call-1',
          activity: { name: 'shell', kind: 'command', title: 'ls' },
        },
        {
          type: 'activity_completed',
          callId: 'call-1',
          result: { status, detail: 'explicit result', truncated: true },
        },
      ]);
      const explicitResult = JSON.stringify(target.parts[2]);
      target.finalize('cancelled-by-user', 5_000);
      expect(JSON.stringify(target.parts[2])).toBe(explicitResult);

      const snapshot = JSON.stringify(target.parts);
      const applications = feed(
        target,
        [
          {
            type: 'activity_completed',
            callId: 'call-1',
            result: { status: 'completed', detail: 'late result' },
          },
          { type: 'reasoning_started' },
          { type: 'reasoning_delta', text: 'late thought' },
          { type: 'completed' },
          { type: 'error', error: { code: 'adapter-stream', message: 'late failure' } },
        ],
        6
      );

      expect(applications).toEqual(Array.from({ length: 5 }, () => ({ durable: false })));
      expect(JSON.stringify(target.parts)).toBe(snapshot);
    }
  );

  it('keeps the vendor option set untouched and reports the request to its caller', () => {
    const target = transcript();
    const [application] = feed(target, [APPROVAL]);

    expect(application?.approvalRequested?.requestId).toBe('req-1');
    const approval = target.parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval?.options).toEqual(APPROVAL.request.options);
    expect(approval?.decisionSource).toBeUndefined();
  });

  it('marks an outstanding approval expired without inventing a chosen option', () => {
    const target = transcript();
    feed(target, [APPROVAL]);

    expect(target.pendingApprovalIds()).toEqual(['req-1']);
    target.resolveApproval('req-1', { source: 'expired', at: 5_000 });

    const approval = target.parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval?.decisionSource).toBe('expired');
    expect(approval?.decision).toBeUndefined();
    expect(target.pendingApprovalIds()).toEqual([]);
  });

  it('merges sparse usage instead of letting a later report erase an earlier field', () => {
    const target = transcript();
    feed(target, [
      { type: 'usage', usage: { inputTokens: 100 } },
      { type: 'usage', usage: { outputTokens: 20 } },
    ]);

    expect(target.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it('accumulates usage that arrives before completion', () => {
    const target = transcript();
    feed(target, [{ type: 'usage', usage: { inputTokens: 7 } }, { type: 'completed' }]);

    expect(target.usage).toEqual({ inputTokens: 7 });
    expect(target.turnPart.terminalReason).toBe('completed');
  });

  it('keeps the vendor error structured on the turn record', () => {
    const target = transcript();
    const [application] = feed(target, [
      {
        type: 'error',
        error: { code: 'adapter-stream', message: 'boom', vendorCode: 'E_BOOM', retryable: false },
      },
    ]);

    expect(application?.terminal).toBe('vendor-error');
    expect(target.turnPart.error).toMatchObject({ vendorCode: 'E_BOOM', retryable: false });
  });

  it('keeps the sign-in remedy beside a turn the agent refused because it is signed out', () => {
    const target = new ExternalTurnTranscript({
      targetId: 'cursor',
      sessionId: 'session-1',
      startedAt: 1_000,
    });
    feed(target, [
      {
        type: 'error',
        error: {
          code: 'acp-auth-required',
          message: 'authentication required; to sign in: cursor-agent login',
          vendorCode: '-32000',
          retryable: false,
        },
      },
    ]);

    expect({ code: target.turnPart.error?.code, remedy: target.turnPart.remedy }).toEqual({
      code: 'acp-auth-required',
      remedy: { kind: 'sign-in', command: 'cursor-agent login' },
    });
  });

  it('keeps the selector reason, remedy and build beside an error recorded with a refusal', () => {
    const target = transcript();

    target.recordError(
      { code: 'turn-start', message: 'too old' },
      {
        unavailableReason: 'version-unsupported',
        remedy: { kind: 'update' },
        requiredVersion: '0.153.4',
      }
    );

    expect({
      code: target.turnPart.error?.code,
      reason: target.turnPart.unavailableReason,
      remedy: target.turnPart.remedy,
      version: target.turnPart.requiredVersion,
    }).toEqual({
      code: 'turn-start',
      reason: 'version-unsupported',
      remedy: { kind: 'update' },
      version: '0.153.4',
    });
  });

  it('keeps no reason beside an error recorded without a refusal', () => {
    const target = transcript();

    target.recordError({ code: 'turn-start', message: 'launch failed' });

    expect([target.turnPart.unavailableReason, target.turnPart.requiredVersion]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('keeps no remedy beside any other vendor error', () => {
    const target = transcript();
    feed(target, [{ type: 'error', error: { code: 'adapter-stream', message: 'boom' } }]);

    expect(target.turnPart.remedy).toBeUndefined();
  });

  it('terminates on the event budget and keeps what it already had', () => {
    const target = transcript({ maxEvents: 2 });
    const applications = feed(target, [
      { type: 'text_delta', text: 'a' },
      { type: 'text_delta', text: 'b' },
      { type: 'text_delta', text: 'c' },
    ]);

    expect(applications.at(-1)?.terminal).toBe('limit-exceeded');
    expect(target.text).toBe('abc');
    expect(target.turnPart.status).toBe('terminal');
  });

  it('does not charge observational session state against the event budget', () => {
    const target = transcript({ maxEvents: 1 });
    const limits = {
      targetId: 'codex' as const,
      windows: [{ usedPercent: 10 }],
      observedAtMs: 2_000,
    };
    const applications = feed(target, [
      { type: 'text_delta', text: 'ok' },
      // Far more observational events than the budget — must not terminate.
      ...Array.from({ length: 20 }, () => ({
        type: 'thread_usage' as const,
        usage: { last: { inputTokens: 1 }, total: { inputTokens: 1 } },
      })),
      ...Array.from({ length: 20 }, () => ({
        type: 'account_limits' as const,
        limits,
      })),
      // The slash-command catalog is the same class of thing, and the widest of
      // the three: Cursor replays it into every turn and re-announces it live,
      // so a charged catalog would spend a turn's budget on a menu that is
      // never written down.
      ...Array.from({ length: 20 }, () => ({
        type: 'commands_available' as const,
        commands: [{ name: 'review', description: 'Read a diff' }],
      })),
      { type: 'completed' as const },
    ]);

    expect(applications.every((application) => application.terminal !== 'limit-exceeded')).toBe(
      true
    );
    expect(applications.at(-1)?.terminal).toBe('completed');
    expect(target.turnPart.status).toBe('terminal');
    expect(target.turnPart.eventCount).toBe(2);
    expect(target.terminated).toBe(true);
  });

  it('keeps a vendor notice as its own part and never as message text', () => {
    const target = transcript();
    feed(target, [
      { type: 'text_delta', text: 'answer' },
      { type: 'notice', severity: 'warning', title: 'Rate limit close', description: 'Soon.' },
    ]);

    expect(target.text).toBe('answer');
    expect(target.parts.filter((part) => part.type === 'external_notice')).toEqual([
      {
        type: 'external_notice',
        severity: 'warning',
        title: 'Rate limit close',
        description: 'Soon.',
      },
    ]);
  });

  it('keeps a reasoning phase one block when a notice arrives inside it', () => {
    const target = transcript();
    feed(target, [
      { type: 'reasoning_started' },
      { type: 'reasoning_delta', text: 'first ' },
      { type: 'notice', severity: 'info', title: 'Retrying' },
      { type: 'reasoning_delta', text: 'second' },
      { type: 'reasoning_ended' },
    ]);

    const received = target.parts.filter((part) => part.type !== 'external_turn');
    expect(
      received,
      `expected one thinking part "first second" then the notice | received ${JSON.stringify(received)}`
    ).toEqual([
      { type: 'thinking', text: 'first second' },
      { type: 'external_notice', severity: 'info', title: 'Retrying' },
    ]);
  });

  it('drops notices past the cap without spending the budget that could end the turn', () => {
    const target = transcript({ maxEvents: MAX_EXTERNAL_NOTICES_PER_TURN + 1 });
    const applications = feed(target, [
      ...Array.from({ length: MAX_EXTERNAL_NOTICES_PER_TURN + 30 }, () => ({
        type: 'notice' as const,
        severity: 'info' as const,
        title: 'Retrying',
      })),
      { type: 'completed' as const },
    ]);

    const kept = target.parts.filter((part) => part.type === 'external_notice').length;
    expect({
      kept,
      terminal: applications.at(-1)?.terminal,
      eventCount: target.turnPart.eventCount,
    }).toEqual({
      kept: MAX_EXTERNAL_NOTICES_PER_TURN,
      terminal: 'completed',
      eventCount: MAX_EXTERNAL_NOTICES_PER_TURN + 1,
    });
  });

  it('reports the reason it recorded when a terminal event also crosses the budget', () => {
    const target = transcript({ maxEvents: 1 });
    const applications = feed(target, [{ type: 'text_delta', text: 'a' }, { type: 'completed' }]);

    // The event was terminal in its own right; the budget does not get to
    // relabel a turn the transcript already recorded as completed.
    expect(applications.at(-1)?.terminal).toBe('completed');
    expect(target.turnPart.terminalReason).toBe('completed');
  });

  it('terminates on the byte budget', () => {
    const target = transcript({ maxBytes: 80 });
    const applications = feed(target, [
      { type: 'text_delta', text: 'x'.repeat(30) },
      { type: 'text_delta', text: 'y'.repeat(30) },
    ]);

    expect(applications.at(-1)?.terminal).toBe('limit-exceeded');
  });

  it('charges a steer against the byte budget and terminates once it crosses', () => {
    const target = transcript({ maxBytes: 40 });
    target.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'x'.repeat(30) }, 2_000);
    const second = target.recordSteerAttempt(
      { clientMessageId: 'steer-2', text: 'y'.repeat(30) },
      2_001
    );

    expect(second.terminal).toBe('limit-exceeded');
    expect(target.turnPart.status).toBe('terminal');
    expect(target.turnPart.persistedBytes).toBe(60);
    // Both attempts are already durable — kept, exactly like the vendor event
    // that crosses the same line in `apply`.
    expect(target.parts.filter((part) => part.type === 'external_steer')).toHaveLength(2);
  });

  it('does not charge or terminate for a steer within budget', () => {
    const target = transcript({ maxBytes: 1_000 });
    const result = target.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'hello' }, 2_000);

    expect(result.terminal).toBeUndefined();
    expect(target.turnPart.status).toBe('active');
    expect(target.turnPart.persistedBytes).toBe(5);
  });

  describe('resolveSteerDeliveryUnknown', () => {
    const steerStatus = (target: ReturnType<typeof transcript>, id: string) =>
      target.parts.find((part) => part.type === 'external_steer' && part.clientMessageId === id) as
        ExternalSteerPart | undefined;

    it('marks an accepted steer delivery-unknown and keeps its text and no reason', () => {
      const target = transcript();
      target.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'redirect' }, 2_000);

      target.resolveSteerDeliveryUnknown('steer-1');

      expect(steerStatus(target, 'steer-1')).toMatchObject({
        text: 'redirect',
        status: 'delivery-unknown',
      });
      expect(steerStatus(target, 'steer-1')?.reasonCode).toBeUndefined();
    });

    it('never overwrites a rejection, which is the stronger statement', () => {
      const target = transcript();
      target.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'redirect' }, 2_000);
      target.resolveSteerRejected('steer-1', 'turn-already-completed');

      target.resolveSteerDeliveryUnknown('steer-1');

      expect(steerStatus(target, 'steer-1')).toMatchObject({
        status: 'rejected',
        reasonCode: 'turn-already-completed',
      });
    });

    it('is not undone by a later rejection correction for the same id', () => {
      const target = transcript();
      target.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'redirect' }, 2_000);
      target.resolveSteerDeliveryUnknown('steer-1');

      // The pre-dispatch write-failure correction runs before the vendor call,
      // so it cannot legitimately follow; if one did, the record still must
      // not claim a refusal the hub never saw.
      target.resolveSteerRejected('steer-1', 'turn-not-steerable');

      expect(steerStatus(target, 'steer-1')?.status).toBe('delivery-unknown');
    });

    it('ignores an id that was never recorded', () => {
      const target = transcript();

      expect(() => target.resolveSteerDeliveryUnknown('never-recorded')).not.toThrow();
      expect(target.parts.filter((part) => part.type === 'external_steer')).toHaveLength(0);
    });
  });

  it('lets the first terminal writer win', () => {
    const target = transcript();
    target.finalize('cancelled-by-user', 3_000);
    target.finalize('completed', 4_000);

    expect(target.turnPart.terminalReason).toBe('cancelled-by-user');
    expect(target.turnPart.updatedAt).toBe(3_000);
  });

  /**
   * A user pressing Stop must never read "The agent stopped this turn."
   *
   * That is the mirror of the lie `interrupted` exists to prevent, and it is
   * reachable: the hub terminates on cancel, and the vendor's own
   * `cancelled` + `completed` pair arrives immediately afterwards as the
   * process winds down. First-terminal-writer-wins is what keeps the user's
   * own action as the recorded reason, so it is asserted rather than assumed.
   */
  it('keeps a hub cancel as the reason when the vendor then reports its own', () => {
    const target = transcript();
    target.finalize('cancelled-by-user', 3_000);
    feed(target, [{ type: 'cancelled' }, { type: 'completed' }]);

    expect(target.turnPart.terminalReason).toBe('cancelled-by-user');
  });

  it('records a vendor-initiated stop as interrupted, not as the user stopping', () => {
    const target = transcript();
    feed(target, [{ type: 'cancelled' }, { type: 'completed' }]);

    expect(target.turnPart.terminalReason).toBe('interrupted');
    expect(target.turnPart.status).toBe('terminal');
  });

  /**
   * A cancel is a controller-driven `finalize`, not a vendor `completed`
   * event through `apply` — the empty-block drop has to be inside `finalize`
   * itself, not something only the `completed`/`error` cases in `apply` do.
   */
  it('drops a trailing empty reasoning phase even when the controller finalizes directly', () => {
    const target = transcript();
    feed(target, [{ type: 'reasoning_started' }]);
    target.finalize('cancelled-by-user', 5_000);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn']);
  });

  /**
   * No vendor event describes a sentence stopping mid-thought, so the turn's
   * own terminal reason is the cheapest source that is still correct — and
   * the only one that covers all nine terminal reasons, not just the ones an
   * adapter happens to have a more specific signal for.
   */
  it('marks the trailing text as incomplete when the turn ends for any reason but completed', () => {
    const target = transcript();
    feed(target, [{ type: 'text_delta', text: 'partial' }]);
    target.finalize('runtime-disconnected', 5_000);

    expect(target.parts.at(-1)).toMatchObject({ type: 'text', text: 'partial', incomplete: true });
  });

  it('marks the trailing thinking part as incomplete the same way', () => {
    const target = transcript();
    feed(target, [{ type: 'reasoning_delta', text: 'weighing it' }]);
    target.finalize('sequence-gap', 5_000);

    expect(target.parts.at(-1)).toMatchObject({
      type: 'thinking',
      text: 'weighing it',
      incomplete: true,
    });
  });

  /**
   * The turn stopped inside the reasoning phase, not inside the paragraph
   * before it — the vendor finished that paragraph and moved on. Marking it
   * would tell the reader a completed sentence was cut off, and the phase
   * itself has no text to have been cut off, so nothing is marked at all.
   */
  it('marks nothing when the turn stopped inside a reasoning phase that produced no text', () => {
    const target = transcript();
    feed(target, [
      { type: 'text_delta', text: 'Here is the plan.' },
      { type: 'reasoning_started' },
    ]);
    target.finalize('cancelled-by-user', 5_000);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn', 'text']);
    expect(target.parts.at(-1)).not.toHaveProperty('incomplete');
  });

  /** The phase itself is what was cut short when it had already produced text. */
  it('marks the open reasoning phase when the turn stopped inside one that had text', () => {
    const target = transcript();
    feed(target, [
      { type: 'text_delta', text: 'Here is the plan.' },
      { type: 'reasoning_started' },
      { type: 'reasoning_delta', text: 'weighing' },
    ]);
    target.finalize('cancelled-by-user', 5_000);

    expect(target.parts.at(-1)).toMatchObject({ type: 'thinking', incomplete: true });
    expect(target.parts.at(-2)).not.toHaveProperty('incomplete');
  });

  /**
   * The phase the vendor closed is history: the turn was not inside it when it
   * stopped, so the trailing prose is what got cut short.
   */
  it('marks the trailing prose when the reasoning phase had already closed', () => {
    const target = transcript();
    feed(target, [
      { type: 'reasoning_started' },
      { type: 'reasoning_ended' },
      { type: 'text_delta', text: 'partial' },
    ]);
    target.finalize('cancelled-by-user', 5_000);

    expect(target.parts.at(-1)).toMatchObject({ type: 'text', text: 'partial', incomplete: true });
  });

  it('marks nothing when the turn completed normally', () => {
    const target = transcript();
    feed(target, [{ type: 'text_delta', text: 'done' }, { type: 'completed' }]);

    expect(target.parts.at(-1)).not.toHaveProperty('incomplete');
  });

  it('does not mark a part that is not trailing', () => {
    const target = transcript();
    feed(target, [
      { type: 'text_delta', text: 'before' },
      {
        type: 'activity_started',
        callId: 'call-1',
        activity: { name: 'shell', kind: 'command', title: 'ls' },
      },
    ]);
    target.finalize('cancelled-by-user', 5_000);

    const text = target.parts.find((part) => part.type === 'text');
    expect(text).not.toHaveProperty('incomplete');
  });

  /**
   * The ordering commit 4 and this one depend on: a cancelled turn can end
   * with an empty thinking part trailing. Dropping it has to run first, so
   * the mark lands on whatever is trailing *after* that — never on the empty
   * block this same call is about to delete.
   */
  it('drops an empty trailing reasoning phase before marking anything incomplete', () => {
    const target = transcript();
    feed(target, [{ type: 'reasoning_started' }]);
    target.finalize('cancelled-by-user', 5_000);

    expect(target.parts.map((part) => part.type)).toEqual(['external_turn']);
    expect(target.parts.some((part) => 'incomplete' in part)).toBe(false);
  });

  it("never persists the vendor's own session handle", () => {
    const target = transcript();
    feed(target, [{ type: 'session_started', sessionId: 'vendor-secret', resumed: true }]);

    expect(JSON.stringify(target.parts)).not.toContain('vendor-secret');
  });
});

describe('a turn waiting for the runtime to take it', () => {
  it('records the cause on the turn record, and drops it when the wait ends', () => {
    const target = transcript();

    target.markWaiting('runtime-unreachable');
    expect(target.turnPart.waiting).toBe('runtime-unreachable');

    target.markWaiting('runtime-busy');
    expect(target.turnPart.waiting).toBe('runtime-busy');

    target.markWaiting(undefined);
    expect(target.turnPart, 'expected no waiting field once the wait ended').not.toHaveProperty(
      'waiting'
    );
  });

  it('keeps nothing once the turn is settled, and ignores a late report', () => {
    const target = transcript();
    target.markWaiting('runtime-busy');

    target.finalize('cancelled-by-user', 3_000);
    expect(target.turnPart).not.toHaveProperty('waiting');

    target.markWaiting('runtime-unreachable');
    expect(
      target.turnPart,
      'expected a settled turn to stay free of a late waiting report'
    ).not.toHaveProperty('waiting');
  });
});
