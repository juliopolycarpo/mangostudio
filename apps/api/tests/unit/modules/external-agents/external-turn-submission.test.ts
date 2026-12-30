import { beforeEach, describe, expect, it } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';
import { sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import {
  fingerprintTurnParams,
  submitExternalTurn,
} from '../../../../src/modules/external-agents/application/external-turn-submission';
import { DEFAULT_RETRY_POLICY } from '../../../../src/modules/external-agents/domain/external-turn-retry-policy';
import { listAttemptsForMessage } from '../../../../src/modules/external-agents/infrastructure/external-turn-attempt-repository';
import {
  RuntimeRequestNoReplyError,
  RuntimeRequestNotSentError,
} from '../../../../src/services/runtime-client/request-not-sent';
import { createFakeBackoffClock } from '../../../support/external-agents/fake-backoff-clock';
import { closedSessionRefusal } from '../../../support/external-agents/fake-external-runtime';
import { createScriptedSessionHandle } from '../../../support/external-agents/scripted-session-handle';
import { insertTestExternalChat, insertTestUser } from '../../../support/factories';
import { waitUntil } from '../../../support/wait-until';

let userId = '';
let chatId = '';
let messageId = '';

beforeEach(async () => {
  userId = (await insertTestUser()).id;
  chatId = `chat-${crypto.randomUUID()}`;
  messageId = `message-${crypto.randomUUID()}`;
  await insertTestExternalChat(userId, {
    id: chatId,
    title: 'chat',
    createdAt: 1,
    updatedAt: 1,
    workdir: '/w',
  });
});

function submit(
  handle = createScriptedSessionHandle(),
  clock = createFakeBackoffClock({ auto: true }),
  lateAcceptances: string[] = [],
  reacquire: () => Promise<ReturnType<typeof createScriptedSessionHandle>> = () =>
    Promise.resolve(handle)
) {
  const signal = new AbortController().signal;
  let clockMs = 1_000;
  return {
    handle,
    clock,
    outcome: submitExternalTurn({
      db: getDb(),
      messageId,
      chatId,
      userId,
      environmentId: 'local',
      turn: {
        clientMessageId: 'client-1',
        input: 'hi',
        configuration: { level: 'default', routing: 'user', workspaceRoots: ['/w'] },
      },
      handle,
      reacquire,
      isTerminalConnectFailure: () => false,
      signal,
      policy: DEFAULT_RETRY_POLICY,
      now: () => {
        clockMs += 1;
        return clockMs;
      },
      newId: () => `attempt-${crypto.randomUUID()}`,
      random: () => 0.5,
      sleep: clock.sleep,
      onLateAcceptance: (_handle, nativeTurnId) => {
        lateAcceptances.push(nativeTurnId);
      },
    }),
  };
}

describe('a resubmission whose session reopen the runtime answers', () => {
  const deadHandle = () => ({ ...createScriptedSessionHandle(), isLive: () => false });

  /** What the runtime sends for an open it refuses; none of these are a connection that is not there. */
  const REFUSALS: ReadonlyArray<readonly [string, () => RemoteError]> = [
    [
      'signed out',
      () => new RemoteError('UNAVAILABLE', 'signed out', { kind: 'external_agent_signed_out' }),
    ],
    [
      'outdated',
      () =>
        new RemoteError('UNAVAILABLE', 'too old', {
          kind: 'external_agent_version_unsupported',
          requiredVersion: '1.2.3',
        }),
    ],
    [
      'not installed',
      () => new RemoteError('INTERNAL', 'gone', { kind: 'external_agent_not_installed' }),
    ],
    [
      'failed to launch',
      () => new RemoteError('UNAVAILABLE', 'no start', { kind: 'external_agent_launch_failed' }),
    ],
  ];

  for (const [label, refusal] of REFUSALS) {
    it(`ends the turn after one reopen when the agent is ${label}, instead of waiting`, async () => {
      const handle = deadHandle();
      let reopens = 0;
      const error = refusal();
      const { clock, outcome } = submit(handle, undefined, [], () => {
        reopens += 1;
        return Promise.reject(error);
      });

      const result = await outcome;

      expect({
        kind: result.kind,
        error: result.kind === 'refused' ? result.error : undefined,
      }).toEqual({
        kind: 'refused',
        error,
      });
      expect({ reopens, waits: clock.waits.length, sent: handle.sent.length }).toEqual({
        reopens: 1,
        waits: 0,
        sent: 0,
      });
    });
  }

  it('still waits for a connection that is not there, which carries no runtime kind', async () => {
    const handle = deadHandle();
    let reopens = 0;
    const { clock, outcome } = submit(handle, undefined, [], () => {
      reopens += 1;
      if (reopens <= 3) return Promise.reject(new RemoteError('UNAVAILABLE', 'runtime offline'));
      return Promise.resolve({ ...handle, isLive: () => true });
    });

    const result = await outcome;

    expect({ kind: result.kind, reopens, waits: clock.waits.length }).toEqual({
      kind: 'accepted',
      reopens: 4,
      waits: 3,
    });
  });
});

describe('a runtime that says the session is closed', () => {
  it('is never reopened for a request that may already have been accepted', async () => {
    const handle = createScriptedSessionHandle();
    // The first request goes out and is never answered; the resend meets the closed session.
    handle.failures.push(
      () =>
        new RuntimeRequestNoReplyError(new RemoteError('TIMEOUT', 'no reply in 30 s'), 'deadline'),
      () => closedSessionRefusal()
    );
    let reopens = 0;
    const { outcome } = submit(handle, undefined, [], () => {
      reopens += 1;
      return Promise.resolve(handle);
    });

    const result = await outcome;

    expect({ kind: result.kind, retirements: handle.retirements(), reopens }).toEqual({
      kind: 'refused',
      retirements: 0,
      reopens: 0,
    });
  });
});

describe('fingerprintTurnParams', () => {
  it('keeps the digest stored with existing attempts', () => {
    expect(
      fingerprintTurnParams({
        sessionId: 'session-1',
        clientMessageId: 'client-1',
        input: 'olá',
        configuration: { level: 'default', routing: 'user', workspaceRoots: ['/w'] },
      })
    ).toBe('sha256:5f2245935e876718522603c2456319be7bd81afe9869a3341a60d91e1e81d2d1');
  });
});

describe('submitExternalTurn', () => {
  it('(d) replays a never-written request past five failures with no count cap and submits once', async () => {
    const handle = createScriptedSessionHandle();
    for (let index = 0; index < 8; index += 1) {
      handle.failures.push(() => new RuntimeRequestNotSentError('external-agent.turn', undefined));
    }
    const { clock, outcome } = submit(handle);
    const result = await outcome;

    expect(result.kind).toBe('accepted');
    expect({ calls: handle.sent.length, submissions: handle.submissions() }).toEqual({
      calls: 9,
      submissions: 1,
    });
    expect(clock.waits.length).toBe(8);
    expect(Math.max(...clock.waits)).toBeLessThanOrEqual(DEFAULT_RETRY_POLICY.maxDelayMs);
    const states = (await listAttemptsForMessage(messageId, getDb())).map((row) => row.state);
    expect(states).toEqual([...Array(8).fill('not-submitted'), 'accepted']);
  });

  it("replays a runtime's own not-submitted answer", async () => {
    const handle = createScriptedSessionHandle();
    handle.failures.push(
      () => new RemoteError('UNAVAILABLE', 'not dispatched', { dispatch: 'not-submitted' })
    );
    const result = await submit(handle).outcome;
    expect(result.kind).toBe('accepted');
    expect(handle.submissions()).toBe(1);
  });

  it('persists the digest of the exact params, not the params', async () => {
    const handle = createScriptedSessionHandle();
    await submit(handle).outcome;
    const [row] = await listAttemptsForMessage(messageId, getDb());
    const [params] = handle.sent;
    if (!params) throw new Error('expected one sent params object | received: none');
    expect(row?.inputFingerprint).toBe(fingerprintTurnParams(params));
    expect(JSON.stringify(row)).not.toContain('"input":"hi"');
  });

  it('treats a never-written resend of an already-sent attempt as unresolved', async () => {
    const handle = createScriptedSessionHandle();
    handle.failures.push(
      () => new RuntimeRequestNoReplyError(new RemoteError('TIMEOUT', 'no reply'), 'deadline'),
      () => new RuntimeRequestNotSentError('external-agent.turn', undefined)
    );
    const result = await submit(handle).outcome;
    expect(result.kind).toBe('unresolved');
    expect(handle.submissions()).toBe(0);
  });

  it('keeps a lost acknowledgement unresolved when updating the attempt also fails', async () => {
    await sql`CREATE TRIGGER refuse_uncertain_attempt BEFORE UPDATE OF state ON external_turn_attempts WHEN NEW.state = 'unresolved' BEGIN SELECT RAISE(ABORT, 'unresolved write refused'); END`.execute(
      getDb()
    );
    try {
      const handle = createScriptedSessionHandle();
      handle.failures.push(
        () => new RuntimeRequestNoReplyError(new RemoteError('TIMEOUT', 'no reply'), 'deadline'),
        () => new RuntimeRequestNotSentError('external-agent.turn', undefined)
      );
      const result = await submit(handle).outcome.catch((error: unknown) => ({
        kind: 'rejected',
        error,
      }));
      expect(result).toMatchObject({ kind: 'unresolved' });
      expect(handle.submissions()).toBe(0);
      expect(await listAttemptsForMessage(messageId, getDb())).toMatchObject([
        { state: 'acceptance-unknown' },
      ]);
    } finally {
      await sql`DROP TRIGGER refuse_uncertain_attempt`.execute(getDb());
    }
  });

  it('requests cancellation and preserves uncertainty when recording native acceptance fails', async () => {
    await sql`CREATE TRIGGER refuse_acceptance BEFORE UPDATE OF state ON external_turn_attempts WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'acceptance write refused'); END`.execute(
      getDb()
    );
    try {
      const lateAcceptances: string[] = [];
      const { handle, outcome } = submit(undefined, undefined, lateAcceptances);
      const result = await outcome.catch((error: unknown) => ({ kind: 'rejected', error }));
      expect(lateAcceptances).toEqual(['native-turn-1']);
      expect(handle.submissions()).toBe(1);
      expect(result).toMatchObject({ kind: 'unresolved' });
      const attempts = await listAttemptsForMessage(messageId, getDb());
      expect(attempts).toMatchObject([
        {
          state: 'unresolved',
          nativeTurnId: 'native-turn-1',
          terminalReason: 'acceptance-unknown',
        },
      ]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_acceptance`.execute(getDb());
    }
  });
});

/**
 * A turn the vendor has not received reads as a running one unless the loop says it is waiting.
 * The policy is small so a few waits cross one backoff cap: with `random() = 0.5` the delays are
 * 88, 175, then 263 ms against a 300 ms cap, so the third wait is the first past it.
 */
describe('reporting a long wait', () => {
  const SMALL_POLICY = { baseDelayMs: 100, maxDelayMs: 300 };
  const busyRefusal = () =>
    new RemoteError('INTERNAL', 'The vendor session is busy.', {
      kind: 'external_agent_busy',
      dispatch: 'not-submitted',
    });
  const notSent = () => new RuntimeRequestNotSentError('external-agent.turn', undefined);

  /** Records every `onWaiting` call with how many backoff waits had been requested by then. */
  function submitReportingWaits(options: {
    readonly handle: ReturnType<typeof createScriptedSessionHandle>;
    readonly reacquire?: () => Promise<ReturnType<typeof createScriptedSessionHandle>>;
    readonly signal?: AbortSignal;
  }) {
    const clock = createFakeBackoffClock({ auto: true });
    const reports: Array<{ cause: string | undefined; waitsSoFar: number }> = [];
    const outcome = submitExternalTurn({
      db: getDb(),
      messageId,
      chatId,
      userId,
      environmentId: 'local',
      turn: {
        clientMessageId: 'client-1',
        input: 'hi',
        configuration: { level: 'default', routing: 'user', workspaceRoots: ['/w'] },
      },
      handle: options.handle,
      reacquire: options.reacquire ?? (() => Promise.resolve(options.handle)),
      isTerminalConnectFailure: () => false,
      signal: options.signal ?? new AbortController().signal,
      policy: SMALL_POLICY,
      now: () => 1_000,
      newId: () => `attempt-${crypto.randomUUID()}`,
      random: () => 0.5,
      sleep: clock.sleep,
      onLateAcceptance: () => undefined,
      onWaiting: (cause) => reports.push({ cause, waitsSoFar: clock.waits.length }),
    });
    return { outcome, reports, clock };
  }

  it('names a runtime that keeps declining the turn once the waits pass one cap, then clears it on acceptance', async () => {
    const handle = createScriptedSessionHandle();
    for (let index = 0; index < 4; index += 1) handle.failures.push(busyRefusal);

    const { outcome, reports } = submitReportingWaits({ handle });

    expect((await outcome).kind).toBe('accepted');
    // Told as the third wait starts (two already requested), cleared once the fourth attempt landed.
    expect(reports).toEqual([
      { cause: 'runtime-busy', waitsSoFar: 2 },
      { cause: undefined, waitsSoFar: 4 },
    ]);
  });

  it('names a request the hub could not write as the runtime being unreachable', async () => {
    const handle = createScriptedSessionHandle();
    for (let index = 0; index < 3; index += 1) handle.failures.push(notSent);

    const { outcome, reports } = submitReportingWaits({ handle });

    expect((await outcome).kind).toBe('accepted');
    expect(reports.map((report) => report.cause)).toEqual(['runtime-unreachable', undefined]);
  });

  it('names a lost connection, and clears it as soon as the connection is back', async () => {
    const dead = { ...createScriptedSessionHandle(), isLive: () => false };
    const revived = createScriptedSessionHandle();
    let reopens = 0;

    const { outcome, reports } = submitReportingWaits({
      handle: dead,
      reacquire: () => {
        reopens += 1;
        if (reopens <= 3) return Promise.reject(new RemoteError('UNAVAILABLE', 'runtime offline'));
        return Promise.resolve(revived);
      },
    });

    expect((await outcome).kind).toBe('accepted');
    // Told as the third wait starts (two already requested), cleared when the connection returned
    // after it, before any request was sent.
    expect(reports).toEqual([
      { cause: 'runtime-unreachable', waitsSoFar: 2 },
      { cause: undefined, waitsSoFar: 3 },
    ]);
    expect(revived.submissions()).toBe(1);
  });

  it('says nothing for a short wait that ends within one cap', async () => {
    const handle = createScriptedSessionHandle();
    handle.failures.push(busyRefusal, busyRefusal);

    const { outcome, reports, clock } = submitReportingWaits({ handle });

    expect((await outcome).kind).toBe('accepted');
    expect({ reports, waits: clock.waits }).toEqual({ reports: [], waits: [88, 175] });
  });

  it('announces a cause once, however many more waits it takes', async () => {
    const handle = createScriptedSessionHandle();
    for (let index = 0; index < 9; index += 1) handle.failures.push(busyRefusal);

    const { outcome, reports } = submitReportingWaits({ handle });

    await outcome;
    expect(reports.map((report) => report.cause)).toEqual(['runtime-busy', undefined]);
  });

  it('clears the report when the turn is stopped mid-wait', async () => {
    const handle = createScriptedSessionHandle();
    for (let index = 0; index < 50; index += 1) handle.failures.push(busyRefusal);
    const stop = new AbortController();

    const { outcome, reports } = submitReportingWaits({ handle, signal: stop.signal });
    // Abort once the loop has announced its wait, so the clear belongs to the stop.
    await waitUntil(() => reports.length > 0, 'a wait report');
    stop.abort();

    expect((await outcome).kind).toBe('stopped');
    expect(reports.map((report) => report.cause)).toEqual(['runtime-busy', undefined]);
  });
});
