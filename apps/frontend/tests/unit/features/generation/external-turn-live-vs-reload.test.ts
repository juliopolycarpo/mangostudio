/**
 * The live stream and the reloaded transcript must render the same turn.
 *
 * Two independent switch statements build message parts from one sequence of
 * neutral events: the hub's `ExternalTurnTranscript`, which produces what is
 * stored, and this app's reducer, which produces what is on screen while the
 * turn runs. A divergence between them is invisible until someone reloads the
 * page and the turn they just watched looks different.
 *
 * So both are driven here from a single event sequence and compared. The hub's
 * transcript is imported directly rather than re-implemented — a second copy of
 * the expected output would drift with neither side noticing.
 */

import { describe, expect, it } from 'bun:test';

import { openRefusalFor } from '@mangostudio/api/internal/modules/external-agents/domain/external-open-refusal';
import { turnErrorRemedyFor } from '@mangostudio/api/internal/modules/external-agents/domain/external-turn-error-remedy';
import { ExternalTurnTranscript } from '@mangostudio/api/internal/modules/external-agents/domain/external-turn-transcript';
import { RemoteError } from '@mangostudio/protocol';
import {
  type ExternalAgentEvent,
  type ExternalTurnTerminalReason,
  MAX_EXTERNAL_NOTICES_PER_TURN,
} from '@mangostudio/shared/external-agents';
import type { StreamChunk } from '@mangostudio/shared/streaming';
import {
  externalAgentEventToStreamChunk,
  externalSessionStartedChunk,
  externalSteerChunk,
  externalTurnCompletedChunk,
  externalTurnWaitingChunk,
} from '@mangostudio/shared/streaming';
import type { ExternalActivityPart, MessagePart } from '@mangostudio/shared/types';

import {
  createTextGenerationStreamState,
  reduceTextGenerationStreamChunk,
} from '../../../../src/features/generation/text-generation-stream-reducer';

const REDUCER_OPTIONS = { pendingSubagentName: 'Pending subagent' };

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

/**
 * A turn that exercises every branch, in an order a real vendor produces:
 * reasoning first, prose split by activity, an approval answered mid-flight,
 * sparse usage reported before completion.
 */
const TURN: readonly ExternalAgentEvent[] = [
  { type: 'reasoning_started' },
  { type: 'reasoning_delta', text: 'I should look at ' },
  { type: 'reasoning_delta', text: 'the build script.' },
  { type: 'text_delta', text: 'Checking the build' },
  {
    type: 'activity_started',
    callId: 'call-1',
    activity: { name: 'shell', kind: 'command', title: 'bun run build', detail: 'in /work/repo' },
  },
  { type: 'activity_updated', callId: 'call-1', update: { detail: 'compiling…' } },
  { type: 'activity_completed', callId: 'call-1', result: { status: 'completed', detail: 'ok' } },
  { type: 'text_delta', text: '. It builds.' },
  {
    type: 'approval_requested',
    request: {
      requestId: 'req-1',
      kind: 'file-change',
      title: 'Write dist/index.js',
      detail: '+120 −0',
      options: [
        { id: 'approve', rawLabel: 'Approve for this session', isDestructive: false },
        { id: 'deny', rawLabel: 'Deny', isDestructive: true },
      ],
      expiresAtMs: 1_800_000_000_000,
    },
  },
  {
    type: 'approval_resolved',
    requestId: 'req-1',
    decision: { optionId: 'approve', source: 'user' },
  },
  {
    type: 'activity_started',
    callId: 'call-2',
    activity: { name: 'apply_patch', kind: 'file-change', title: 'dist/index.js' },
  },
  { type: 'activity_completed', callId: 'call-2', result: { status: 'failed', detail: 'EACCES' } },
  { type: 'usage', usage: { inputTokens: 900 } },
  { type: 'usage', usage: { outputTokens: 120 } },
  { type: 'completed' },
];

/** What the hub stores, built from the neutral events themselves. */
function storedParts(
  events: readonly ExternalAgentEvent[],
  terminalReason?: ExternalTurnTerminalReason
): MessagePart[] {
  const transcript = new ExternalTurnTranscript({
    targetId: 'codex',
    sessionId: 'hub-session-1',
    startedAt: 0,
  });
  events.forEach((event, index) => {
    transcript.apply(event, { sequence: index + 1, at: 0 });
  });
  if (terminalReason) transcript.finalize(terminalReason, 0);
  return transcript.parts;
}

