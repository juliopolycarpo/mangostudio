/**
 * Durable submission of an external turn, against a real `RuntimeClient`.
 *
 * Every case counts native submissions on the runtime side, separately from
 * the RPCs that reached it, so "the turn completed" can never hide a second
 * vendor turn behind it.
 */

import { beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';
import type { ExternalAgentConfiguration } from '@mangostudio/shared/external-agents';
import type { ExternalTurnPart, MessagePart } from '@mangostudio/shared/types';
import { InsertQueryBuilder, sql } from 'kysely';

import { getDb } from '../../../../src/db/database';
import { getChatMessagesUseCase } from '../../../../src/modules/chats/application/get-chat-messages';
import { createEnvironmentService } from '../../../../src/modules/environments/application/environment-service';
import { createExternalApprovalRegistry } from '../../../../src/modules/external-agents/application/external-approval-registry';
import { createExternalCommandCatalogCache } from '../../../../src/modules/external-agents/application/external-command-catalog-cache';
import {
  createExternalSessionManager,
  type ExternalSessionManager,
} from '../../../../src/modules/external-agents/application/external-session-manager';
import {
  createExternalTurnController,
  type ExternalTurnResult,
} from '../../../../src/modules/external-agents/application/external-turn-controller';
import { reconcileExternalTurns } from '../../../../src/modules/external-agents/application/external-turn-recovery';
import {
  fingerprintTurnParams,
  type SubmissionOutcome,
} from '../../../../src/modules/external-agents/application/external-turn-submission';
import { listAttemptsForMessage } from '../../../../src/modules/external-agents/infrastructure/external-turn-attempt-repository';
import { cancelActiveTurn } from '../../../../src/modules/generation/application/active-turn-registry';
import { foldCheckpointDeltasIntoRows } from '../../../../src/modules/messages/infrastructure/message-checkpoint-deltas';
import { RuntimeConnectionManager } from '../../../../src/services/runtime-client/runtime-connection-manager';
import {
  createFakeBackoffClock,
  type FakeBackoffClock,
} from '../../../support/external-agents/fake-backoff-clock';
import {
  createReceiptKeepingRuntime,
  type ReceiptKeepingRuntime,
} from '../../../support/external-agents/receipt-keeping-runtime';
import { insertTestUser } from '../../../support/factories';

const CONFIGURATION: ExternalAgentConfiguration = {
  level: 'default',
  routing: 'user',
  workspaceRoots: ['/work/repo'],
};

let userId = '';
let chatId = '';
let assistantMessageId = '';
let userMessageId = '';

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  chatId = `chat-${crypto.randomUUID()}`;
  userMessageId = `user-${crypto.randomUUID()}`;
  assistantMessageId = `assistant-${crypto.randomUUID()}`;
  await getDb()
    .insertInto('chats')
    .values({
      id: chatId,
      title: 'external chat',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      model: null,
      userId,
      runnerKind: 'external',
      runnerTargetId: 'codex',
      workdir: '/work/repo',
      environmentId: 'local',
    })
    .execute();
});

/**
 * The session manager, except that the connection behind the first session
 * drops right after it opens and stays down: the next attempt has nothing to
 * write its request to until the runtime comes back.
 */
function droppingAfterOpen(
  sessions: ExternalSessionManager,
  runtime: ReceiptKeepingRuntime
): ExternalSessionManager {
  let dropped = false;
  return {
    ...sessions,
    async ensureSession(input) {
      const handle = await sessions.ensureSession(input);
      if (!dropped) {
        dropped = true;
        runtime.setAvailable(false);
        await runtime.drop();
      }
      return handle;
    },
  };
}

function harness(
  options: {
    readonly clock?: FakeBackoffClock;
    readonly callTimeoutMs?: number;
    readonly dropAfterOpen?: boolean;
    readonly terminalConnectFailure?: boolean;
    /** Runs when a resubmitting turn's reopened session is about to be handed back. */
    readonly beforeReacquireReturns?: () => void;
    /** The runtime's answer to the session reopen a resubmitting turn makes; it never reopens. */
    readonly reopenRefusal?: () => Error;
    /** Told when a refusal shows the cached discovery answer is stale. */
    readonly onDiscoveryStale?: (scope: unknown) => void;
  } = {}
) {
  const runtime = createReceiptKeepingRuntime();
  const clock = options.clock ?? createFakeBackoffClock({ auto: true });
  // The real connection manager, so its backoff and latch are the ones a
  // resubmitting turn would drive in production.
  const manager = new RuntimeConnectionManager({
    resolveEnvironment: (owner, environmentId) =>
      Promise.resolve({
        id: environmentId,
        userId: owner,
        name: 'Test box',
        transportKind: 'http' as const,
        config: { baseUrl: 'http://127.0.0.1:1' },
        enabled: true,
      }),
    connectors: { http: runtime.connector },
    recordTransition: () => undefined,
  });
  let sessionNumber = 0;
  const baseSessions = createExternalSessionManager({
    resolveRuntimeClient: (owner, environmentId) => manager.getClient(owner, environmentId),
    resolveExistingRuntimeClient: (owner, environmentId) =>
      manager.getExistingClient(owner, environmentId),
    newSessionId: () => {
      sessionNumber += 1;
      return `session-${sessionNumber}`;
    },
    callTimeoutMs: options.callTimeoutMs ?? 10_000,
  });
  const dropping = options.dropAfterOpen ? droppingAfterOpen(baseSessions, runtime) : baseSessions;
  const hook = options.beforeReacquireReturns;
  const refuse = options.reopenRefusal;
  const sessions: ExternalSessionManager =
    hook || refuse
      ? {
          ...dropping,
          async ensureSession(input) {
            if (input.existingConnectionOnly && refuse) throw refuse();
            const handle = await dropping.ensureSession(input);
            if (input.existingConnectionOnly) hook?.();
            return handle;
          },
        }
      : dropping;
  const ids = [userMessageId, assistantMessageId];
  const submissions: Promise<SubmissionOutcome>[] = [];
  const controller = createExternalTurnController({
    observeSubmission: (_messageId, outcome) => {
      submissions.push(outcome);
    },
    sessions,
    approvals: createExternalApprovalRegistry(),
    commandCatalog: createExternalCommandCatalogCache(),
    newId: () => ids.shift() ?? `attempt-${crypto.randomUUID()}`,
    sleep: clock.sleep,
    random: () => 0.5,
    isTerminalConnectFailure: () => options.terminalConnectFailure === true,
    ...(options.onDiscoveryStale ? { onDiscoveryStale: options.onDiscoveryStale } : {}),
  });
  /** The loop's own outcome, awaited instead of waiting for time to pass. */
  const submission = async (): Promise<SubmissionOutcome> => {
    await waitFor(() => submissions.length === 1, 'the submission loop to start');
    const outcome = submissions[0];
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- This callback intentionally tests or owns the asynchronous operation described here.
    if (!outcome) throw new Error('expected a submission | received: none');
    return await outcome;
  };
  return { runtime, clock, manager, sessions: baseSessions, controller, submission };
}

function start(
  controller: ReturnType<typeof harness>['controller'],
  review = false,
  observer?: NonNullable<
    Parameters<ReturnType<typeof harness>['controller']['start']>[0]['observer']
  >
): Promise<ExternalTurnResult> {
  return controller.start(
    {
      ...(observer ? { observer } : {}),
      userId,
      chatId,
      prompt: 'refactor the parser',
      ...(review ? { review: { target: { type: 'uncommittedChanges' as const } } } : {}),
      configuration: CONFIGURATION,
      canonicalWorkspacePath: '/work/repo',
      vendorAccountFingerprint: 'account-a',
      credentialHomeFingerprint: 'sha256:home-a',
    },
    getDb()
  );
}