/** What the client renders, built from the chunks those events project onto. */
function streamedParts(
  events: readonly ExternalAgentEvent[],
  terminalReason?: ExternalTurnTerminalReason
): MessagePart[] {
  const chunks: StreamChunk[] = [
    externalSessionStartedChunk({ sessionId: 'hub-session-1', targetId: 'codex', resumed: false }),
  ];
  // The hub decides the terminal reason from the whole event stream, so the
  // live path has to make the same decision the transcript does: a `cancelled`
  // marker before the `completed` means the vendor stopped early.
  let vendorInterrupted = false;
  for (const event of events) {
    // The hub offers the same remedy to the stream and to the transcript; this mirrors the stream's call.
    const chunk = externalAgentEventToStreamChunk(
      event,
      undefined,
      event.type === 'error' ? turnErrorRemedyFor('codex', event.error) : undefined
    );
    if (chunk) chunks.push(chunk);
    if (event.type === 'cancelled') vendorInterrupted = true;
    if (event.type === 'completed') {
      chunks.push(externalTurnCompletedChunk(vendorInterrupted ? 'interrupted' : 'completed'));
    }
    if (event.type === 'error') chunks.push(externalTurnCompletedChunk('vendor-error'));
  }
  if (terminalReason) chunks.push(externalTurnCompletedChunk(terminalReason));
  if (
    terminalReason ||
    events.some((event) => event.type === 'completed' || event.type === 'error')
  ) {
    chunks.push({ type: 'done', done: true, messageId: 'ai-1' });
  }
  const state = chunks.reduce(
    (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
    createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
  );
  return state.parts;
}

/**
 * Drops the few fields only the hub can know.
 *
 * `lastSequence`, `eventCount` and `persistedBytes` describe what was written to
 * disk. The timestamps — including an approval's `resolvedAt` — come from the
 * server's clock, and a client stamping its own would put a time in the
 * transcript that disagrees with the record by however far the two clocks are
 * apart. The live view has no honest value for any of them and does not invent
 * one; everything a user actually reads is compared exactly.
 */
function comparable(parts: readonly MessagePart[]): unknown[] {
  return parts.map((part) => {
    if (part.type === 'external_turn') {
      const { lastSequence, eventCount, persistedBytes, startedAt, updatedAt, ...rest } = part;
      return rest;
    }
    if (part.type === 'external_approval') {
      const { resolvedAt, ...rest } = part;
      return rest;
    }
    if (part.type === 'external_steer') {
      const { createdAt, ...rest } = part;
      return rest;
    }
    return part;
  });
}

describe('external turn: live stream vs reloaded transcript', () => {
  it('produces the same parts from the same events', () => {
    expect(comparable(streamedParts(TURN))).toEqual(comparable(storedParts(TURN)));
  });

  it.each(Object.entries(TERMINAL_ACTIVITY_STATUSES))(
    'settles omitted activity closes identically on %s before done',
    (reason, status) => {
      const events: ExternalAgentEvent[] = [
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'before the work' },
        {
          type: 'activity_started',
          callId: 'running-1',
          activity: { name: 'shell', kind: 'command', title: 'ls', detail: 'listing' },
        },
        {
          type: 'activity_started',
          callId: 'running-2',
          activity: { name: 'read', kind: 'other', title: 'README.md', truncated: true },
        },
        ...(['completed', 'failed', 'cancelled'] as const).flatMap(
          (explicitStatus): ExternalAgentEvent[] => [
            {
              type: 'activity_started',
              callId: explicitStatus,
              activity: { name: 'shell', kind: 'command', title: 'explicit work' },
            },
            {
              type: 'activity_completed',
              callId: explicitStatus,
              result: { status: explicitStatus, detail: 'explicit result', truncated: true },
            },
          ]
        ),
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'after the work' },
      ];
      const terminalReason = reason as ExternalTurnTerminalReason;
      const live = streamedParts(events, terminalReason);
      const persisted = JSON.parse(JSON.stringify(storedParts(events, terminalReason)));

      expect(live.find((part) => part.type === 'external_activity')).toMatchObject({
        callId: 'running-1',
        status,
        detail: 'listing',
      });
      expect(comparable(live)).toEqual(comparable(persisted));
      expect(live.map((part) => part.type)).toEqual([
        'external_turn',
        'thinking',
        'external_activity',
        'external_activity',
        'external_activity',
        'external_activity',
        'external_activity',
        'thinking',
      ]);
      expect(
        live.some((part) => part.type === 'external_activity' && part.status === 'running')
      ).toBe(false);
      expect(live.at(-1)).toEqual({
        type: 'thinking',
        text: 'after the work',
        ...(reason === 'completed' ? {} : { incomplete: true }),
      });
    }
  );

  it.each(['completed', 'cancelled', 'error'] as const)(
    'keeps terminal results and reasoning identical after %s and late vendor events',
    (terminalType) => {
      const terminalEvents: ExternalAgentEvent[] =
        terminalType === 'error'
          ? [{ type: 'error', error: { code: 'adapter-stream', message: 'vendor failed' } }]
          : terminalType === 'cancelled'
            ? [{ type: 'cancelled' }, { type: 'completed' }]
            : [{ type: 'completed' }];
      const events: ExternalAgentEvent[] = [
        {
          type: 'activity_started',
          callId: 'call-1',
          activity: { name: 'shell', kind: 'command', title: 'ls' },
        },
        { type: 'reasoning_started' },
        ...terminalEvents,
      ];
      const expected = comparable(storedParts(events));
      const lateEvents: ExternalAgentEvent[] = [
        {
          type: 'activity_completed',
          callId: 'call-1',
          result: { status: 'completed', detail: 'late success' },
        },
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'late reasoning' },
        { type: 'text_delta', text: 'late text' },
        { type: 'error', error: { code: 'adapter-stream', message: 'late failure' } },
        { type: 'completed' },
      ];

      expect(comparable(streamedParts(events))).toEqual(expected);
      expect(comparable(streamedParts([...events, ...lateEvents]))).toEqual(expected);
      expect(comparable(storedParts([...events, ...lateEvents]))).toEqual(expected);
    }
  );

  it.each([
    ['cancelled-by-user', 'cancelled'],
    ['runtime-disconnected', 'expired'],
    ['completed', 'expired'],
  ] as const)('settles an unanswered approval identically on %s', (reason, decisionSource) => {
    const request = TURN.filter((event) => event.type === 'approval_requested');
    const live = streamedParts(request, reason);

    expect(live.find((part) => part.type === 'external_approval')).toMatchObject({
      decisionSource,
    });
    expect(comparable(live)).toEqual(comparable(storedParts(request, reason)));
  });

  it('splits prose where the vendor split it, rather than collapsing it', () => {
    const texts = streamedParts(TURN).filter((part) => part.type === 'text');
    expect(texts).toEqual([
      { type: 'text', text: 'Checking the build' },
      { type: 'text', text: '. It builds.' },
    ]);
    expect(comparable(streamedParts(TURN))).toEqual(comparable(storedParts(TURN)));
  });

  it('keeps the vendor option set in the vendor order on both paths', () => {
    for (const parts of [streamedParts(TURN), storedParts(TURN)]) {
      const approval = parts.find((part) => part.type === 'external_approval');
      expect(approval).toMatchObject({
        options: [
          { id: 'approve', rawLabel: 'Approve for this session', isDestructive: false },
          { id: 'deny', rawLabel: 'Deny', isDestructive: true },
        ],
        decision: 'approve',
        decisionSource: 'user',
      });
    }
  });

  it('merges sparse usage rather than letting a later report erase an earlier field', () => {
    const turn = streamedParts(TURN).find((part) => part.type === 'external_turn');
    expect(turn).toMatchObject({ usage: { inputTokens: 900, outputTokens: 120 } });
  });

  it('agrees on a turn that ends the way only the hub can decide', () => {
    const interrupted = TURN.slice(0, 7);
    const stored = new ExternalTurnTranscript({
      targetId: 'codex',
      sessionId: 'hub-session-1',
      startedAt: 0,
    });
    interrupted.forEach((event, index) => {
      stored.apply(event, { sequence: index + 1, at: 0 });
    });
    stored.finalize('runtime-disconnected', 0);

    const chunks: StreamChunk[] = [
      externalSessionStartedChunk({
        sessionId: 'hub-session-1',
        targetId: 'codex',
        resumed: false,
      }),
      ...interrupted
        .map((event) => externalAgentEventToStreamChunk(event))
        .filter((chunk): chunk is StreamChunk => chunk !== null),
      externalTurnCompletedChunk('runtime-disconnected'),
    ];
    const live = chunks.reduce(
      (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
      createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
    );

    expect(comparable(live.parts)).toEqual(comparable(stored.parts));
  });

  /**
   * `display: "omitted"` is the API default on current models, so a reasoning
   * phase that opens and receives no `reasoning_delta` at all is the common
   * case, not an edge case. Both `ExternalTurnTranscript#finalize` and the
   * reducer's `external_turn_completed` case drop the same trailing empty
   * `thinking` part, so a live render that pulsed briefly and a reload must
   * agree there is nothing left to show for that phase.
   */
  it('agrees that an empty trailing reasoning phase does not survive the turn', () => {
    const EMPTY_REASONING_TURN: readonly ExternalAgentEvent[] = [
      { type: 'reasoning_started' },
      { type: 'completed' },
    ];
    expect(comparable(streamedParts(EMPTY_REASONING_TURN))).toEqual(
      comparable(storedParts(EMPTY_REASONING_TURN))
    );
    expect(streamedParts(EMPTY_REASONING_TURN).some((part) => part.type === 'thinking')).toBe(
      false
    );
  });

  /**
   * No vendor event describes a sentence stopping mid-thought, so the marker
   * is derived once, at the turn's own terminal reason, in both projections —
   * `ExternalTurnTranscript.finalize` and the reducer's
   * `external_turn_completed` case. A test that only drove one of them could
   * not tell a persisted marker from one that only ever existed live.
   */
  it('agrees that a turn cut short marks its trailing prose as incomplete', () => {
    const cutShort = TURN.slice(0, 4);
    const stored = new ExternalTurnTranscript({
      targetId: 'codex',
      sessionId: 'hub-session-1',
      startedAt: 0,
    });
    cutShort.forEach((event, index) => {
      stored.apply(event, { sequence: index + 1, at: 0 });
    });
    stored.finalize('runtime-disconnected', 0);

    const chunks: StreamChunk[] = [
      externalSessionStartedChunk({
        sessionId: 'hub-session-1',
        targetId: 'codex',
        resumed: false,
      }),
      ...cutShort
        .map((event) => externalAgentEventToStreamChunk(event))
        .filter((chunk): chunk is StreamChunk => chunk !== null),
      externalTurnCompletedChunk('runtime-disconnected'),
    ];
    const live = chunks.reduce(
      (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
      createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
    );

    expect(comparable(live.parts)).toEqual(comparable(stored.parts));
    const text = live.parts.find((part) => part.type === 'text');
    expect(text).toMatchObject({ incomplete: true });
  });

  /**
   * A wait is announced and cleared on both projections: the transcript's `markWaiting` and the
   * reducer's `external_turn_waiting` case. Mid-wait they carry the cause; once the turn settles
   * neither keeps it.
   */
  it.each([
    ['while the wait lasts', false],
    ['after the turn settles', true],
  ] as const)('agrees on a wait %s', (_label, settles) => {
    const stored = new ExternalTurnTranscript({
      targetId: 'codex',
      sessionId: 'hub-session-1',
      startedAt: 0,
    });
    stored.markWaiting('runtime-busy');
    const chunks: StreamChunk[] = [
      externalSessionStartedChunk({
        sessionId: 'hub-session-1',
        targetId: 'codex',
        resumed: false,
      }),
      externalTurnWaitingChunk('runtime-busy'),
    ];
    if (settles) {
      stored.finalize('cancelled-by-user', 0);
      chunks.push(externalTurnCompletedChunk('cancelled-by-user'));
    }
    const live = chunks.reduce(
      (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
      createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
    );

    expect(comparable(live.parts)).toEqual(comparable(stored.parts));
    const turn = live.parts.find((part) => part.type === 'external_turn');
    expect(
      turn?.type === 'external_turn' ? turn.waiting : 'no external_turn part',
      'expected the wait to survive only while the turn is unsettled'
    ).toBe(settles ? undefined : 'runtime-busy');
  });

  /**
   * The vendor closing an empty reasoning phase says it was withheld, not that
   * it is still running — so both projections drop it right there, wherever it
   * sits, rather than waiting to see whether it ends up trailing.
   */
  it('agrees that a closed empty reasoning phase leaves nothing behind', () => {
    const CLOSED_EMPTY_PHASE: readonly ExternalAgentEvent[] = [
      { type: 'reasoning_started' },
      { type: 'reasoning_ended' },
      { type: 'text_delta', text: 'here it is' },
      { type: 'completed' },
    ];
    expect(comparable(streamedParts(CLOSED_EMPTY_PHASE))).toEqual(
      comparable(storedParts(CLOSED_EMPTY_PHASE))
    );
    expect(streamedParts(CLOSED_EMPTY_PHASE).some((part) => part.type === 'thinking')).toBe(false);
  });

  /**
   * The reported defect, in both projections at once: the turn stopped inside
   * the reasoning phase, so the paragraph before it — which the vendor
   * finished and moved on from — must not be labelled cut off, and the empty
   * phase itself has no text to have been cut off either.
   */
  it('agrees that stopping inside an empty reasoning phase marks nothing', () => {
    const stoppedInReasoning: readonly ExternalAgentEvent[] = [
      { type: 'text_delta', text: 'Here is the plan.' },
      { type: 'reasoning_started' },
    ];
    const stored = new ExternalTurnTranscript({
      targetId: 'codex',
      sessionId: 'hub-session-1',
      startedAt: 0,
    });
    stoppedInReasoning.forEach((event, index) => {
      stored.apply(event, { sequence: index + 1, at: 0 });
    });
    stored.finalize('cancelled-by-user', 0);

    const chunks: StreamChunk[] = [
      externalSessionStartedChunk({
        sessionId: 'hub-session-1',
        targetId: 'codex',
        resumed: false,
      }),
      ...stoppedInReasoning
        .map((event) => externalAgentEventToStreamChunk(event))
        .filter((chunk): chunk is StreamChunk => chunk !== null),
      externalTurnCompletedChunk('cancelled-by-user'),
    ];
    const live = chunks.reduce(
      (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
      createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
    );

    expect(comparable(live.parts)).toEqual(comparable(stored.parts));
    expect(live.parts.some((part) => part.type === 'thinking')).toBe(false);
    expect(live.parts.find((part) => part.type === 'text')).not.toHaveProperty('incomplete');
  });

  /**
   * A runtime older than this hub emits `reasoning_started` and never the
   * matching end, so the first phase is still open when output displaces it and
   * a second one begins. Neither projection may leave the first behind as a
   * permanently blank block.
   */
  it('agrees that an unclosed empty phase does not survive the next one', () => {
    const UNCLOSED_PHASES: readonly ExternalAgentEvent[] = [
      { type: 'reasoning_started' },
      { type: 'text_delta', text: 'first' },
      { type: 'reasoning_started' },
      { type: 'reasoning_delta', text: 'weighing' },
      { type: 'completed' },
    ];
    expect(comparable(streamedParts(UNCLOSED_PHASES))).toEqual(
      comparable(storedParts(UNCLOSED_PHASES))
    );
    expect(streamedParts(UNCLOSED_PHASES).filter((part) => part.type === 'thinking')).toHaveLength(
      1
    );
  });

  it('agrees that a turn which finished normally marks nothing incomplete', () => {
    expect(comparable(streamedParts(TURN))).toEqual(comparable(storedParts(TURN)));
    const text = streamedParts(TURN)
      .filter((part) => part.type === 'text')
      .at(-1);
    expect(text).not.toHaveProperty('incomplete');
  });

  /**
   * A vendor-interrupted turn, which used to be reported as an error (#812).
   *
   * The sequence is what a real Codex interrupt now produces: a `cancelled`
   * marker followed by the `completed` that ends the turn. Both paths have to
   * reach `interrupted` — "You stopped this turn" would be a lie and
   * "Finished." would be a different one.
   */
  it('agrees that a vendor-interrupted turn ended, and not in failure', () => {
    const interrupted: ExternalAgentEvent[] = [
      { type: 'text_delta', text: 'partial answer' },
      { type: 'cancelled' },
      { type: 'completed' },
    ];

    expect(comparable(streamedParts(interrupted))).toEqual(comparable(storedParts(interrupted)));
    // No error part on either path: stopping early is not failing.
    expect(streamedParts(interrupted).some((part) => part.type === 'error')).toBe(false);
    expect(storedParts(interrupted).find((part) => part.type === 'external_turn')).toMatchObject({
      status: 'terminal',
      terminalReason: 'interrupted',
    });
  });

  /**
   * A turn the agent refused because its account is signed out keeps the hub's sign-in remedy
   * beside the vendor's error, on both paths.
   */
  describe('a turn refused because the account is signed out', () => {
    const SIGNED_OUT: readonly ExternalAgentEvent[] = [
      { type: 'text_delta', text: 'working on it' },
      {
        type: 'error',
        error: {
          code: 'acp-auth-required',
          message: 'authentication required; to sign in: codex login',
          vendorCode: '-32000',
          retryable: false,
        },
      },
    ];

    it('shows the same error and remedy live and after a reload', () => {
      const expected = {
        error: {
          code: 'acp-auth-required',
          message: 'authentication required; to sign in: codex login',
          vendorCode: '-32000',
          retryable: false,
        },
        remedy: { kind: 'sign-in' as const, command: 'codex login' },
      };
      for (const parts of [streamedParts(SIGNED_OUT), storedParts(SIGNED_OUT)]) {
        const turn = parts.find((part) => part.type === 'external_turn');
        expect({ error: turn?.error, remedy: turn?.remedy }).toEqual(expected);
      }
      expect(comparable(streamedParts(SIGNED_OUT))).toEqual(comparable(storedParts(SIGNED_OUT)));
    });
  });

  /**
   * A resubmission whose session reopen the runtime refused for a state of the agent: the hub
   * stores the selector's reason, remedy and build beside its error and tells the live stream the
   * same, so the footer reads alike before and after a reload.
   */
  describe('a reopen the runtime refused for a state of the agent', () => {
    const REFUSALS = {
      'signed out': new RemoteError('UNAVAILABLE', 'signed out', {
        kind: 'external_agent_signed_out',
      }),
      'not installed': new RemoteError('INTERNAL', 'gone', {
        kind: 'external_agent_not_installed',
      }),
      outdated: new RemoteError('UNAVAILABLE', 'too old', {
        kind: 'external_agent_version_unsupported',
        requiredVersion: '0.153.4',
      }),
    } as const;
    const START_ERROR = { code: 'turn-start', message: 'raw text' };

    function stored(refusal: ReturnType<typeof openRefusalFor>): MessagePart[] {
      const transcript = new ExternalTurnTranscript({
        targetId: 'codex',
        sessionId: 'hub-session-1',
        startedAt: 0,
      });
      transcript.recordError(START_ERROR, refusal);
      transcript.finalize('vendor-error', 0);
      return transcript.parts;
    }

    function streamed(refusal: ReturnType<typeof openRefusalFor>): MessagePart[] {
      const chunks: StreamChunk[] = [
        externalSessionStartedChunk({
          sessionId: 'hub-session-1',
          targetId: 'codex',
          resumed: false,
        }),
      ];
      const chunk = externalAgentEventToStreamChunk(
        { type: 'error', error: START_ERROR },
        undefined,
        refusal?.remedy,
        refusal
      );
      if (chunk) chunks.push(chunk);
      chunks.push(externalTurnCompletedChunk('vendor-error'), {
        type: 'done',
        done: true,
        messageId: 'ai-1',
      });
      return chunks.reduce(
        (current, next) => reduceTextGenerationStreamChunk(current, next, REDUCER_OPTIONS),
        createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
      ).parts;
    }

    for (const [label, error] of Object.entries(REFUSALS)) {
      it(`shows the same reason, remedy and build live and after a reload when ${label}`, () => {
        const refusal = openRefusalFor('codex', error);
        const pick = (parts: MessagePart[]) => {
          const turn = parts.find((part) => part.type === 'external_turn');
          return {
            error: turn?.error,
            reason: turn?.unavailableReason,
            remedy: turn?.remedy,
            version: turn?.requiredVersion,
          };
        };

        expect(pick(streamed(refusal))).toEqual(pick(stored(refusal)));
        expect(pick(stored(refusal)).reason, 'the stored turn names the reason').toBeDefined();
        expect(comparable(streamed(refusal))).toEqual(comparable(stored(refusal)));
      });
    }
  });

  /**
   * A send whose first session was replaced before the vendor took the turn: the hub rebinds the
   * stored turn to the session that ran it and marks the conversation reset, and announces that
   * session to the live stream again.
   */
  describe('a send that reopened its session', () => {
    function stored(reset?: 'nonresumable' | 'unavailable'): MessagePart[] {
      const transcript = new ExternalTurnTranscript({
        targetId: 'claude',
        sessionId: 'hub-session-1',
        startedAt: 0,
      });
      transcript.rebindSession('hub-session-2');
      if (reset) transcript.markConversationReset(reset);
      transcript.apply({ type: 'text_delta', text: 'fresh' }, { sequence: 1, at: 0 });
      transcript.apply({ type: 'completed' }, { sequence: 2, at: 0 });
      transcript.finalize('completed', 0);
      return transcript.parts;
    }

    function streamed(reset?: 'nonresumable' | 'unavailable'): MessagePart[] {
      const chunks: StreamChunk[] = [
        externalSessionStartedChunk({
          sessionId: 'hub-session-1',
          targetId: 'claude',
          resumed: false,
        }),
        externalSessionStartedChunk({
          sessionId: 'hub-session-2',
          targetId: 'claude',
          resumed: false,
          ...(reset ? { conversationReset: reset } : {}),
        }),
        { type: 'external_text', text: 'fresh', done: false },
        externalTurnCompletedChunk('completed'),
        { type: 'done', done: true, messageId: 'ai-1' },
      ];
      return chunks.reduce(
        (current, next) => reduceTextGenerationStreamChunk(current, next, REDUCER_OPTIONS),
        createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
      ).parts;
    }

    it.each([[undefined], ['nonresumable' as const], ['unavailable' as const]])(
      'names the same session and reset live and after a reload (reset: %p)',
      (reset) => {
        const live = streamed(reset).find((part) => part.type === 'external_turn');
        const reloaded = stored(reset).find((part) => part.type === 'external_turn');
        expect(
          { sessionId: live?.sessionId, reset: live?.conversationReset },
          'expected the live turn to name hub-session-2 as the reloaded one does'
        ).toEqual({ sessionId: reloaded?.sessionId, reset: reloaded?.conversationReset });
        expect(comparable(streamed(reset))).toEqual(comparable(stored(reset)));
      }
    );
  });

  /**
   * The endings where the hub records an error of its own (a receipt it could not write, a review
   * whose acceptance it could not confirm) send it to the live stream as well as storing it.
   */
  describe('an error the hub recorded for a start that did not complete', () => {
    const CASES: ReadonlyArray<readonly [string, ExternalTurnTerminalReason, string]> = [
      ['a turn receipt that could not be written', 'vendor-error', 'turn-receipt'],
      ['a review receipt that could not be written', 'vendor-error', 'review-receipt'],
      ['a review whose acceptance is unknown', 'acceptance-unknown', 'review-start'],
    ];

    for (const [label, terminal, code] of CASES) {
      it(`shows the same error live and after a reload for ${label}`, () => {
        const error = { code, message: 'raw runtime text' };
        const transcript = new ExternalTurnTranscript({
          targetId: 'codex',
          sessionId: 'hub-session-1',
          startedAt: 0,
        });
        transcript.recordError(error);
        transcript.finalize(terminal, 0);
        const chunks: StreamChunk[] = [
          externalSessionStartedChunk({
            sessionId: 'hub-session-1',
            targetId: 'codex',
            resumed: false,
          }),
          externalAgentEventToStreamChunk({ type: 'error', error }) as StreamChunk,
          externalTurnCompletedChunk(terminal),
          { type: 'done', done: true, messageId: 'ai-1' },
        ];
        const live = chunks.reduce(
          (current, next) => reduceTextGenerationStreamChunk(current, next, REDUCER_OPTIONS),
          createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
        ).parts;

        expect(comparable(live)).toEqual(comparable(transcript.parts));
        const turn = live.find((part) => part.type === 'external_turn');
        expect(turn?.error, 'the live turn carries the error').toEqual(error);
      });
    }
  });

  /**
   * A vendor notice is display only. It lands as its own part where it happened, on both paths,
   * and never as message text, so nothing that replays the text can hand it to a model.
   */
  describe('a vendor notice', () => {
    const NOTICE: ExternalAgentEvent = {
      type: 'notice',
      severity: 'warning',
      title: 'Rate limit close',
      description: 'Resets in four minutes.',
    };
    const WITH_NOTICE: readonly ExternalAgentEvent[] = [
      { type: 'text_delta', text: 'before ' },
      NOTICE,
      { type: 'text_delta', text: 'after' },
      { type: 'completed' },
    ];

    it('keeps it as a part between the prose on both paths', () => {
      const expected: unknown[] = [
        { type: 'text', text: 'before ' },
        {
          type: 'external_notice',
          severity: 'warning',
          title: 'Rate limit close',
          description: 'Resets in four minutes.',
        },
        { type: 'text', text: 'after' },
      ];
      for (const parts of [streamedParts(WITH_NOTICE), storedParts(WITH_NOTICE)]) {
        const received: unknown[] = parts.filter((part) => part.type !== 'external_turn');
        expect(received).toEqual(expected);
      }
      expect(comparable(streamedParts(WITH_NOTICE))).toEqual(comparable(storedParts(WITH_NOTICE)));
    });

    it('never puts its words in the message text', () => {
      const transcript = new ExternalTurnTranscript({
        targetId: 'codex',
        sessionId: 'hub-session-1',
        startedAt: 0,
      });
      WITH_NOTICE.forEach((event, index) => {
        transcript.apply(event, { sequence: index + 1, at: 0 });
      });
      expect(transcript.text).toBe('before after');
    });

    it('marks the prose a cut-off turn stopped inside even when a notice came last', () => {
      const cutOff: readonly ExternalAgentEvent[] = [
        { type: 'text_delta', text: 'half a sentence' },
        { type: 'notice', severity: 'info', title: 'Retrying' },
      ];
      for (const parts of [
        streamedParts(cutOff, 'cancelled-by-user'),
        storedParts(cutOff, 'cancelled-by-user'),
      ]) {
        const marked = parts.find((part) => part.type === 'text');
        expect(marked).toEqual({ type: 'text', text: 'half a sentence', incomplete: true });
      }
      expect(comparable(streamedParts(cutOff, 'cancelled-by-user'))).toEqual(
        comparable(storedParts(cutOff, 'cancelled-by-user'))
      );
    });

    it('keeps the reasoning phase one block when a notice arrives inside it', () => {
      const duringReasoning: readonly ExternalAgentEvent[] = [
        { type: 'reasoning_started' },
        { type: 'reasoning_delta', text: 'first ' },
        { type: 'notice', severity: 'info', title: 'Retrying' },
        { type: 'reasoning_delta', text: 'second' },
        { type: 'reasoning_ended' },
        { type: 'completed' },
      ];
      for (const [path, parts] of [
        ['live', streamedParts(duringReasoning)],
        ['reload', storedParts(duringReasoning)],
      ] as const) {
        const thinking = parts.filter((part) => part.type === 'thinking');
        expect(
          thinking,
          `${path}: expected one thinking part holding "first second" | received ${JSON.stringify(thinking)}`
        ).toEqual([{ type: 'thinking', text: 'first second' }]);
      }
      expect(comparable(streamedParts(duringReasoning))).toEqual(
        comparable(storedParts(duringReasoning))
      );
    });

    it('does not strand a second thinking block when a notice opens the phase', () => {
      const noticeFirst: readonly ExternalAgentEvent[] = [
        { type: 'reasoning_started' },
        { type: 'notice', severity: 'info', title: 'Retrying' },
        { type: 'reasoning_delta', text: 'thought' },
        { type: 'reasoning_ended' },
        { type: 'completed' },
      ];
      for (const [path, parts] of [
        ['live', streamedParts(noticeFirst)],
        ['reload', storedParts(noticeFirst)],
      ] as const) {
        const received = parts.filter((part) => part.type !== 'external_turn').map((p) => p.type);
        expect(
          received,
          `${path}: expected one thinking part then the notice | received ${received.join(', ')}`
        ).toEqual(['thinking', 'external_notice']);
      }
      expect(comparable(streamedParts(noticeFirst))).toEqual(comparable(storedParts(noticeFirst)));
    });

    it('keeps the same first notices on both paths when a vendor repeats itself', () => {
      const flood = Array.from({ length: MAX_EXTERNAL_NOTICES_PER_TURN + 5 }, (_, index) => ({
        type: 'notice' as const,
        severity: 'info' as const,
        title: `Retrying (${index + 1})`,
      }));
      const events: readonly ExternalAgentEvent[] = [...flood, { type: 'completed' }];
      for (const parts of [streamedParts(events), storedParts(events)]) {
        const titles = parts.flatMap((part) =>
          part.type === 'external_notice' ? [part.title] : []
        );
        expect(titles).toEqual(flood.slice(0, MAX_EXTERNAL_NOTICES_PER_TURN).map((n) => n.title));
      }
      expect(comparable(streamedParts(events))).toEqual(comparable(storedParts(events)));
    });
  });

  /**
   * Steering is hub-originated rather than projected from a neutral event —
   * see `ExternalTurnTranscript.recordSteerAttempt` and `externalSteerChunk`
   * — so it needs its own parity check rather than a place in `TURN`.
   */
  describe('a mid-turn steer', () => {
    type SteerOutcome = 'accepted' | 'rejected' | 'delivery-unknown';

    function storedWithSteer(outcome: SteerOutcome): MessagePart[] {
      const transcript = new ExternalTurnTranscript({
        targetId: 'codex',
        sessionId: 'hub-session-1',
        startedAt: 0,
      });
      const prefix = TURN.slice(0, 4);
      prefix.forEach((event, index) => {
        transcript.apply(event, { sequence: index + 1, at: 0 });
      });
      transcript.recordSteerAttempt({ clientMessageId: 'steer-1', text: 'use the helper' }, 0);
      if (outcome === 'rejected') transcript.resolveSteerRejected('steer-1', 'turn-not-steerable');
      if (outcome === 'delivery-unknown') transcript.resolveSteerDeliveryUnknown('steer-1');
      return transcript.parts;
    }

    function streamedWithSteer(outcome: SteerOutcome): MessagePart[] {
      const prefix = TURN.slice(0, 4);
      const chunks: StreamChunk[] = [
        externalSessionStartedChunk({
          sessionId: 'hub-session-1',
          targetId: 'codex',
          resumed: false,
        }),
        ...prefix
          .map((event) => externalAgentEventToStreamChunk(event))
          .filter((chunk): chunk is StreamChunk => chunk !== null),
        ...(outcome === 'rejected'
          ? [
              externalSteerChunk({
                clientMessageId: 'steer-1',
                text: 'use the helper',
                status: 'rejected',
                reasonCode: 'turn-not-steerable',
              }),
            ]
          : [
              externalSteerChunk({
                clientMessageId: 'steer-1',
                text: 'use the helper',
                status: outcome,
              }),
            ]),
      ];
      const state = chunks.reduce(
        (current, chunk) => reduceTextGenerationStreamChunk(current, chunk, REDUCER_OPTIONS),
        createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
      );
      return state.parts;
    }

    it('renders an accepted steer the same on both paths', () => {
      expect(comparable(streamedWithSteer('accepted'))).toEqual(
        comparable(storedWithSteer('accepted'))
      );
      const part = streamedWithSteer('accepted').find((entry) => entry.type === 'external_steer');
      expect(part).toMatchObject({ text: 'use the helper', status: 'accepted' });
    });

    it('renders a rejected steer the same on both paths, reason included', () => {
      expect(comparable(streamedWithSteer('rejected'))).toEqual(
        comparable(storedWithSteer('rejected'))
      );
      const part = streamedWithSteer('rejected').find((entry) => entry.type === 'external_steer');
      expect(part).toMatchObject({
        text: 'use the helper',
        status: 'rejected',
        reasonCode: 'turn-not-steerable',
      });
    });

    it('renders a delivery-unknown steer the same on both paths, with no reason', () => {
      expect(comparable(streamedWithSteer('delivery-unknown'))).toEqual(
        comparable(storedWithSteer('delivery-unknown'))
      );
      const part = streamedWithSteer('delivery-unknown').find(
        (entry) => entry.type === 'external_steer'
      );
      expect(part).toMatchObject({ text: 'use the helper', status: 'delivery-unknown' });
      expect(part).not.toHaveProperty('reasonCode');
    });

    it('does not duplicate a redelivered steer chunk', () => {
      const chunk = externalSteerChunk({
        clientMessageId: 'steer-1',
        text: 'use the helper',
        status: 'accepted',
      });
      const state = [chunk, chunk].reduce(
        (current, next) => reduceTextGenerationStreamChunk(current, next, REDUCER_OPTIONS),
        createTextGenerationStreamState({ userMessageId: 'user-1', aiMessageId: 'ai-1' })
      );
      expect(state.parts.filter((part) => part.type === 'external_steer')).toHaveLength(1);
    });
  });
});