/** Collects what the live stream would be told, so a test can compare it with what is stored. */
function liveErrors() {
  const errors: unknown[] = [];
  return {
    errors,
    observer: {
      onEvent: (event: { type: string; error?: unknown }) => {
        if (event.type === 'error') errors.push(event.error);
      },
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`expected ${label} | received: still waiting after 2s`);
}

/** Waits until the vendor's turn is bound, so the events a test emits belong to it. */
async function accepted(): Promise<void> {
  for (let tick = 0; tick < 2_000; tick += 1) {
    const states = await attemptStates();
    if (states.at(-1) === 'accepted') return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('expected an accepted attempt | received: none after 2s');
}

async function attemptStates(): Promise<string[]> {
  return (await listAttemptsForMessage(assistantMessageId, getDb())).map((row) => row.state);
}

async function turnPart(): Promise<{ part: ExternalTurnPart; generating: boolean }> {
  const stored = await getDb()
    .selectFrom('messages')
    .select(['id', 'text', 'parts', 'providerState', 'isGenerating'])
    .where('id', '=', assistantMessageId)
    .executeTakeFirstOrThrow();
  const [row = stored] = await foldCheckpointDeltasIntoRows([stored], getDb());
  const parts = JSON.parse(row.parts ?? '[]') as MessagePart[];
  const part = parts.find((entry): entry is ExternalTurnPart => entry.type === 'external_turn');
  if (!part) throw new Error('expected an external_turn part | received: none');
  return { part, generating: row.isGenerating === 1 };
}

describe('receipt before submission', () => {
  it('(a) sends nothing when the pre-submission receipt cannot be written', async () => {
    const { runtime, controller } = harness();
    await sql`CREATE TRIGGER refuse_attempts BEFORE INSERT ON external_turn_attempts BEGIN SELECT RAISE(ABORT, 'receipt refused'); END`.execute(
      getDb()
    );
    try {
      const running = start(controller);
      let result: ExternalTurnResult | undefined;
      void running.then((settled) => {
        result = settled;
      });
      await waitFor(
        () => result !== undefined || runtime.rpcCount() > 0,
        'the turn to end before any request reaches the runtime'
      );
      expect(runtime.rpcCount()).toBe(0);
      if (!result) throw new Error('expected a settled turn | received: still running');
      expect(result.reason).toBe('vendor-error');
      expect(result.error?.code).toBe('turn-receipt');
      expect({ rpcs: runtime.rpcCount(), submissions: runtime.submissionCount() }).toEqual({
        rpcs: 0,
        submissions: 0,
      });
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_attempts`.execute(getDb());
      await runtime.close();
    }
  });

  it('records the attempt as acceptance-unknown before the runtime sees it', async () => {
    const { runtime, controller } = harness();
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 1, 'one turn request at the runtime');
    const rows = await listAttemptsForMessage(assistantMessageId, getDb());
    expect(rows.map((row) => row.state)).toEqual(['acceptance-unknown']);
    expect(rows[0]?.inputFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rows[0]?.clientMessageId).toBe(userMessageId);
    runtime.releaseStalled();
    await accepted();
    runtime.emit({ type: 'completed' });
    expect((await running).reason).toBe('completed');
    await runtime.close();
  });
});

describe('lost acknowledgements', () => {
  it('(b) reconciles a lost reply on the same connection with one submission', async () => {
    const { runtime, controller } = harness({ callTimeoutMs: 50 });
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 2, 'the resend of the unanswered turn');
    await accepted();
    runtime.emit({ type: 'text_delta', text: 'done' });
    runtime.emit({ type: 'completed' });
    const result = await running;

    expect(result.reason).toBe('completed');
    expect(result.nativeTurnId).toBe('native-turn-1');
    expect({
      rpcs: runtime.rpcCount(),
      submissions: runtime.submissionCount(),
      connections: runtime.connectionCount(),
    }).toEqual({ rpcs: 2, submissions: 1, connections: 1 });
    expect(await attemptStates()).toEqual(['terminal']);
    await runtime.close();
  });

  it('(g) resends byte-identical params, so the committed result is reused', async () => {
    const { runtime, controller } = harness({ callTimeoutMs: 50 });
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 2, 'the resend of the unanswered turn');
    await accepted();
    runtime.emit({ type: 'completed' });
    const result = await running;

    expect(JSON.stringify(runtime.turns[1])).toBe(JSON.stringify(runtime.turns[0]));
    expect(result.nativeTurnId).toBe('native-turn-1');
    expect(runtime.submissionCount()).toBe(1);
    const [row] = await listAttemptsForMessage(assistantMessageId, getDb());
    expect(row?.nativeTurnId).toBe('native-turn-1');
    await runtime.close();
  });

  it('(c) marks a lost reply across a dropped connection unresolved and never resends it', async () => {
    const { runtime, controller, submission } = harness();
    runtime.script.push('drop-ack');
    const running = start(controller);
    let result: ExternalTurnResult | undefined;
    void running.then((settled) => {
      result = settled;
    });
    await waitFor(
      () => result !== undefined || runtime.submissionCount() > 1,
      'the turn to end without a second submission'
    );
    expect(runtime.submissionCount()).toBe(1);
    if (!result) throw new Error('expected a settled turn | received: still running');
    expect((await submission()).kind).toBe('unresolved');

    expect(result.reason).toBe('acceptance-unknown');
    // No English error part: the localized terminal notice explains it.
    expect(result.error).toBeUndefined();
    expect({
      rpcs: runtime.rpcCount(),
      submissions: runtime.submissionCount(),
      connections: runtime.connectionCount(),
    }).toEqual({ rpcs: 1, submissions: 1, connections: 1 });
    expect(await attemptStates()).toEqual(['unresolved']);
    const { part, generating } = await turnPart();
    expect(part.terminalReason).toBe('acceptance-unknown');
    expect(generating).toBe(false);
  });

  it('treats a runtime error reply as a committed refusal, not a retry', async () => {
    const { runtime, controller, clock } = harness();
    runtime.script.push('refuse');
    const result = await start(controller);

    expect(result.reason).toBe('vendor-error');
    expect(runtime.rpcCount()).toBe(1);
    expect(clock.waits).toEqual([]);
    expect(await attemptStates()).toEqual(['terminal']);
    await runtime.close();
  });
});

describe('runtime answers are committed', () => {
  for (const [behaviour, expected] of [
    ['refuse-unavailable', 'vendor-error'],
    ['refuse-timeout', 'vendor-error'],
    ['refuse-acceptance-unknown', 'acceptance-unknown'],
  ] as const) {
    it(`ends the turn after one RPC when the runtime answers ${behaviour}`, async () => {
      const { runtime, controller, clock, submission } = harness();
      runtime.script.push(behaviour);
      const running = start(controller);
      const outcome = await submission();
      const result = await running;

      expect({ outcome: outcome.kind, reason: result.reason }).toEqual({
        outcome: expected === 'acceptance-unknown' ? 'unresolved' : 'refused',
        reason: expected,
      });
      expect({ rpcs: runtime.rpcCount(), submissions: runtime.submissionCount() }).toEqual({
        rpcs: 1,
        submissions: 0,
      });
      expect(clock.waits).toEqual([]);
      expect(await attemptStates()).toEqual([
        expected === 'acceptance-unknown' ? 'unresolved' : 'terminal',
      ]);
      await runtime.close();
    });
  }
});

describe('never-written submissions', () => {
  it('(d) keeps retrying past five failed connects with capped backoff and submits once', async () => {
    const clock = createFakeBackoffClock({ auto: true });
    const { runtime, controller, manager } = harness({ clock, dropAfterOpen: true });
    let connectionsWhileWaiting = -1;
    clock.onWait((count) => {
      if (count !== 7) return;
      // Seven waits, and the loop itself opened nothing: it never became a
      // connect attempt of its own.
      connectionsWhileWaiting = runtime.connectionCount();
      runtime.setAvailable(true);
      // The next ordinary, non-forced caller, once the manager's own backoff
      // for the dropped connection has passed (the fake clock never moves
      // `Date.now`). A latched environment would refuse it indefinitely.
      setSystemTime(new Date(Date.now() + 5_000));
      void manager.getClient(userId, 'local').finally(() => setSystemTime());
    });
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 1, 'the turn once the runtime is back');
    await accepted();
    runtime.emit({ type: 'completed' });
    const result = await running;

    expect(result.reason).toBe('completed');
    expect(connectionsWhileWaiting).toBe(1);
    expect(manager.getStatus(userId, 'local').state).toBe('connected');
    expect(clock.waits.length).toBe(7);
    // Doubling from 1s, capped at 30s, with random() = 0.5 inside the 25% jitter band.
    expect(clock.waits).toEqual([875, 1_750, 3_500, 7_000, 14_000, 26_250, 26_250]);
    expect({
      rpcs: runtime.rpcCount(),
      submissions: runtime.submissionCount(),
      connections: runtime.connectionCount(),
    }).toEqual({ rpcs: 1, submissions: 1, connections: 2 });
    await runtime.close();
  });

  it('never drives the connection backoff itself, so the environment never latches', async () => {
    const clock = createFakeBackoffClock({ auto: true });
    const { runtime, controller, manager } = harness({ clock, dropAfterOpen: true });
    const startedAt = Date.now();
    let elapsed = 0;
    let attemptsWhileWaiting = -1;
    clock.onWait((count) => {
      // Real time passes with every wait, so any backoff window the manager
      // set has elapsed by the next reacquire.
      elapsed += clock.waits.at(-1) ?? 0;
      setSystemTime(new Date(startedAt + elapsed + 60_000));
      if (count !== 8) return;
      attemptsWhileWaiting = runtime.connectAttemptCount();
      runtime.setAvailable(true);
      void manager.getClient(userId, 'local');
    });
    try {
      const running = start(controller);
      await waitFor(() => runtime.rpcCount() === 1, 'the turn once the runtime is back');
      await accepted();
      runtime.emit({ type: 'completed' });
      expect((await running).reason).toBe('completed');
    } finally {
      setSystemTime();
    }
    // One connect for the first session; none from eight waits of the loop.
    expect(attemptsWhileWaiting).toBe(1);
    expect(runtime.submissionCount()).toBe(1);
    await runtime.close();
  });

  it('stops on a connect failure no wait can fix', async () => {
    const { runtime, controller } = harness({
      dropAfterOpen: true,
      terminalConnectFailure: true,
    });
    const result = await start(controller);
    expect(result.reason).toBe('vendor-error');
    expect(runtime.rpcCount()).toBe(0);
  });
});

describe('a start error that is stored is also sent to the live stream', () => {
  async function refuseReceipts(review: boolean) {
    const { runtime, controller } = harness();
    const live = liveErrors();
    await sql`CREATE TRIGGER refuse_attempts BEFORE INSERT ON external_turn_attempts BEGIN SELECT RAISE(ABORT, 'receipt refused'); END`.execute(
      getDb()
    );
    try {
      const result = await start(controller, review, live.observer);
      return { result, live: live.errors, stored: (await turnPart()).part.error, runtime };
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_attempts`.execute(getDb());
    }
  }

  it('tells the stream a turn whose receipt could not be written, as it is stored', async () => {
    const { result, live, stored, runtime } = await refuseReceipts(false);

    expect({ code: result.error?.code, live }).toEqual({ code: 'turn-receipt', live: [stored] });
    await runtime.close();
  });

  it('tells the stream a review whose receipt could not be written, as it is stored', async () => {
    const { result, live, stored, runtime } = await refuseReceipts(true);

    expect({ code: result.error?.code, live }).toEqual({ code: 'review-receipt', live: [stored] });
    await runtime.close();
  });

  it('tells the stream any error a review left unresolved, as it is stored', async () => {
    const { runtime, controller } = harness();
    const live = liveErrors();
    runtime.script.push('refuse-acceptance-unknown');

    const result = await start(controller, true, live.observer);
    const { part } = await turnPart();

    expect(part.error?.code, 'the stored review keeps the runtime answer').toBe('review-start');
    expect({ reason: result.reason, live: live.errors }).toEqual({
      reason: 'acceptance-unknown',
      live: [part.error],
    });
    await runtime.close();
  });
});

describe('a resubmission whose session reopen the runtime refuses', () => {
  const REOPEN_FAILURES = {
    'signed out': () =>
      new RemoteError('UNAVAILABLE', 'expected a signed-in CLI', {
        kind: 'external_agent_signed_out',
      }),
    'gone since the connection dropped': () =>
      new RemoteError('INTERNAL', 'executable is not installed', {
        kind: 'external_agent_not_installed',
      }),
  } as const;

  async function refusedReopen(refusal: () => Error) {
    const told: unknown[] = [];
    const rig = harness({
      dropAfterOpen: true,
      reopenRefusal: refusal,
      onDiscoveryStale: (scope) => told.push(scope),
    });
    const result = await start(rig.controller);
    const { part } = await turnPart();
    return { ...rig, result, part, told };
  }

  it('ends the turn once with the selector presentation stored on it, instead of the runtime message', async () => {
    const { result, part, runtime, clock, told } = await refusedReopen(
      REOPEN_FAILURES['signed out']
    );

    expect({
      reason: result.reason,
      stored: {
        reason: part.unavailableReason,
        remedy: part.remedy,
        code: part.error?.code,
      },
      waits: clock.waits.length,
      rpcs: runtime.rpcCount(),
      told,
    }).toEqual({
      reason: 'vendor-error',
      stored: {
        reason: 'signed-out',
        remedy: { kind: 'sign-in', command: 'codex login' },
        code: 'external_agent_signed_out',
      },
      waits: 0,
      rpcs: 0,
      told: [{ userId, environmentId: 'local', targetId: 'codex' }],
    });
    await runtime.close();
  });

  it('tells the live stream the same error and presentation the stored turn keeps', async () => {
    const live: unknown[] = [];
    const rig = harness({
      dropAfterOpen: true,
      reopenRefusal: REOPEN_FAILURES['signed out'],
    });
    await start(rig.controller, false, {
      onEvent: (event, refusal) => live.push({ event, refusal }),
    });
    const { part } = await turnPart();

    expect(live).toEqual([
      {
        event: { type: 'error', error: part.error },
        refusal: { unavailableReason: part.unavailableReason, remedy: part.remedy },
      },
    ]);
    await rig.runtime.close();
  });

  it('stores the install remedy for an agent removed since the connection dropped', async () => {
    const { part, runtime, told } = await refusedReopen(
      REOPEN_FAILURES['gone since the connection dropped']
    );

    expect({ reason: part.unavailableReason, remedy: part.remedy, told: told.length }).toEqual({
      reason: 'not-installed',
      remedy: { kind: 'install' },
      told: 1,
    });
    await runtime.close();
  });

  it('stores the build an outdated agent needs, from the structured detail', async () => {
    const { part, runtime } = await refusedReopen(
      () =>
        new RemoteError('UNAVAILABLE', 'codex 0.1 is older than the minimum', {
          kind: 'external_agent_version_unsupported',
          requiredVersion: '0.153.4',
        })
    );

    expect({ reason: part.unavailableReason, version: part.requiredVersion }).toEqual({
      reason: 'version-unsupported',
      version: '0.153.4',
    });
    await runtime.close();
  });

  it('keeps no presentation for a refusal that names no state of the agent', async () => {
    const { part, runtime, told } = await refusedReopen(
      () =>
        new RemoteError('UNAVAILABLE', 'the agent did not start', {
          kind: 'external_agent_launch_failed',
        })
    );

    // The runtime's kind is what the footer can show for support; the hub's label is the fallback.
    expect({
      reason: part.unavailableReason,
      remedy: part.remedy,
      told: told.length,
      code: part.error?.code,
    }).toEqual({
      reason: undefined,
      remedy: undefined,
      told: 0,
      code: 'external_agent_launch_failed',
    });
    await runtime.close();
  });
});

describe('stopping', () => {
  async function waitingInBackoff() {
    const clock = createFakeBackoffClock({ auto: false });
    const context = harness({ clock, dropAfterOpen: true });
    const running = start(context.controller);
    await waitFor(() => clock.pendingCount() === 1, 'the turn to wait in backoff');
    return { ...context, running };
  }

  async function expectNoLaterSubmission(
    runtime: ReceiptKeepingRuntime,
    clock: FakeBackoffClock,
    submission: () => Promise<SubmissionOutcome>
  ): Promise<void> {
    runtime.setAvailable(true);
    clock.advance();
    // The loop itself reports that it stopped; nothing is left to submit.
    expect((await submission()).kind).toBe('stopped');
    expect({ rpcs: runtime.rpcCount(), connections: runtime.connectionCount() }).toEqual({
      rpcs: 0,
      connections: 1,
    });
  }

  it('(e) an abort during backoff ends the turn and every retry', async () => {
    const { runtime, clock, running, submission } = await waitingInBackoff();
    expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);
    expect((await running).reason).toBe('cancelled-by-user');
    await expectNoLaterSubmission(runtime, clock, submission);
  });

  it('(e) a consent revocation during backoff ends every retry', async () => {
    const { runtime, clock, sessions, running, submission } = await waitingInBackoff();
    await sessions.reapScope({ userId }, 'consent-revoked');
    expect((await running).reason).toBe('consent-revoked');
    await expectNoLaterSubmission(runtime, clock, submission);
  });

  it('(e) a contested credential home during backoff ends every retry', async () => {
    const { runtime, clock, sessions, running, submission } = await waitingInBackoff();
    // The turn holds no session here, so only its hold can say which home it is waiting on.
    await sessions.reapScope(
      { userId, credentialHomeFingerprint: 'sha256:home-a' },
      'consent-revoked',
      { keepContinuation: true }
    );
    expect((await running).reason).toBe('consent-revoked');
    await expectNoLaterSubmission(runtime, clock, submission);
  });

  it('(e) hub shutdown during backoff ends every retry', async () => {
    const { runtime, clock, sessions, running, submission } = await waitingInBackoff();
    await sessions.reapAll('hub-restarted');
    expect((await running).reason).toBe('hub-restarted');
    await expectNoLaterSubmission(runtime, clock, submission);
  });

  it("(e) the user's own Disconnect during backoff stops the loop without reconnecting", async () => {
    const { runtime, clock, sessions, manager, running, submission } = await waitingInBackoff();
    const environments = createEnvironmentService(
      undefined,
      manager,
      () => undefined,
      undefined,
      undefined,
      undefined,
      (owner, environmentId) => {
        void sessions.reapScope({ userId: owner, environmentId }, 'runtime-disconnected', {
          keepContinuation: true,
          explicit: true,
        });
      }
    );
    await environments.disconnect(userId, 'local');
    expect((await running).reason).toBe('runtime-disconnected');
    await expectNoLaterSubmission(runtime, clock, submission);
  });

  it('(e) a dropped socket during backoff does not stop the loop', async () => {
    const { runtime, clock, sessions, submission } = await waitingInBackoff();
    let settledEarly = false;
    void submission().then(() => {
      settledEarly = true;
    });
    // The same reap, without the user's say-so: the loop keeps waiting.
    await sessions.reapScope({ userId, environmentId: 'local' }, 'runtime-disconnected', {
      keepContinuation: true,
    });
    clock.advance();
    await waitFor(() => clock.pendingCount() === 1, 'the next backoff wait');
    expect(settledEarly).toBe(false);
    cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled');
    await runtime.close();
  });

  it('never re-points a turn that stopped while its session was reopening', async () => {
    const clock = createFakeBackoffClock({ auto: true });
    const context = harness({
      clock,
      dropAfterOpen: true,
      beforeReacquireReturns: () => {
        cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled');
      },
    });
    clock.onWait(() => {
      context.runtime.setAvailable(true);
      void context.manager.connect(userId, 'local', { force: true });
    });
    const running = start(context.controller);
    expect((await running).reason).toBe('cancelled-by-user');
    expect((await context.submission()).kind).toBe('stopped');
    const { part } = await turnPart();
    expect(part.sessionId).toBe('session-1');
    expect(context.runtime.rpcCount()).toBe(0);
    await context.runtime.close();
  });

  it('a graceful shutdown while a submission is unanswered ends it as acceptance-unknown', async () => {
    const { runtime, controller, sessions, submission } = harness();
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 1, 'the stalled turn');
    await sessions.reapAll('hub-restarted');
    expect((await running).reason).toBe('acceptance-unknown');
    runtime.releaseStalled();
    expect((await submission()).kind).toBe('stopped');
    await runtime.close();
  });

  it('a stop between resends of an unanswered attempt leaves it unresolved', async () => {
    const clock = createFakeBackoffClock({ auto: false });
    const { runtime, controller, submission } = harness({ clock, callTimeoutMs: 20 });
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => clock.pendingCount() === 1, 'the backoff after the unanswered send');
    cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled');
    expect((await submission()).kind).toBe('stopped');
    expect((await running).reason).toBe('cancelled-by-user');
    expect(await attemptStates()).toEqual(['unresolved']);
    expect(runtime.submissionCount()).toBe(1);
    await runtime.close();
  });

  it('(e) a reply arriving after an abort cannot revive the attempt', async () => {
    const { runtime, controller, submission } = harness();
    runtime.script.push('stall');
    const running = start(controller);
    await waitFor(() => runtime.rpcCount() === 1, 'the stalled turn');
    cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled');
    expect((await running).reason).toBe('cancelled-by-user');

    runtime.releaseStalled();
    await waitFor(
      () => runtime.cancels.some((cancel) => cancel.nativeTurnId === 'native-turn-1'),
      'the late-accepted vendor turn to be cancelled'
    );
    expect((await submission()).kind).toBe('stopped');
    // The reply proved the vendor accepted it; the turn stays ended.
    const [row] = await listAttemptsForMessage(assistantMessageId, getDb());
    expect(row).toMatchObject({
      state: 'terminal',
      nativeTurnId: 'native-turn-1',
      terminalReason: 'accepted-after-stop',
    });
    const { part, generating } = await turnPart();
    expect(part.terminalReason).toBe('cancelled-by-user');
    expect(generating).toBe(false);
    expect(runtime.submissionCount()).toBe(1);
    await runtime.close();
  });
});

/**
 * The boot sweep run against a turn the hub was still driving, as a restart
 * finds it: the process is not restarted, the sweep is simply told nothing is
 * live. What it proves is what the durable rows let a restarted hub say.
 */
describe('restart against a real runtime', () => {
  const bootSweep = () =>
    reconcileExternalTurns({ reason: 'hub-restarted', chatId, isActive: () => false }, getDb());

  it('ends an unconfirmed submission as acceptance-unknown without resubmitting it', async () => {
    const { runtime, controller, submission } = harness();
    runtime.script.push('stall');
    void start(controller);
    await waitFor(() => runtime.rpcCount() === 1, 'the stalled turn');

    expect(await bootSweep()).toBe(1);
    const { part, generating } = await turnPart();
    expect({ reason: part.terminalReason, generating }).toEqual({
      reason: 'acceptance-unknown',
      generating: false,
    });
    expect(await attemptStates()).toEqual(['unresolved']);

    runtime.releaseStalled();
    expect((await submission()).kind).toBe('stopped');
    expect({ rpcs: runtime.rpcCount(), submissions: runtime.submissionCount() }).toEqual({
      rpcs: 1,
      submissions: 1,
    });
    await runtime.close();
  });

  it('ends an accepted turn as hub-restarted with its persisted cursor and parts intact', async () => {
    const { runtime, controller } = harness();
    void start(controller);
    await waitFor(() => runtime.submissionCount() === 1, 'the accepted turn');
    await accepted();
    runtime.emit({
      type: 'activity_started',
      callId: 'call-1',
      activity: { name: 'shell', kind: 'command', title: 'ls' },
    });
    runtime.emit({ type: 'activity_completed', callId: 'call-1', result: { status: 'completed' } });
    await waitFor(() => runtime.rpcCount() === 1, 'no further request');
    for (let tick = 0; tick < 500; tick += 1) {
      if ((await turnPart()).part.lastSequence === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    expect(await bootSweep()).toBe(1);
    const { messages } = await getChatMessagesUseCase({ chatId, userId }, getDb());
    const message = messages.find((entry) => entry.id === assistantMessageId);
    const turn = message?.parts?.find((part) => part.type === 'external_turn');
    expect(turn).toMatchObject({ terminalReason: 'hub-restarted', lastSequence: 2, eventCount: 2 });
    expect(message?.parts?.some((part) => part.type === 'external_activity')).toBe(true);
    expect(await attemptStates()).toEqual(['terminal']);
    expect(runtime.submissionCount()).toBe(1);
    await runtime.close();
  });
});

describe('durable native review admission', () => {
  it('sends zero review RPCs when the attempt insert is blocked', async () => {
    const { runtime, controller } = harness();
    await sql`CREATE TRIGGER refuse_review_attempts BEFORE INSERT ON external_turn_attempts BEGIN SELECT RAISE(ABORT, 'review receipt refused'); END`.execute(
      getDb()
    );
    try {
      const running = start(controller, true);
      let result: ExternalTurnResult | undefined;
      void running.then((settled) => {
        result = settled;
      });
      await waitFor(
        () => result !== undefined || runtime.rpcCount() > 0,
        'review receipt failure or a premature RPC'
      );
      expect(runtime.rpcCount()).toBe(0);
      expect((await running).reason).toBe('vendor-error');
      expect(runtime.reviews).toEqual([]);
      expect(runtime.submissionCount()).toBe(0);
    } finally {
      await sql`DROP TRIGGER IF EXISTS refuse_review_attempts`.execute(getDb());
      await runtime.close();
    }
  });

  it('waits for a pending attempt insert before any review RPC', async () => {
    const { runtime, controller } = harness();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = InsertQueryBuilder.prototype.execute;
    const held = spyOn(InsertQueryBuilder.prototype, 'execute').mockImplementation(
      async function holdAttemptInsert(this: InstanceType<typeof InsertQueryBuilder>) {
        if (this.compile().sql.startsWith('insert into "external_turn_attempts"')) {
          entered.resolve();
          await release.promise;
        }
        return await execute.call(this);
      }
    );
    try {
      const running = start(controller, true);
      await entered.promise;
      expect(runtime.rpcCount()).toBe(0);
      expect(await attemptStates()).toEqual([]);
      release.resolve();
      await accepted();
      runtime.emit({ type: 'completed' });
      expect((await running).reason).toBe('completed');
      expect(runtime.reviews).toHaveLength(1);
    } finally {
      release.resolve();
      held.mockRestore();
      await runtime.close();
    }
  });

  it('records the logical assistant attempt and exact review digest before sending', async () => {
    const { runtime, controller } = harness();
    runtime.script.push('stall');
    const running = start(controller, true);
    await waitFor(() => runtime.reviews.length === 1, 'one native review RPC');
    const [row] = await listAttemptsForMessage(assistantMessageId, getDb());
    expect(row).toMatchObject({
      messageId: assistantMessageId,
      clientMessageId: userMessageId,
      state: 'acceptance-unknown',
      sessionId: 'session-1',
    });
    const params = runtime.reviews[0];
    if (!params) throw new Error('expected a review request | received: none');
    expect(row?.inputFingerprint).toBe(fingerprintTurnParams(params));
    expect(params).toEqual({
      sessionId: 'session-1',
      clientMessageId: userMessageId,
      target: { type: 'uncommittedChanges' },
    });
    runtime.releaseStalled();
    await accepted();
    runtime.emit({ type: 'completed' });
    expect((await running).reason).toBe('completed');
    expect(await attemptStates()).toEqual(['terminal']);
    await runtime.close();
  });

  it('replays a lost review reply byte-identically on the same connection with one vendor review', async () => {
    const { runtime, controller } = harness({ callTimeoutMs: 30 });
    runtime.script.push('stall');
    const running = start(controller, true);
    await waitFor(() => runtime.reviews.length === 2, 'the exact review receipt replay');
    await accepted();
    expect(JSON.stringify(runtime.reviews[1])).toBe(JSON.stringify(runtime.reviews[0]));
    expect(runtime.turns).toEqual([]);
    expect(runtime.submissionCount()).toBe(1);
    expect(runtime.connectionCount()).toBe(1);
    runtime.emit({ type: 'completed' });
    expect((await running).reason).toBe('completed');
    expect(await attemptStates()).toEqual(['terminal']);
    await runtime.close();
  });

  it('leaves a locally closed unanswered review unresolved without reopening or resending', async () => {
    const { runtime, controller, submission } = harness();
    runtime.script.push('drop-ack');
    const running = start(controller, true);
    expect((await running).reason).toBe('acceptance-unknown');
    expect((await submission()).kind).toBe('unresolved');
    expect(await attemptStates()).toEqual(['unresolved']);
    expect({
      rpcs: runtime.rpcCount(),
      vendorReviews: runtime.submissionCount(),
      connections: runtime.connectionCount(),
    }).toEqual({ rpcs: 1, vendorReviews: 1, connections: 1 });
    expect((await turnPart()).generating).toBe(false);
    await runtime.close();
  });

  it('does not send a receipt replay after the session closes during backoff', async () => {
    const clock = createFakeBackoffClock({ auto: false });
    const { runtime, controller, submission } = harness({ clock, callTimeoutMs: 20 });
    runtime.script.push('stall');
    const running = start(controller, true);
    await waitFor(() => clock.pendingCount() === 1, 'the review to enter receipt replay backoff');
    await runtime.drop();
    clock.advance();
    expect((await submission()).kind).toBe('unresolved');
    expect((await running).reason).toBe('acceptance-unknown');
    expect(runtime.rpcCount()).toBe(1);
    expect(runtime.reviewSendCount()).toBe(1);
    expect(runtime.connectionCount()).toBe(1);
    expect(await attemptStates()).toEqual(['unresolved']);
    await runtime.close();
  });

  it('honors an explicit disconnect while an unanswered review waits in backoff', async () => {
    const clock = createFakeBackoffClock({ auto: false });
    const { runtime, controller, sessions, submission } = harness({ clock, callTimeoutMs: 20 });
    runtime.script.push('stall');
    const running = start(controller, true);
    await waitFor(() => clock.pendingCount() === 1, 'the review to wait in backoff');
    await sessions.reapScope({ userId }, 'runtime-disconnected', {
      keepContinuation: true,
      explicit: true,
    });
    expect((await running).reason).toBe('runtime-disconnected');
    expect((await submission()).kind).toBe('stopped');
    expect(runtime.rpcCount()).toBe(1);
    expect(runtime.connectionCount()).toBe(1);
    expect(await attemptStates()).toEqual(['unresolved']);
    await runtime.close();
  });

  for (const reason of ['cancelled-by-user', 'consent-revoked'] as const) {
    it(`ends a stalled review promptly on ${reason} and records/cancels late acceptance`, async () => {
      const { runtime, controller, sessions, submission } = harness();
      runtime.script.push('stall');
      const running = start(controller, true);
      await waitFor(() => runtime.reviews.length === 1, 'a stalled review');
      if (reason === 'cancelled-by-user')
        expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);
      else await sessions.reapScope({ userId }, reason);
      expect((await running).reason).toBe(reason);
      runtime.releaseStalled();
      expect((await submission()).kind).toBe('stopped');
      await waitFor(
        () => runtime.cancels.some((cancel) => cancel.nativeTurnId === 'native-turn-1'),
        'late review cancellation'
      );
      const [row] = await listAttemptsForMessage(assistantMessageId, getDb());
      expect(row).toMatchObject({
        state: 'terminal',
        nativeTurnId: 'native-turn-1',
        terminalReason: 'accepted-after-stop',
      });
      expect((await turnPart()).part.terminalReason).toBe(reason);
      expect(runtime.submissionCount()).toBe(1);
      await runtime.close();
    });
  }

  it('classifies shutdown during an unanswered review as acceptance-unknown', async () => {
    const { runtime, controller, sessions, submission } = harness();
    runtime.script.push('stall');
    const running = start(controller, true);
    await waitFor(() => runtime.reviews.length === 1, 'a stalled review');
    await sessions.reapAll('hub-restarted');
    expect((await running).reason).toBe('acceptance-unknown');
    runtime.releaseStalled();
    expect((await submission()).kind).toBe('stopped');
    await runtime.close();
  });

  it('boot recovery seals an unknown review without dispatching again', async () => {
    const { runtime, controller, submission } = harness();
    runtime.script.push('stall');
    void start(controller, true);
    await waitFor(() => runtime.reviews.length === 1, 'a stalled review');
    expect(
      await reconcileExternalTurns(
        { reason: 'hub-restarted', chatId, isActive: () => false },
        getDb()
      )
    ).toBe(1);
    expect((await turnPart()).part.terminalReason).toBe('acceptance-unknown');
    expect((await turnPart()).generating).toBe(false);
    expect(await attemptStates()).toEqual(['unresolved']);
    runtime.releaseStalled();
    expect((await submission()).kind).toBe('stopped');
    expect(runtime.rpcCount()).toBe(1);
    expect(runtime.submissionCount()).toBe(1);
    await runtime.close();
  });

  for (const [behaviour, reason, state] of [
    ['refuse-busy', 'vendor-error', 'terminal'],
    ['refuse-accepted', 'vendor-error', 'terminal'],
    ['refuse-deterministic', 'vendor-error', 'terminal'],
    ['refuse-spent', 'session-lost', 'terminal'],
    ['refuse-acceptance-unknown', 'acceptance-unknown', 'unresolved'],
    ['refuse-cleanup', 'acceptance-unknown', 'unresolved'],
  ] as const) {
    it(`preserves ${behaviour} as one review RPC and settles its durable state`, async () => {
      const { runtime, controller, clock, submission } = harness();
      runtime.script.push(behaviour);
      const running = start(controller, true);
      expect((await running).reason).toBe(reason);
      expect((await submission()).kind).toBe(
        reason === 'acceptance-unknown' ? 'unresolved' : 'refused'
      );
      expect(await attemptStates()).toEqual([state]);
      expect(runtime.rpcCount()).toBe(1);
      expect(runtime.submissionCount()).toBe(0);
      expect(clock.waits).toEqual([]);
      await runtime.close();
    });
  }
});
