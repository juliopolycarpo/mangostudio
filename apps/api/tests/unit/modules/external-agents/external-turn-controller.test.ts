import { afterEach, beforeEach, describe, expect, it, jest, type Mock, spyOn } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';
import type {
  ExternalAgentAttachment,
  ExternalAgentConfiguration,
  ExternalAgentEvent,
  ExternalAgentSteerResult,
} from '@mangostudio/shared/external-agents';
import {
  EXTERNAL_TURN_PAYLOAD_MAX_BYTES,
  NO_EXTERNAL_AGENT_CAPABILITIES,
} from '@mangostudio/shared/external-agents';
import { gitTopic, type RealtimeInvalidateEvent } from '@mangostudio/shared/realtime';
import { RuntimeConsentDeniedError } from '@mangostudio/shared/runtime-contract';
import type {
  ExternalApprovalPart,
  ExternalSteerPart,
  ExternalTurnPart,
  MessagePart,
} from '@mangostudio/shared/types';
import { sql, UpdateQueryBuilder } from 'kysely';

import { getDb } from '../../../../src/db/database';
import {
  getOwnedChat,
  type OwnedChatRecord,
  updateChat,
} from '../../../../src/modules/chats/infrastructure/chat-repository';
import { createExternalApprovalRegistry } from '../../../../src/modules/external-agents/application/external-approval-registry';
import { createExternalCommandCatalogCache } from '../../../../src/modules/external-agents/application/external-command-catalog-cache';
import { createExternalSessionManager } from '../../../../src/modules/external-agents/application/external-session-manager';
import {
  createExternalTurnController,
  ExternalTurnConflictError,
  type ExternalTurnResult,
  ExternalTurnRunnerMismatchError,
  ExternalTurnWorkspaceMissingError,
  type UnrecognizedEventPolicy,
} from '../../../../src/modules/external-agents/application/external-turn-controller';
import { reconcileExternalTurns } from '../../../../src/modules/external-agents/application/external-turn-recovery';
import type { CancellableSleep } from '../../../../src/modules/external-agents/application/external-turn-submission';
import { readContinuation } from '../../../../src/modules/external-agents/infrastructure/external-session-continuation-repository';
import { listAttemptsForMessage } from '../../../../src/modules/external-agents/infrastructure/external-turn-attempt-repository';
import {
  cancelActiveTurn,
  listChatActivity,
} from '../../../../src/modules/generation/application/active-turn-registry';
import {
  resetReplyShutdownForTest,
  stopRunningReplies,
} from '../../../../src/modules/generation/application/reply-shutdown';
import { foldCheckpointDeltasIntoRows } from '../../../../src/modules/messages/infrastructure/message-checkpoint-deltas';
import {
  createRealtimeBus,
  setRealtimeBusForTests,
} from '../../../../src/services/realtime/realtime-bus';
import {
  RuntimeRequestNoReplyError,
  RuntimeRequestNotSentError,
} from '../../../../src/services/runtime-client/request-not-sent';
import { ToolExecutionTimedOutError } from '../../../../src/services/tools/execution-timeout';
import { createFakeBackoffClock } from '../../../support/external-agents/fake-backoff-clock';
import {
  closedSessionRefusal,
  createFakeExternalRuntime,
  type FakeExternalRuntime,
  type FakeExternalRuntimeOptions,
  sessionRefusal,
} from '../../../support/external-agents/fake-external-runtime';
import { createRealExternalRuntime } from '../../../support/external-agents/real-external-runtime';
import { insertTestChat, insertTestExternalChat, insertTestUser } from '../../../support/factories';
import { advanceFakeClock } from '../../../support/fake-clock';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';
import { waitUntil } from '../../../support/wait-until';

const CONFIGURATION: ExternalAgentConfiguration = {
  level: 'default',
  routing: 'user',
  workspaceRoots: ['/work/repo'],
};

let userId = '';
let chatId = '';
/** Minted per test: the in-memory database is shared across the whole file. */
let userMessageId = '';
let assistantMessageId = '';

async function insertChat(runnerKind: 'external' | 'mangostudio' = 'external'): Promise<string> {
  const chat =
    runnerKind === 'external'
      ? await insertTestExternalChat(userId)
      : await insertTestChat(userId, { workdir: '/work/repo' });
  return chat.id;
}

function harness(
  options: FakeExternalRuntimeOptions & {
    readonly steerTerminationGraceMs?: number;
    readonly sleep?: CancellableSleep;
    readonly capacityRetryMs?: number;
    readonly unrecognizedEventPolicy?: Partial<UnrecognizedEventPolicy>;
  } = {}
) {
  const {
    steerTerminationGraceMs,
    sleep,
    capacityRetryMs,
    unrecognizedEventPolicy,
    ...runtimeOptions
  } = options;
  const runtime = createFakeExternalRuntime(runtimeOptions);
  // One id per open, so a reopen is told apart from the session it replaces.
  let opened = 0;
  const sessions = createExternalSessionManager({
    resolveRuntimeClient: () => Promise.resolve(runtime.client),
    resolveExistingRuntimeClient: () => Promise.resolve(runtime.client),
    newSessionId: () => `session-${++opened}`,
    ...(capacityRetryMs !== undefined ? { capacityRetryMs, capacityRetryIntervalMs: 1 } : {}),
  });
  const approvals = createExternalApprovalRegistry();
  // Fresh per test: the production default is a process-wide singleton, and
  // sharing it here would leak one test's catalog into the next.
  const commandCatalog = createExternalCommandCatalogCache();
  const ids = [userMessageId, assistantMessageId];
  const controller = createExternalTurnController({
    sessions,
    approvals,
    commandCatalog,
    newId: () => ids.shift() ?? `id-${crypto.randomUUID()}`,
    ...(steerTerminationGraceMs !== undefined ? { steerTerminationGraceMs } : {}),
    ...(sleep ? { sleep } : {}),
    ...(unrecognizedEventPolicy ? { unrecognizedEventPolicy } : {}),
  });
  return { runtime, sessions, approvals, commandCatalog, controller, ids };
}

/**
 * Same wiring as {@link harness}, but the runtime is a real
 * `RuntimeClient` over an in-process protocol connection rather than
 * `fake-external-runtime.ts`'s hand-built stub. Only #964's regression needs
 * this: everywhere else, the stub's shortcut past `RuntimeClient.externalAgents.onEvent`'s
 * own envelope filter is exactly what makes ordering and redelivery cheap to drive.
 */
async function realHarness(
  options: Parameters<typeof createRealExternalRuntime>[0] & {
    readonly unrecognizedEventPolicy?: Partial<UnrecognizedEventPolicy>;
  } = {}
) {
  const { unrecognizedEventPolicy, ...runtimeOptions } = options;
  const runtime = await createRealExternalRuntime(runtimeOptions);
  const sessions = createExternalSessionManager({
    resolveRuntimeClient: () => Promise.resolve(runtime.client),
    newSessionId: () => 'session-1',
  });
  const approvals = createExternalApprovalRegistry();
  // Fresh per test for the same reason {@link harness} builds one: the
  // production default is a process-wide singleton, and letting this harness
  // fall through to it would write one test's catalog where the next test's
  // assertions can see it.
  const commandCatalog = createExternalCommandCatalogCache();
  const ids = [userMessageId, assistantMessageId];
  const controller = createExternalTurnController({
    sessions,
    approvals,
    commandCatalog,
    newId: () => ids.shift() ?? `id-${crypto.randomUUID()}`,
    ...(unrecognizedEventPolicy ? { unrecognizedEventPolicy } : {}),
  });
  return { runtime, sessions, approvals, commandCatalog, controller };
}

function startTurn(
  controller: ReturnType<typeof harness>['controller'],
  overrides: {
    readonly chatId?: string;
    readonly admittedChat?: OwnedChatRecord;
    readonly attachments?: readonly ExternalAgentAttachment[];
    readonly observer?: {
      readonly onSteer?: (steer: unknown) => void;
      readonly onEvent?: (event: ExternalAgentEvent) => void;
      readonly onSession?: (session: {
        readonly sessionId: string;
        readonly resumed: boolean;
        readonly conversationReset?: string;
      }) => void;
    };
  } = {}
): Promise<ExternalTurnResult> {
  return controller.start(
    {
      userId,
      chatId: overrides.chatId ?? chatId,
      admittedChat: overrides.admittedChat,
      prompt: 'refactor the parser',
      configuration: CONFIGURATION,
      canonicalWorkspacePath: '/work/repo',
      vendorAccountFingerprint: 'account-a',
      credentialHomeFingerprint: 'sha256:home-a',
      ...(overrides.attachments ? { attachments: overrides.attachments } : {}),
      ...(overrides.observer ? { observer: overrides.observer } : {}),
    },
    getDb()
  );
}

/**
 * The controller arms its timers on the global `setTimeout` (the unrecognized-event watch, the
 * settle pause, the steer grace) and reads `Date.now` for its last-resort cap, so a case that
 * asserts a window installs bun's fake timers, which move both together. It does so only after
 * the turn has started: opening the session and writing the first rows are not what the case times.
 */
let fakeClockInstalled = false;

function installFakeClock(): void {
  jest.useFakeTimers();
  fakeClockInstalled = true;
}

function restoreRealClock(): void {
  jest.useRealTimers();
  fakeClockInstalled = false;
}

/**
 * One real macrotask turn. `setImmediate` stays real under bun's fake timers, so this lets pending
 * I/O callbacks run without moving the fake clock.
 */
function yieldToRealIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Runs everything that is ready now, including due 0 ms timers, without moving the clock. */
async function flushFakeClockWork(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await yieldToRealIo();
    await advanceFakeClock(0);
  }
}

/** Moves the fake clock by `ms` and lets what the due timers started finish. */
async function advanceClock(ms: number): Promise<void> {
  await advanceFakeClock(ms);
  await flushFakeClockWork();
}

/** Reads whether a promise has settled, without awaiting it, so a case can assert "not yet". */
function trackSettled(promise: Promise<unknown>): () => boolean {
  let settled = false;
  promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  return () => settled;
}

/**
 * Resolves a turn that must already be able to end, because the clock has reached the moment it
 * ends at. Never moves the clock, so a turn that needs more time fails here instead of passing
 * on a longer wait.
 */
async function settleTurn(
  running: Promise<ExternalTurnResult>,
  expectation: string
): Promise<ExternalTurnResult> {
  const isSettled = trackSettled(running);
  for (let round = 0; round < 200 && !isSettled(); round += 1) {
    await yieldToRealIo();
    await advanceFakeClock(0);
  }
  if (!isSettled()) {
    throw new Error(
      `turn state: still running with the fake clock at ${Date.now()} | expected: ${expectation}`
    );
  }
  return running;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  if (!fakeClockInstalled) return waitUntil(predicate, label);
  // A real-timer poll would never fire here, and a fake advance would skew the boundaries a case
  // asserts.
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await flushFakeClockWork();
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function waitForTurnStart(runtime: FakeExternalRuntime): Promise<void> {
  return waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');
}

async function readAssistantRow(): Promise<{
  text: string;
  parts: MessagePart[];
  generating: boolean;
}> {
  const stored = await getDb()
    .selectFrom('messages')
    .select(['id', 'text', 'parts', 'providerState', 'isGenerating'])
    .where('id', '=', assistantMessageId)
    .executeTakeFirstOrThrow();
  // A running turn's row is only its first checkpoint; the rest are deltas.
  const [row = stored] = await foldCheckpointDeltasIntoRows([stored], getDb());
  return {
    text: row.text,
    parts: row.parts ? (JSON.parse(row.parts) as MessagePart[]) : [],
    generating: row.isGenerating === 1,
  };
}

function turnPartOf(parts: readonly MessagePart[]): ExternalTurnPart {
  const part = parts.find((entry): entry is ExternalTurnPart => entry.type === 'external_turn');
  if (!part) throw new Error('the transcript has no external_turn part');
  return part;
}

function steerPartOf(parts: readonly MessagePart[], clientMessageId: string): ExternalSteerPart {
  const part = parts.find(
    (entry): entry is ExternalSteerPart =>
      entry.type === 'external_steer' && entry.clientMessageId === clientMessageId
  );
  if (!part) throw new Error(`the transcript has no external_steer part for "${clientMessageId}"`);
  return part;
}

/** Fails with the contract's own wording, so a red run names the status it saw. */
function expectSteerNotAccepted(part: ExternalSteerPart): void {
  if (part.status === 'accepted') {
    throw new Error(
      `expected steer status after failed dispatch: not accepted | received: ${part.status}`
    );
  }
}

/**
 * Named fake for the one database write a steer waits on: the first message
 * update whose parts carry an `external_steer`. Every other statement, and every
 * later steer checkpoint, runs against the real database untouched.
 */
interface SteerCheckpointGate {
  /** Settles once the controller has issued the required steer checkpoint. */
  readonly reached: Promise<void>;
  /** Lets a held checkpoint run and settle (a no-op for a failing gate). */
  readonly release: () => void;
  readonly restore: () => void;
}

let activeSteerGate: SteerCheckpointGate | undefined;

function isSteerCheckpoint(builder: {
  compile(): { sql: string; parameters: readonly unknown[] };
}) {
  const { sql, parameters } = builder.compile();
  if (!sql.startsWith('update "messages"')) return false;
  return parameters.some(
    (value) => typeof value === 'string' && value.includes('"external_steer"')
  );
}

function gateSteerCheckpoint(
  mode: { readonly fail: Error } | { readonly hold: true; readonly thenFail?: Error }
) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const original = UpdateQueryBuilder.prototype.execute;
  let intercepted = false;
  const spy: Mock<typeof original> = spyOn(UpdateQueryBuilder.prototype, 'execute');
  spy.mockImplementation(function (this: UpdateQueryBuilder<never, never, never, never>) {
    if (intercepted || !isSteerCheckpoint(this)) return original.call(this);
    intercepted = true;
    reached.resolve();
    if ('fail' in mode) return Promise.reject(mode.fail);
    return released.promise.then(() =>
      mode.thenFail ? Promise.reject(mode.thenFail) : original.call(this)
    );
  } as typeof original);
  const gate: SteerCheckpointGate = {
    reached: reached.promise,
    release: () => released.resolve(),
    restore: () => spy.mockRestore(),
  };
  activeSteerGate = gate;
  return gate;
}

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  chatId = await insertChat();
  userMessageId = `user-message-${crypto.randomUUID()}`;
  assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
});

afterEach(() => {
  activeSteerGate?.release();
  activeSteerGate?.restore();
  activeSteerGate = undefined;
  restoreRealtimeBus();
  // A failing case must not leave the fake clock installed for the next one.
  restoreRealClock();
});

describe('external turn controller', () => {
  it('refuses to submit a keyed vendor turn when the runner kind changes during session open', async () => {
    const db = getDb();
    const admittedChat = await getOwnedChat(chatId, userId, db);
    expect(admittedChat?.runner.kind).toBe('external');
    const { runtime, sessions: base, approvals } = harness();
    const sessions: typeof base = {
      ...base,
      async ensureSession(input) {
        await updateChat(
          chatId,
          userId,
          { runner: { kind: 'mangostudio', agentId: 'default' } },
          db
        );
        return base.ensureSession(input);
      },
    };
    const controller = createExternalTurnController({ sessions, approvals });
    let settled = false;
    const running = controller
      .start(
        {
          userId,
          chatId,
          admittedChat,
          prompt: 'refactor the parser',
          configuration: CONFIGURATION,
          canonicalWorkspacePath: '/work/repo',
          credentialHomeFingerprint: 'sha256:home-a',
        },
        db
      )
      .then(
        (result) => result,
        (error: unknown) => error
      )
      .finally(() => {
        settled = true;
      });
    await waitFor(
      () => settled || runtime.calls.turn.length > 0,
      'runner guard or vendor dispatch'
    );
    if (!settled) runtime.emit({ type: 'completed' });
    expect(await running).toMatchObject({
      message: `Expected chat ${chatId} runner kind external, received mangostudio.`,
    });
    expect(runtime.calls.turn).toEqual([]);
    expect(
      await db.selectFrom('messages').select('id').where('chatId', '=', chatId).execute()
    ).toEqual([]);
  });

  it('reports the persisted keyed vendor verdict when updating chat recency fails', async () => {
    const db = getDb();
    const admittedChat = await getOwnedChat(chatId, userId, db);
    expect(admittedChat?.runner.kind).toBe('external');
    const { runtime, controller } = harness();
    await sql`CREATE TRIGGER reject_external_chat_recency_write
      BEFORE UPDATE OF updatedAt ON chats WHEN OLD.id = ${sql.lit(chatId)}
      BEGIN SELECT RAISE(ABORT, 'controlled external chat recency write failure'); END`.execute(db);
    try {
      const running = startTurn(controller, { admittedChat }).then(
        (result) => result,
        (error: unknown) => error
      );
      await waitForTurnStart(runtime);
      runtime.emit({ type: 'text_delta', text: 'done' });
      runtime.emit({ type: 'completed' });
      const result = await running;
      const stored = await readAssistantRow();
      expect(stored.text).toBe('done');
      expect(turnPartOf(stored.parts)).toMatchObject({ terminalReason: 'completed' });
      expect(result).toMatchObject({ reason: 'completed' });
    } finally {
      await sql`DROP TRIGGER reject_external_chat_recency_write`.execute(db);
    }
  });

  it('runs a turn to completion and finalizes the assistant message', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({ type: 'text_delta', text: 'done' });
    runtime.emit({ type: 'usage', usage: { inputTokens: 42 } });
    runtime.emit({ type: 'completed' });

    const result = await running;
    expect(result.reason).toBe('completed');
    expect(result.usage).toEqual({ inputTokens: 42 });

    const stored = await readAssistantRow();
    expect(stored.text).toBe('done');
    expect(stored.generating).toBe(false);
    expect(turnPartOf(stored.parts)).toMatchObject({
      status: 'terminal',
      terminalReason: 'completed',
      nativeTurnId: 'native-turn-1',
    });
  });

  it('tells every open Git panel when the turn ends, whatever ended it', async () => {
    const frames: RealtimeInvalidateEvent[] = [];
    const bus = createRealtimeBus();
    bus.subscribe(userId, (event) => {
      if (event.topic === gitTopic(chatId)) frames.push(event);
    });
    setRealtimeBusForTests(bus);
    try {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      expect(frames).toEqual([]);

      runtime.emit({ type: 'error', error: { code: 'crashed', message: 'vendor crashed' } });
      await running;

      expect(frames).toEqual([
        {
          type: 'invalidate',
          topic: gitTopic(chatId),
          scopes: ['state', 'diffs', 'history', 'github'],
        },
      ]);
    } finally {
      setRealtimeBusForTests(undefined);
    }
  });

  it('tells pages that do not stream the turn about a steered message', async () => {
    const bus = installRecordingRealtimeBus();
    try {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      const before = bus.chatListFramesFor(userId).length;

      await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'also check the tests',
      });

      const announced = bus.chatListFramesFor(userId).length - before;
      expect(announced, `expected chats frames for the steer: 1 | received: ${announced}`).toBe(1);

      runtime.emit({ type: 'completed' });
      await running;
    } finally {
      restoreRealtimeBus();
    }
  });

  /**
   * The hub-side half of surviving a reload before this chat's own first turn
   * re-announces its catalog: whatever the last turn against this
   * (user, environment, target) wrote, even after this turn itself ends.
   */
  it('files the announced catalog in the hub-side cache for a reload to read', async () => {
    const { runtime, controller, commandCatalog } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({
      type: 'commands_available',
      commands: [{ name: 'review' }, { name: 'dataviz', description: 'Draws charts' }],
    });
    runtime.emit({ type: 'completed' });
    await running;

    expect(commandCatalog.read({ userId, environmentId: 'local', targetId: 'codex' })).toEqual([
      { name: 'review' },
      { name: 'dataviz', description: 'Draws charts' },
    ]);
  });

  it('leaves a readable prefix on disk while the turn is still running', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({ type: 'text_delta', text: 'partial answer' });
    runtime.emit({
      type: 'activity_started',
      callId: 'call-1',
      activity: { name: 'shell', kind: 'command', title: 'ls' },
    });

    const midTurn = await waitForStoredText('partial answer');
    expect(midTurn.generating).toBe(true);
    expect(midTurn.parts.some((part) => part.type === 'external_activity')).toBe(true);

    runtime.emit({ type: 'completed' });
    await running;
  });

  it('applies a redelivered event exactly once', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    const sequence = runtime.nextSequence();
    const envelope = {
      sessionId: runtime.sessionId(),
      nativeTurnId: 'native-turn-1',
      sequence,
      emittedAtMs: sequence,
      event: { type: 'text_delta', text: 'once' },
    } as const;
    runtime.emitEnvelope(envelope);
    runtime.emitEnvelope(envelope);
    runtime.emit({ type: 'completed' });

    await running;
    expect((await readAssistantRow()).text).toBe('once');
  });

  it('terminates on a sequence gap and keeps the partial transcript', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({ type: 'text_delta', text: 'kept' });
    runtime.emitEnvelope({
      sessionId: runtime.sessionId(),
      nativeTurnId: 'native-turn-1',
      sequence: runtime.nextSequence() + 5,
      emittedAtMs: 99,
      event: { type: 'text_delta', text: 'lost' },
    });

    const result = await running;
    expect(result.reason).toBe('sequence-gap');
    const stored = await readAssistantRow();
    expect(stored.text).toBe('kept');
    expect(stored.generating).toBe(false);
  });

  /**
   * #964. `fake-external-runtime.ts`'s `emitEnvelope` calls the stored
   * listener directly and cannot reproduce this: the drop being fixed happens
   * inside `RuntimeClient.externalAgents.onEvent`'s own schema check, one
   * layer above anything that fake stands in for. Only a real `RuntimeClient`
   * crosses that filter, so this is the one test in the file that pays for a
   * real protocol connection instead of the stub.
   *
   * Before the fix this fails with `result.reason === 'sequence-gap'`: the
   * envelope carrying the unrecognized event is dropped without consuming its
   * sequence, so the *next*, perfectly ordinary event reads as a gap.
   */
  it('does not mistake an event type it has never seen for a sequence gap', async () => {
    const { runtime, controller } = await realHarness();
    try {
      const running = startTurn(controller);
      await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');

      runtime.emit({ type: 'text_delta', text: 'a' });
      runtime.emitRawFrame({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'future_event', shape: 'unknown' },
      });
      runtime.emit({ type: 'text_delta', text: 'b' });
      runtime.emit({ type: 'completed' });

      const result = await running;
      expect(result.reason).toBe('completed');
      expect((await readAssistantRow()).text).toBe('ab');
    } finally {
      await runtime.close();
    }
  });

  /**
   * `hub-session.ts` validates the envelope, and `RuntimeClient.externalAgents
   * .onEvent`'s `withKnownEventChecked` substitutes a synthetic `error` event
   * for a known `error` event whose own shape is broken — the one case where
   * this controller's ordinary inert drop (the test above) would otherwise
   * leave the turn hanging with nothing left to finalize it. This is the test
   * that proves the substitution reaches all the way to a terminal turn
   * result, not just the shape `RuntimeClient` hands back.
   */
  it('settles the turn when a malformed vendor error event arrives, instead of leaving it inert', async () => {
    const { runtime, controller } = await realHarness();
    try {
      const running = startTurn(controller);
      await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');

      runtime.emitRawFrame({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'error', error: 'not-an-object' },
      });

      const result = await running;
      expect(result.reason).toBe('vendor-error');
    } finally {
      await runtime.close();
    }
  });

  /**
   * The failure this exercises is narrower than the test above: `error` here
   * is otherwise well-shaped, and the only defect is `extra`, a field
   * `ExternalAgentEventSchema`'s `error` branch does not declare. A wrong
   * *type* on `error` (the test above) already failed a plain `Value.Check`
   * before this repo ever tolerated an additive field at this boundary; an
   * *additive* field on an otherwise-valid event did not, and would have
   * passed as a valid `error` event, straight through to the controller,
   * under the tolerant `checkContractCompatible` this fix replaced. That
   * would have finalized the turn on a payload nobody reviewed rather than
   * on `RuntimeClient`'s own redacted substitute.
   */
  it('settles the turn when a vendor error event carries a field the schema does not declare', async () => {
    const { runtime, controller } = await realHarness();
    try {
      const running = startTurn(controller);
      await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');

      runtime.emitRawFrame({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'error', error: { code: 'x', message: 'y' }, extra: 1 },
      });

      const result = await running;
      expect(result.reason).toBe('vendor-error');
    } finally {
      await runtime.close();
    }
  });

  /**
   * The discriminant is read off the one payload on this path that nothing has
   * validated — failing that validation is the entire reason the branch runs —
   * so its length is whatever the runtime put there.
   */
  it('bounds the unrecognized event type it writes to the log', async () => {
    const { runtime, controller } = await realHarness();
    // The unit lane runs with diagnostics off, and this asserts on what the
    // log actually receives. Restored below, so no later test inherits it.
    const previousGate = process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
    process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = '1';
    const warn = spyOn(console, 'warn');
    try {
      const running = startTurn(controller);
      await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');

      runtime.emitRawFrame({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'x'.repeat(10_000) },
      });
      runtime.emit({ type: 'completed' });
      await running;

      const logged = warn.mock.calls
        .map(([line]) => (typeof line === 'string' ? line : ''))
        .find((line) => line.includes('unrecognized_event_type'));
      expect(logged).toBeDefined();
      expect(JSON.parse(logged ?? '{}').metadata.type).toHaveLength(128);
    } finally {
      warn.mockRestore();
      if (previousGate === undefined) delete process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS;
      else process.env.MANGOSTUDIO_DIAGNOSTIC_LOGS = previousGate;
      await runtime.close();
    }
  });

  /**
   * #988. A runtime newer than the hub can end a turn with an event type this hub's schema does
   * not know. The controller drops it as inert, so nothing ever finalized the turn and
   * `settled.promise` never resolved. Before the fix this test reports
   * `turn state: still running after 1000ms`.
   *
   * Through a real `RuntimeClient`, whose runtime answers no `runtime.health`: the hub cannot ask
   * whether the session is idle, so the last-resort cap is what ends the turn, and it also asks
   * the vendor to stop.
   */
  it('ends a turn whose last event was a type this hub does not recognize', async () => {
    const { runtime, controller } = await realHarness({
      unrecognizedEventPolicy: { quietMs: 10, maxRecheckMs: 20, lastResortMs: 80 },
    });
    const liveEvents: ExternalAgentEvent[] = [];
    try {
      const running = startTurn(controller, {
        observer: { onEvent: (event) => liveEvents.push(event) },
      });
      await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');
      installFakeClock();

      runtime.emit({ type: 'text_delta', text: 'done' });
      runtime.emitRawFrame({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'future_terminal', outcome: 'finished' },
      });

      // This runtime answers no health read, so every check is a failed read that re-arms the
      // watch: at 10, then each 20 ms (the recheck ceiling) up to 70. The first check at or
      // past the 80 ms last-resort cap is the one at 90, and only that one ends the turn.
      const isSettled = trackSettled(running);
      await advanceClock(89);
      expect(isSettled()).toBe(false);
      expect(runtime.calls.cancel).toHaveLength(0);
      await advanceClock(1);
      const outcome = await settleTurn(
        running,
        'a terminal result once the last-resort check at 90 ms ran'
      );

      expect(outcome.reason).toBe('vendor-error');
      expect(outcome.error?.code).toBe('unrecognized_event');
      expect(outcome.error?.message).toContain('future_terminal');

      // The reload and the live stream agree on how it ended.
      const stored = await readAssistantRow();
      expect(stored.generating).toBe(false);
      expect(stored.text).toBe('done');
      expect(turnPartOf(stored.parts).error?.code).toBe('unrecognized_event');
      expect(liveEvents.at(-1)).toMatchObject({
        type: 'error',
        error: { code: 'unrecognized_event' },
      });

      // The vendor may still be running whatever the event announced, so it is told to stop.
      expect(runtime.calls.cancel).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  describe('a turn whose last event this hub could not read', () => {
    const FAST_POLICY = {
      quietMs: 20,
      maxRecheckMs: 40,
      healthDeadlineMs: 1_234,
      settleMs: 5,
    } as const;

    /** An envelope for a type this hub's schema lacks, delivered the way a newer runtime sends it. */
    function emitUnrecognized(runtime: FakeExternalRuntime, type = 'future_terminal'): void {
      runtime.emitEnvelope({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type } as never,
      });
    }

    /**
     * Every case here runs on the fake clock, installed once the turn reached the runtime, so
     * `emitUnrecognized` arms the watch at fake time 0. With FAST_POLICY the checks fall at 20,
     * then every 40 (the recheck ceiling): 20, 60, 100, ... and a check that finds the session
     * idle ends the turn `settleMs` (5) later.
     */
    async function startWatchedTurn(
      harnessOptions: Parameters<typeof harness>[0],
      startOptions: Parameters<typeof startTurn>[1] = {}
    ) {
      const parts = harness(harnessOptions);
      const running = startTurn(parts.controller, startOptions);
      await waitForTurnStart(parts.runtime);
      installFakeClock();
      return { ...parts, running, isSettled: trackSettled(running) };
    }

    /** The scripted answers to `runtime.health`, one per read, the last repeating. */
    function sessionHealthScript(
      ...answers: ReturnType<NonNullable<FakeExternalRuntimeOptions['sessionHealth']>>[]
    ) {
      let reads = 0;
      return () => answers[Math.min(reads++, answers.length - 1)] ?? 'running';
    }

    it('ends the turn when the runtime says the session is idle', async () => {
      const liveEvents: ExternalAgentEvent[] = [];
      const { runtime, running, isSettled } = await startWatchedTurn(
        { unrecognizedEventPolicy: FAST_POLICY, sessionHealth: () => 'idle' },
        { observer: { onEvent: (event) => liveEvents.push(event) } }
      );

      runtime.emit({ type: 'text_delta', text: 'done' });
      emitUnrecognized(runtime);

      // One tick before the quiet window closes the runtime has not been asked.
      await advanceClock(19);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      // At 20 ms it is asked once, and the idle answer starts the 5 ms settle pause.
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      await advanceClock(4);
      expect(isSettled()).toBe(false);
      // The pause ends at 25 ms, and the turn ends with it.
      await advanceClock(1);
      const result = await settleTurn(running, 'a terminal result at 25 ms (20 quiet + 5 settle)');
      expect(result.reason).toBe('vendor-error');
      expect(result.error?.code).toBe('unrecognized_event');
      expect(result.error?.message).toContain('future_terminal');

      // The reload and the live stream agree on how it ended.
      const stored = await readAssistantRow();
      expect(stored.generating).toBe(false);
      expect(stored.text).toBe('done');
      expect(turnPartOf(stored.parts).error?.code).toBe('unrecognized_event');
      expect(liveEvents.at(-1)).toMatchObject({
        type: 'error',
        error: { code: 'unrecognized_event' },
      });

      // The runtime reported nothing running, so there is nothing to cancel.
      expect(runtime.calls.cancel).toHaveLength(0);
      // The read carried the policy's deadline.
      expect(runtime.calls.healthTimeoutMs[0]).toBe(1_234);
    });

    it('keeps the turn running, and asks again later, while the runtime says it is running', async () => {
      const { runtime, running, isSettled } = await startWatchedTurn({
        unrecognizedEventPolicy: FAST_POLICY,
        sessionHealth: sessionHealthScript('running', 'running', 'idle'),
      });

      emitUnrecognized(runtime);

      // Reads fall at 20, 60 and 100 ms; each `running` answer re-arms the watch for 40 ms more.
      await advanceClock(19);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      await advanceClock(39);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      await advanceClock(39);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      expect(isSettled()).toBe(false);
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(3);
      // The idle answer at 100 ms starts the settle pause; the turn ends at 105 ms.
      await advanceClock(4);
      expect(isSettled()).toBe(false);
      await advanceClock(1);

      const result = await settleTurn(running, 'a terminal result at 105 ms');
      expect(result.reason).toBe('vendor-error');
      // Two running answers each re-armed the watch; only the idle one ended the turn.
      expect(runtime.calls.healthTimeoutMs).toHaveLength(3);
    });

    it('does not end the turn while a running vendor keeps being reported running', async () => {
      const { runtime, running, isSettled } = await startWatchedTurn({
        unrecognizedEventPolicy: FAST_POLICY,
        sessionHealth: () => 'running',
      });

      emitUnrecognized(runtime);
      // Reads at 20, 60 and 100 ms, each answered `running`, and the turn is still open after.
      await advanceClock(20);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      await advanceClock(40);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      await advanceClock(39);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(3);
      // Past the point an idle answer would have ended it (105 ms): nothing did.
      await advanceClock(10);
      expect(isSettled()).toBe(false);
      expect(runtime.calls.cancel).toHaveLength(0);
      runtime.emit({ type: 'text_delta', text: 'a long tool finished' });
      runtime.emit({ type: 'completed' });

      const result = await settleTurn(running, 'a completed result after the vendor completed');
      expect(result.reason).toBe('completed');
      expect(result.error).toBeUndefined();
    });

    it('asks again, and does not end the turn, when the runtime cannot answer', async () => {
      const { runtime, running, isSettled } = await startWatchedTurn({
        unrecognizedEventPolicy: FAST_POLICY,
        sessionHealth: sessionHealthScript(new Error('health timed out'), 'idle'),
      });

      emitUnrecognized(runtime);

      await advanceClock(20);
      // The failed read at 20 ms ends nothing: it only re-arms the watch for 40 ms.
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      await advanceClock(39);
      expect(isSettled()).toBe(false);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
      // The second read at 60 ms is idle, and the turn ends after the 5 ms pause.
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      await advanceClock(4);
      expect(isSettled()).toBe(false);
      await advanceClock(1);

      const result = await settleTurn(running, 'a terminal result at 65 ms');
      expect(result.reason).toBe('vendor-error');
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
    });

    it.each(['unlisted', 'closing'] as const)(
      'asks again, and does not end the turn, when the session is %s in the report',
      async (state) => {
        const { runtime, running, isSettled } = await startWatchedTurn({
          unrecognizedEventPolicy: FAST_POLICY,
          sessionHealth: sessionHealthScript(state, 'idle'),
        });

        emitUnrecognized(runtime);

        await advanceClock(20);
        // The first read, at 20 ms, ends nothing: it only re-arms the watch for 40 ms.
        expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
        await advanceClock(39);
        expect(isSettled()).toBe(false);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(1);
        // The second read at 60 ms is idle, and the turn ends after the 5 ms pause.
        await advanceClock(1);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
        await advanceClock(4);
        expect(isSettled()).toBe(false);
        await advanceClock(1);

        const result = await settleTurn(running, 'a terminal result at 65 ms');
        expect(result.reason).toBe('vendor-error');
        expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      }
    );

    it('ends the turn at the last-resort cap even when the runtime keeps saying running', async () => {
      const { runtime, running, isSettled } = await startWatchedTurn({
        unrecognizedEventPolicy: { ...FAST_POLICY, lastResortMs: 100 },
        sessionHealth: () => 'running',
      });

      emitUnrecognized(runtime);

      // Checks fall at 20, 60 and 100 ms. The first two read `running`; the one at 100 ms is
      // the first at or past the cap, so it ends the turn without asking.
      await advanceClock(99);
      expect(isSettled()).toBe(false);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      expect(runtime.calls.cancel).toHaveLength(0);
      await advanceClock(1);

      const result = await settleTurn(running, 'a terminal result at the 100 ms last-resort cap');
      expect(result.reason).toBe('vendor-error');
      expect(runtime.calls.healthTimeoutMs).toHaveLength(2);
      expect(result.error?.code).toBe('unrecognized_event');
      // The runtime still claims a turn, so the vendor is told to stop.
      expect(runtime.calls.cancel).toHaveLength(1);
    });

    it('never asks while an approval is pending', async () => {
      const { runtime, approvals, running, isSettled } = await startWatchedTurn({
        unrecognizedEventPolicy: { ...FAST_POLICY, lastResortMs: 60 },
        sessionHealth: () => 'idle',
      });

      runtime.emit({
        type: 'approval_requested',
        request: {
          requestId: 'req-1',
          kind: 'command',
          title: 'Run the migration',
          options: [{ id: 'approve', isDestructive: false }],
          expiresAtMs: Date.now() + 60_000,
        },
      });
      await waitFor(
        () => approvals.pendingCount(chatId) === 1,
        'the approval to reach the registry'
      );
      emitUnrecognized(runtime);

      // The first check falls at 20 ms and finds the approval pending, so it re-arms (60 ms,
      // 100 ms, ...) instead of asking. The checks at 60 ms and after are at or past the 60 ms
      // last-resort cap, with a person still deciding.
      for (const elapsedMs of [19, 1, 40, 40, 100]) {
        await advanceClock(elapsedMs);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
        expect(runtime.calls.cancel).toHaveLength(0);
        expect(isSettled()).toBe(false);
      }

      runtime.emit({ type: 'completed' });
      const result = await settleTurn(running, 'a completed result after the vendor completed');
      expect(result.reason).toBe('completed');
    });

    it('leaves the turn alone when a recognized event follows', async () => {
      const { runtime, running } = await startWatchedTurn({
        unrecognizedEventPolicy: FAST_POLICY,
        sessionHealth: () => 'idle',
      });

      emitUnrecognized(runtime, 'future_progress');
      runtime.emit({ type: 'text_delta', text: 'still here' });
      // The recognized event is what proves the vendor is alive: the watch it ended stays quiet
      // up to the 20 ms window, at it, past the settle pause, and well beyond.
      for (const elapsedMs of [19, 1, 5, 95]) {
        await advanceClock(elapsedMs);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      }
      runtime.emit({ type: 'completed' });

      const result = await settleTurn(running, 'a completed result after the vendor completed');
      expect(result.reason).toBe('completed');
      expect(result.error).toBeUndefined();
      expect((await readAssistantRow()).text).toBe('still here');
    });

    it('restarts the quiet window on each consecutive unrecognized event', async () => {
      const { runtime, running } = await startWatchedTurn({
        unrecognizedEventPolicy: { ...FAST_POLICY, quietMs: 150, maxRecheckMs: 300 },
        sessionHealth: () => 'running',
      });

      emitUnrecognized(runtime, 'future_a');
      await advanceClock(90);
      emitUnrecognized(runtime, 'future_b');
      // The first event's window would close at 150 ms; the second one moved it to 240 ms.
      await advanceClock(60);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      await advanceClock(89);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      await advanceClock(1);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(1);

      runtime.emit({ type: 'completed' });
      expect(
        (await settleTurn(running, 'a completed result after the vendor completed')).reason
      ).toBe('completed');
    });

    it('does not end, or cancel, a turn the vendor already completed', async () => {
      const liveEvents: ExternalAgentEvent[] = [];
      const { runtime, running } = await startWatchedTurn(
        { unrecognizedEventPolicy: FAST_POLICY, sessionHealth: () => 'idle' },
        { observer: { onEvent: (event) => liveEvents.push(event) } }
      );

      emitUnrecognized(runtime);
      runtime.emit({ type: 'completed' });
      const result = await settleTurn(running, 'a completed result after the vendor completed');
      // Up to the quiet window, at it, past the settle pause (25 ms), and well beyond.
      for (const elapsedMs of [19, 1, 5, 95]) {
        await advanceClock(elapsedMs);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
        expect(runtime.calls.cancel).toHaveLength(0);
      }

      expect(result.reason).toBe('completed');
      expect(result.error).toBeUndefined();
      expect(liveEvents.some((event) => event.type === 'error')).toBe(false);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      expect(runtime.calls.cancel).toHaveLength(0);
    });

    it('does not cancel again when the user already stopped the turn', async () => {
      const { runtime, running } = await startWatchedTurn({
        unrecognizedEventPolicy: FAST_POLICY,
        sessionHealth: () => 'idle',
      });

      emitUnrecognized(runtime);
      expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);
      const result = await settleTurn(running, 'a cancelled-by-user result after the stop');
      // Up to the quiet window, at it, past the settle pause (25 ms), and well beyond.
      for (const elapsedMs of [19, 1, 5, 95]) {
        await advanceClock(elapsedMs);
        expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
        // The stop's own cancel, and nothing from the watch behind it.
        expect(runtime.calls.cancel).toHaveLength(1);
      }

      expect(result.reason).toBe('cancelled-by-user');
      expect(result.error).toBeUndefined();
    });
  });

  /**
   * #2537. The runtime marks any event it considers an ending with `terminal: true`, including a
   * kind this hub has no schema for. The hub ends the turn on the marker alone, without waiting for
   * silence or asking `runtime.health`: both policies below would take seconds, and the fake
   * answers `running` forever, so only the marker can end the turn inside the deadline.
   */
  describe('an unrecognized event the runtime marked terminal', () => {
    const SLOW_POLICY = {
      quietMs: 60_000,
      maxRecheckMs: 60_000,
      lastResortMs: 600_000,
    } as const;

    function emitFutureEvent(
      runtime: FakeExternalRuntime,
      type: string,
      terminal: boolean | undefined
    ): void {
      runtime.emitEnvelope({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type } as never,
        ...(terminal === undefined ? {} : { terminal }),
      });
    }

    /**
     * The turn must end with no fake time passing: the marker alone ends it. SLOW_POLICY's
     * quiet window is a minute, so a turn that waited for it would never settle here.
     */
    function settledAtOnce(running: Promise<ExternalTurnResult>): Promise<ExternalTurnResult> {
      return settleTurn(
        running,
        'a terminal result from an envelope marked terminal: true, with the clock unmoved'
      );
    }

    it('ends the turn at once as a vendor error that names the unreadable kind', async () => {
      const { runtime, controller } = harness({
        unrecognizedEventPolicy: SLOW_POLICY,
        sessionHealth: () => 'running',
      });
      const liveEvents: ExternalAgentEvent[] = [];
      const running = startTurn(controller, {
        observer: { onEvent: (event) => liveEvents.push(event) },
      });
      await waitForTurnStart(runtime);
      installFakeClock();

      runtime.emit({ type: 'text_delta', text: 'done' });
      emitFutureEvent(runtime, 'future_terminal', true);

      const result = await settledAtOnce(running);
      expect(result.reason).toBe('vendor-error');
      expect(result.error?.code).toBe('unrecognized_terminal_event');
      expect(result.error?.message).toContain('future_terminal');

      // The reload and the live stream agree on how it ended.
      const stored = await readAssistantRow();
      expect(stored.generating).toBe(false);
      expect(stored.text).toBe('done');
      expect(turnPartOf(stored.parts).error?.code).toBe('unrecognized_terminal_event');
      expect(liveEvents.at(-1)).toMatchObject({
        type: 'error',
        error: { code: 'unrecognized_terminal_event' },
      });

      // The runtime said the turn is over: no health read, and nothing left to cancel.
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      expect(runtime.calls.cancel).toHaveLength(0);
    });

    it('ignores an unrecognized event that is not marked terminal', async () => {
      const { runtime, controller } = harness({
        unrecognizedEventPolicy: SLOW_POLICY,
        sessionHealth: () => 'running',
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      installFakeClock();
      const isSettled = trackSettled(running);

      emitFutureEvent(runtime, 'future_progress', undefined);
      emitFutureEvent(runtime, 'future_progress', false);
      // A wrongly honoured marker would end the turn with no time passing, so work that is
      // ready now has run once the clock moves 0 ms. The quiet window is a minute: one tick
      // short of it, nothing has asked the runtime either.
      await advanceClock(0);
      expect(isSettled()).toBe(false);
      await advanceClock(SLOW_POLICY.quietMs - 1);
      expect(isSettled()).toBe(false);
      expect(runtime.calls.healthTimeoutMs).toHaveLength(0);
      runtime.emit({ type: 'text_delta', text: 'still here' });
      runtime.emit({ type: 'completed' });

      const result = await settleTurn(running, 'a completed result after the vendor completed');
      expect(result.reason).toBe('completed');
      expect(result.error).toBeUndefined();
      expect((await readAssistantRow()).text).toBe('still here');
    });

    it('leaves a known event kind to its own handling whatever the marker says', async () => {
      const { runtime, controller } = harness({ unrecognizedEventPolicy: SLOW_POLICY });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      installFakeClock();

      // A known, non-terminal kind carrying the marker is still just progress.
      runtime.emitEnvelope({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'text_delta', text: 'a' },
        terminal: true,
      });
      runtime.emitEnvelope({
        sessionId: runtime.sessionId(),
        nativeTurnId: 'native-turn-1',
        sequence: runtime.nextSequence(),
        emittedAtMs: Date.now(),
        event: { type: 'completed' },
        terminal: true,
      });

      const result = await settleTurn(running, 'a completed result from the known completed event');
      expect(result.reason).toBe('completed');
      expect(result.error).toBeUndefined();
      expect((await readAssistantRow()).text).toBe('a');
    });

    it('survives the real frame check an envelope with the marker goes through', async () => {
      const { runtime, controller } = await realHarness({ unrecognizedEventPolicy: SLOW_POLICY });
      try {
        const running = startTurn(controller);
        await waitFor(() => runtime.calls.turn.length === 1, 'the turn to reach the runtime');
        installFakeClock();

        runtime.emitRawFrame({
          sessionId: runtime.sessionId(),
          nativeTurnId: 'native-turn-1',
          sequence: runtime.nextSequence(),
          emittedAtMs: Date.now(),
          event: { type: 'future_terminal', outcome: 'finished' },
          terminal: true,
        });

        const result = await settledAtOnce(running);
        expect(result.reason).toBe('vendor-error');
        expect(result.error?.code).toBe('unrecognized_terminal_event');
      } finally {
        await runtime.close();
      }
    });
  });

  it('drops events a vendor emits after saying it was done', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({ type: 'text_delta', text: 'final' });
    runtime.emit({ type: 'completed' });
    runtime.emit({ type: 'text_delta', text: ' and more' });

    await running;
    expect((await readAssistantRow()).text).toBe('final');
  });

  it('terminates with the vendor error, structure intact', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({
      type: 'error',
      error: { code: 'adapter-stream', message: 'the process died', vendorCode: 'E_DEAD' },
    });

    const result = await running;
    expect(result.reason).toBe('vendor-error');
    expect(result.error).toMatchObject({ vendorCode: 'E_DEAD' });
    expect(turnPartOf((await readAssistantRow()).parts).error?.message).toBe('the process died');
  });

  it('signals the chats topic on a vendor error, without a feed frame or row', async () => {
    const bus = installRecordingRealtimeBus();
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);
    // The start announced itself already.
    expect(bus.chatListFramesFor(userId)).toHaveLength(1);

    runtime.emit({
      type: 'error',
      error: { code: 'adapter-stream', message: 'the process died', vendorCode: 'E_DEAD' },
    });
    await running;

    expect(bus.chatListFramesFor(userId)).toHaveLength(2);
    expect(bus.activityFramesFor(userId)).toHaveLength(0);

    const row = await getDb()
      .selectFrom('activity_events')
      .selectAll()
      .where('userId', '=', userId)
      .where('kind', '=', 'turn_completed')
      .executeTakeFirst();
    expect(row).toBeUndefined();
  });

  it('terminates when the runtime connection drops', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);
    runtime.emit({ type: 'text_delta', text: 'half' });

    runtime.dropConnection();

    const result = await running;
    expect(result.reason).toBe('runtime-disconnected');
    expect((await readAssistantRow()).text).toBe('half');
  });

  it('reports a reopen deadline before any turn was sent as a vendor error', async () => {
    const { runtime, sessions: base, approvals, commandCatalog } = harness();
    let opened = false;
    const sessions: typeof base = {
      ...base,
      async ensureSession(input) {
        if (opened) {
          throw new ToolExecutionTimedOutError('Session reopen timed out.', {
            cause: new RuntimeRequestNoReplyError(
              new RemoteError('TIMEOUT', 'Session reopen timed out.'),
              'deadline'
            ),
          });
        }
        opened = true;
        const handle = await base.ensureSession(input);
        runtime.dropConnection();
        return handle;
      },
    };
    const ids = [userMessageId, assistantMessageId];
    const controller = createExternalTurnController({
      sessions,
      approvals,
      commandCatalog,
      newId: () => ids.shift() ?? `id-${crypto.randomUUID()}`,
    });

    const result = await startTurn(controller);

    expect(runtime.calls.turn).toEqual([]);
    expect(
      result.reason,
      `expected terminal reason: vendor-error | received: ${result.reason}`
    ).toBe('vendor-error');
  });

  it('terminates when consent is withdrawn mid-turn', async () => {
    const { runtime, controller, sessions } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    await sessions.reapScope({ userId }, 'consent-revoked');

    expect((await running).reason).toBe('consent-revoked');
    expect(runtime.calls.close).toHaveLength(1);
  });

  it('cancels even when the vendor never acknowledges', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);

    const result = await running;
    expect(result.reason).toBe('cancelled-by-user');
    expect(runtime.calls.cancel).toEqual([
      { sessionId: 'session-1', nativeTurnId: 'native-turn-1' },
    ]);
  });

  it('rejects a second send with a typed conflict and never opens a second session', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    await expect(startTurn(controller)).rejects.toBeInstanceOf(ExternalTurnConflictError);
    expect(runtime.calls.open).toHaveLength(1);

    runtime.emit({ type: 'completed' });
    await running;
  });

  it('refuses to start without a workspace for the vendor to run in', async () => {
    const { runtime, controller } = harness();
    await getDb().updateTable('chats').set({ workdir: null }).where('id', '=', chatId).execute();

    await expect(startTurn(controller)).rejects.toBeInstanceOf(ExternalTurnWorkspaceMissingError);
    expect(runtime.calls.open).toHaveLength(0);
  });

  it('refuses to run an external turn on a MangoStudio chat', async () => {
    const { controller } = harness();
    const internalChatId = await insertChat('mangostudio');

    await expect(startTurn(controller, { chatId: internalChatId })).rejects.toBeInstanceOf(
      ExternalTurnRunnerMismatchError
    );
  });

  it('forwards an answered approval and records the decision', async () => {
    const { runtime, controller, approvals } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({
      type: 'approval_requested',
      request: {
        requestId: 'req-1',
        kind: 'command',
        title: 'Run the migration',
        options: [{ id: 'approve', isDestructive: false }],
        expiresAtMs: Date.now() + 60_000,
      },
    });
    await waitFor(() => approvals.pendingCount(chatId) === 1, 'the approval to reach the registry');

    await expect(
      controller.answerApproval({ userId, chatId, requestId: 'req-1', optionId: 'approve' })
    ).resolves.toMatchObject({ status: 'accepted' });
    expect(runtime.calls.respond).toEqual([
      {
        sessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
        requestId: 'req-1',
        optionId: 'approve',
      },
    ]);

    runtime.emit({
      type: 'approval_resolved',
      requestId: 'req-1',
      decision: { optionId: 'approve', source: 'user' },
    });
    runtime.emit({ type: 'completed' });
    await running;

    const approval = (await readAssistantRow()).parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval).toMatchObject({ decision: 'approve', decisionSource: 'user' });
  });

  describe('what the chat list is told', () => {
    const activity = () => listChatActivity(userId);
    const waiting = () => [{ chatId, state: 'waiting' as const }];
    const answering = () => [{ chatId, state: 'answering' as const }];

    async function startWaitingTurn() {
      const rig = harness();
      const running = startTurn(rig.controller);
      await waitForTurnStart(rig.runtime);
      expect(activity()).toEqual(answering());
      rig.runtime.emit({
        type: 'approval_requested',
        request: {
          requestId: 'req-1',
          kind: 'command',
          title: 'Run the migration',
          options: [{ id: 'approve', isDestructive: false }],
          expiresAtMs: Date.now() + 60_000,
        },
      });
      await waitFor(() => rig.approvals.pendingCount(chatId) === 1, 'the approval to register');
      expect(activity()).toEqual(waiting());
      return { ...rig, running };
    }

    it('stops saying a chat waits once the person answers', async () => {
      const { controller, runtime, running } = await startWaitingTurn();

      await controller.answerApproval({ userId, chatId, requestId: 'req-1', optionId: 'approve' });

      expect(activity()).toEqual(answering());
      runtime.emit({ type: 'completed' });
      await running;
      expect(activity()).toEqual([]);
    });

    it('stops saying a chat waits once the agent gives its question up', async () => {
      const { runtime, running } = await startWaitingTurn();

      runtime.emit({
        type: 'approval_resolved',
        requestId: 'req-1',
        decision: { optionId: 'none', source: 'expired' },
      });

      await waitFor(() => activity()[0]?.state === 'answering', 'the wait to end');
      runtime.emit({ type: 'completed' });
      await running;
    });

    type Rig = Awaited<ReturnType<typeof startWaitingTurn>>;
    const ends: readonly [string, (rig: Rig) => unknown][] = [
      ['finishes', ({ runtime }) => runtime.emit({ type: 'completed' })],
      [
        'fails',
        ({ runtime }) =>
          runtime.emit({ type: 'error', error: { code: 'adapter-stream', message: 'it died' } }),
      ],
      ['is stopped', () => cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')],
      ['loses its runtime', ({ runtime }) => runtime.dropConnection()],
      ['is ended by the hub stopping', () => stopRunningReplies({ graceMs: 0 })],
    ];

    it.each(ends)('lists nothing once a waiting turn %s', async (_name, end) => {
      const rig = await startWaitingTurn();
      try {
        await end(rig);
        await rig.running;
        expect(activity()).toEqual([]);
      } finally {
        resetReplyShutdownForTest();
      }
    });
  });

  it('lets an approval be answered from a runtime whose clock is hours behind', async () => {
    const { runtime, controller, approvals } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);
    const runtimeNow = Date.now() - 2 * 3_600_000;

    const startedAt = Date.now();
    runtime.emitEnvelope({
      sessionId: runtime.sessionId(),
      nativeTurnId: 'native-turn-1',
      sequence: runtime.nextSequence(),
      emittedAtMs: runtimeNow,
      event: {
        type: 'approval_requested',
        request: {
          requestId: 'req-1',
          kind: 'command',
          title: 'Run the migration',
          options: [{ id: 'approve', isDestructive: false }],
          expiresAtMs: runtimeNow + 60_000,
        },
      },
    });
    await waitFor(() => approvals.pendingCount(chatId) === 1, 'the approval to reach the registry');

    await expect(
      controller.answerApproval({ userId, chatId, requestId: 'req-1', optionId: 'approve' })
    ).resolves.toMatchObject({ status: 'accepted' });
    runtime.emit({ type: 'completed' });
    await running;

    const approval = (await readAssistantRow()).parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval?.expiresAtMs).toBeGreaterThanOrEqual(startedAt + 60_000);
  });

  it('marks an approval outstanding at the end of a turn as expired', async () => {
    const { runtime, controller, approvals } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({
      type: 'approval_requested',
      request: {
        requestId: 'req-1',
        kind: 'command',
        title: 'Run the migration',
        options: [{ id: 'approve', isDestructive: false }],
        expiresAtMs: Date.now() + 60_000,
      },
    });
    runtime.emit({ type: 'completed' });
    await running;

    expect(approvals.pendingCount(chatId)).toBe(0);
    const approval = (await readAssistantRow()).parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval).toMatchObject({ decisionSource: 'expired' });
    expect(approval?.decision).toBeUndefined();
  });

  /**
   * Both adapters that take images already map them; nothing was ever handing
   * them any. A stored `attachmentIds` reached the message row and stopped
   * there, so the agent answered questions about a picture it never received.
   */
  it('puts a resolved attachment on the wire', async () => {
    const { runtime, controller } = harness();
    const image: ExternalAgentAttachment = {
      id: 'attachment-1',
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      sizeBytes: 4,
      kind: 'image',
      bytesBase64: 'AAAA',
    };

    const running = startTurn(controller, { attachments: [image] });
    await waitForTurnStart(runtime);
    runtime.emit({ type: 'completed' });
    await running;

    expect(runtime.calls.turn.at(-1)?.attachments).toEqual([image]);
  });

  it('sends no attachments key at all when the turn carries none', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);
    runtime.emit({ type: 'completed' });
    await running;

    expect(runtime.calls.turn.at(-1)?.attachments).toBeUndefined();
  });

  it('terminates when the runtime refuses the turn call', async () => {
    const { controller } = harness({
      turnFailure: () => Object.assign(new Error('session gone'), { name: 'ToolArgumentError' }),
    });

    const result = await startTurn(controller);
    expect(result.reason).toBe('session-lost');
    expect((await readAssistantRow()).generating).toBe(false);
  });

  for (const dispatch of [undefined, 'not-submitted'] as const) {
    it(`settles deterministic turn refusal once and reuses its healthy session (${dispatch ?? 'no dispatch'})`, async () => {
      let refuse = true;
      const clock = createFakeBackoffClock({ auto: false });
      const { runtime, controller, sessions } = harness({
        sleep: clock.sleep,
        turnFailure: () =>
          refuse
            ? new RemoteError('INTERNAL', 'Input exceeds the 8 MiB limit.', {
                kind: 'external_agent_turn_refused',
                ...(dispatch ? { dispatch } : {}),
              })
            : undefined,
      });
      // A retry is the regression itself. Stop it immediately so the red run
      // asserts the wrong terminal reason instead of timing out or leaking work.
      clock.onWait(() => cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled'));
      const result = await startTurn(controller);

      expect(result.reason).toBe('vendor-error');
      expect(result.error).toEqual({
        code: 'turn-start',
        message: 'Input exceeds the 8 MiB limit.',
      });
      expect(runtime.calls.turn).toHaveLength(1);
      expect(clock.waits).toEqual([]);
      expect(runtime.calls.close).toEqual([]);
      expect(runtime.calls.cancel).toEqual([]);
      expect(sessions.liveSessionCount()).toBe(1);
      expect(await readContinuation(chatId, getDb())).toBeDefined();
      expect(
        (await listAttemptsForMessage(assistantMessageId, getDb())).map((row) => row.state)
      ).toEqual(['terminal']);
      const stored = await readAssistantRow();
      expect(stored.generating).toBe(false);
      expect(turnPartOf(stored.parts).terminalReason).toBe('vendor-error');

      refuse = false;
      const next = startTurn(controller);
      await waitFor(() => runtime.calls.turn.length === 2, 'the next valid turn');
      runtime.emit({ type: 'completed' });
      expect((await next).reason).toBe('completed');
      expect(runtime.calls.open).toHaveLength(1);
      expect(runtime.calls.close).toEqual([]);
      expect(runtime.calls.turn[1]?.sessionId).toBe(result.sessionId);
    });
  }

  it('still retries Busy without reopening the session', async () => {
    let calls = 0;
    const clock = createFakeBackoffClock({ auto: true });
    const { runtime, controller } = harness({
      sleep: clock.sleep,
      turnFailure: () => {
        calls += 1;
        return calls === 1
          ? new RemoteError('INTERNAL', 'Session is busy.', {
              kind: 'external_agent_busy',
              dispatch: 'not-submitted',
            })
          : undefined;
      },
    });
    const running = startTurn(controller);
    await waitFor(() => runtime.calls.turn.length === 2, 'the Busy retry');
    runtime.emit({ type: 'completed' });
    expect((await running).reason).toBe('completed');
    expect(clock.waits).toHaveLength(1);
    expect(runtime.calls.open).toHaveLength(1);
    expect(runtime.calls.close).toEqual([]);
    expect(
      (await listAttemptsForMessage(assistantMessageId, getDb())).map((row) => row.state)
    ).toEqual(['terminal', 'terminal']);
  });

  it('preserves acceptance uncertainty and cleanup details without replay', async () => {
    const clock = createFakeBackoffClock({ auto: false });
    const { runtime, controller } = harness({
      sleep: clock.sleep,
      turnFailure: () =>
        new RemoteError('UNAVAILABLE', 'Vendor link lost; cleanup unconfirmed.', {
          kind: 'external_agent_link_lost',
          dispatch: 'acceptance-unknown',
          cleanupRequired: true,
          cleanup: 'unconfirmed',
        }),
    });
    const result = await startTurn(controller);
    expect(result.reason).toBe('acceptance-unknown');
    expect(runtime.calls.turn).toHaveLength(1);
    expect(clock.waits).toEqual([]);
    expect(runtime.calls.close).toEqual([]);
    expect(
      (await listAttemptsForMessage(assistantMessageId, getDb())).map((row) => row.state)
    ).toEqual(['unresolved']);
  });

  for (const review of [false, true]) {
    it(`keeps a message-local UNAVAILABLE ${review ? 'review' : 'turn'} refusal from closing the runtime`, async () => {
      let refuse = true;
      let unavailable = 0;
      const failure = () =>
        refuse
          ? new RemoteError('UNAVAILABLE', 'This input is refused.', {
              kind: 'external_agent_turn_refused',
            })
          : undefined;
      const { runtime, controller, sessions } = await realHarness({
        turnFailure: failure,
        reviewFailure: failure,
        onUnavailable() {
          unavailable += 1;
          // Matches the connection manager's unavailable callback: a response
          // must not tear down a transport that is still serving requests.
          void runtime.close();
        },
      });
      const start = () =>
        controller.start(
          {
            userId,
            chatId,
            prompt: 'This input is refused.',
            configuration: CONFIGURATION,
            canonicalWorkspacePath: '/work/repo',
            vendorAccountFingerprint: 'account-a',
            credentialHomeFingerprint: 'sha256:home-a',
            ...(review ? { review: { target: { type: 'uncommittedChanges' as const } } } : {}),
          },
          getDb()
        );
      try {
        const result = await start();
        expect(result.reason).toBe('vendor-error');
        expect(unavailable).toBe(0);
        expect(sessions.liveSessionCount()).toBe(1);
        expect(runtime.calls.close).toEqual([]);
        expect(review ? runtime.calls.startReview.length : runtime.calls.turn.length).toBe(1);
        refuse = false;
        const next = start();
        await waitFor(
          () => (review ? runtime.calls.startReview.length : runtime.calls.turn.length) === 2,
          'the next valid operation over the same runtime'
        );
        runtime.emit({ type: 'completed' });
        expect((await next).reason).toBe('completed');
        expect(runtime.calls.open).toHaveLength(1);
      } finally {
        await runtime.close();
      }
    });
  }

  it('cancels the vendor when the hub itself ends the turn', async () => {
    const { runtime, controller } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    // A gap is the hub's own verdict: the vendor was never told to stop, and it
    // is still holding the session's active turn. `limit-exceeded` reaches the
    // same cancel through the same helper.
    runtime.emitEnvelope({
      sessionId: runtime.sessionId(),
      nativeTurnId: 'native-turn-1',
      sequence: runtime.nextSequence() + 5,
      emittedAtMs: 99,
      event: { type: 'text_delta', text: 'lost' },
    });

    expect((await running).reason).toBe('sequence-gap');
    await waitFor(() => runtime.calls.cancel.length === 1, 'the vendor to be cancelled');
    expect(runtime.calls.cancel).toEqual([
      { sessionId: 'session-1', nativeTurnId: 'native-turn-1' },
    ]);
  });

  it('evicts the session the runtime says it lost', async () => {
    const { runtime, controller, sessions } = harness({
      turnFailure: () => Object.assign(new Error('session gone'), { name: 'ToolArgumentError' }),
    });

    await startTurn(controller);

    // Left cached, the next send would be handed the same dead handle and fail
    // the same way instead of opening a session it can use.
    await waitFor(() => runtime.calls.close.length === 1, 'the dead session to be closed');
    expect(sessions.liveSessionCount()).toBe(0);
    await expect(readContinuation(chatId, getDb())).resolves.toBeUndefined();
  });

  describe('a session the vendor ended between turns', () => {
    /** The runtime refuses the first turn call with `state`, then answers every later one. */
    function refusedOnce(state: 'closed' | 'nonresumable'): () => Error | undefined {
      let refused = false;
      return () => {
        if (refused) return undefined;
        refused = true;
        return sessionRefusal(state);
      };
    }
    const closedOnce = () => refusedOnce('closed');

    it('reopens once and runs the turn on the new session, resuming the vendor conversation', async () => {
      const { runtime, controller } = harness({ turnFailure: closedOnce() });

      const running = startTurn(controller);
      await waitFor(
        () => runtime.calls.turn.length === 2,
        'the turn to reach the reopened session'
      );
      runtime.emit({ type: 'completed' });
      const result = await running;

      expect(
        {
          reason: result.reason,
          opens: runtime.calls.open.length,
          resumeRef: runtime.calls.open[1]?.resumeRef,
          turnSessions: runtime.calls.turn.map((call) => call.sessionId),
          sameMessage:
            runtime.calls.turn[0]?.clientMessageId === runtime.calls.turn[1]?.clientMessageId,
        },
        'expected one resumed reopen and the same message on session-2'
      ).toEqual({
        reason: 'completed',
        opens: 2,
        resumeRef: 'native-session-1',
        turnSessions: ['session-1', 'session-2'],
        sameMessage: true,
      });
      expect(
        (await listAttemptsForMessage(assistantMessageId, getDb())).map((row) => row.state),
        'the refused attempt and the reopened one each settle'
      ).toEqual(['terminal', 'terminal']);
      expect(await readContinuation(chatId, getDb())).toMatchObject({
        runtimeSessionId: 'session-2',
      });
    });

    it('does not reopen a second time when the new session is closed as well', async () => {
      const { runtime, controller } = harness({ turnFailure: () => closedSessionRefusal() });

      const result = await startTurn(controller);

      expect(
        {
          reason: result.reason,
          opens: runtime.calls.open.length,
          turns: runtime.calls.turn.length,
        },
        'expected a second closed refusal to end session-lost after two opens and two turn calls'
      ).toEqual({ reason: 'session-lost', opens: 2, turns: 2 });
    });

    it('shows the refusal card when the reopen is refused', async () => {
      let opens = 0;
      const { runtime, controller } = harness({
        turnFailure: closedOnce(),
        openFailure: () => {
          opens += 1;
          if (opens === 1) return undefined;
          return new RemoteError('UNAVAILABLE', 'signed out', {
            kind: 'external_agent_signed_out',
          });
        },
      });

      const result = await startTurn(controller);
      const part = turnPartOf((await readAssistantRow()).parts);

      expect(
        {
          reason: result.reason,
          opens,
          turns: runtime.calls.turn.length,
          unavailable: part.unavailableReason,
          code: part.error?.code,
        },
        'expected the signed-out refusal card after one reopen and no second turn call'
      ).toEqual({
        reason: 'vendor-error',
        opens: 2,
        turns: 1,
        unavailable: 'signed-out',
        code: 'external_agent_signed_out',
      });
    });

    it('tells the live stream about the session that ran the turn, not the one it replaced', async () => {
      const announced: Array<{ sessionId: string; conversationReset?: string }> = [];
      const { runtime, controller } = harness({ turnFailure: closedOnce() });

      const running = startTurn(controller, {
        observer: { onSession: (session) => announced.push(session) },
      });
      await waitFor(
        () => runtime.calls.turn.length === 2,
        'the turn to reach the reopened session'
      );
      runtime.emit({ type: 'completed' });
      await running;

      const stored = turnPartOf((await readAssistantRow()).parts);
      expect(
        { announced: announced.map((entry) => entry.sessionId), stored: stored.sessionId },
        'expected the last announced session id to equal the stored one'
      ).toEqual({ announced: ['session-1', 'session-2'], stored: 'session-2' });
    });

    it('names a conversation the agent could not resume, live and stored alike', async () => {
      const announced: Array<{ sessionId: string; conversationReset?: string }> = [];
      const first = harness();
      const firstRun = startTurn(first.controller);
      await waitForTurnStart(first.runtime);
      first.runtime.emit({ type: 'completed' });
      await firstRun;
      // A hub restart: the continuation survives, and the vendor has forgotten the conversation.
      userMessageId = `user-message-${crypto.randomUUID()}`;
      assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
      const secondRig = harness({ resumeSucceeds: false });

      const running = startTurn(secondRig.controller, {
        observer: { onSession: (session) => announced.push(session) },
      });
      await waitForTurnStart(secondRig.runtime);
      secondRig.runtime.emit({ type: 'completed' });
      await running;

      const stored = turnPartOf((await readAssistantRow()).parts);
      expect({
        live: announced.map((entry) => entry.conversationReset),
        stored: stored.conversationReset,
      }).toEqual({ live: ['unavailable'], stored: 'unavailable' });
    });

    describe('the notice that a conversation could not be resumed', () => {
      /** Assistant rows by send, in order, so each turn's stored part can be read. */
      async function storedResetOf(messageId: string): Promise<string | undefined> {
        const row = await getDb()
          .selectFrom('messages')
          .select('parts')
          .where('id', '=', messageId)
          .executeTakeFirstOrThrow();
        return turnPartOf(JSON.parse(row.parts ?? '[]') as MessagePart[]).conversationReset;
      }

      async function storedConversation(): Promise<void> {
        const first = harness();
        const run = startTurn(first.controller);
        await waitForTurnStart(first.runtime);
        first.runtime.emit({ type: 'completed' });
        await run;
        userMessageId = `user-message-${crypto.randomUUID()}`;
        assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
      }

      it('is said on the turn that started the new conversation and on no later turn of the session', async () => {
        await storedConversation();
        const rig = harness({ resumeSucceeds: false });
        const announced: Array<Array<string | undefined>> = [];
        const sends: string[] = [];
        for (let send = 1; send <= 3; send += 1) {
          if (send > 1) {
            userMessageId = `user-message-${crypto.randomUUID()}`;
            assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
            rig.ids.push(userMessageId, assistantMessageId);
          }
          sends.push(assistantMessageId);
          const seen: Array<string | undefined> = [];
          announced.push(seen);
          const running = startTurn(rig.controller, {
            observer: { onSession: (session) => seen.push(session.conversationReset) },
          });
          await waitFor(() => rig.runtime.calls.turn.length === send, `turn ${send} to start`);
          rig.runtime.emit({ type: 'completed' });
          await running;
        }

        expect(
          {
            live: announced,
            stored: await Promise.all(sends.map((id) => storedResetOf(id))),
            opens: rig.runtime.calls.open.length,
          },
          'expected the notice on the first turn only, live and stored, on one session'
        ).toEqual({
          live: [['unavailable'], [undefined], [undefined]],
          stored: ['unavailable', undefined, undefined],
          opens: 1,
        });
      });

      it('survives a closed-session reopen that did resume, live and stored alike', async () => {
        await storedConversation();
        const announced: Array<{ sessionId: string; conversationReset?: string }> = [];
        const rig = harness({
          resumeSucceeds: (openNumber) => openNumber !== 1,
          turnFailure: closedOnce(),
        });

        const running = startTurn(rig.controller, {
          observer: { onSession: (session) => announced.push(session) },
        });
        await waitFor(
          () => rig.runtime.calls.turn.length === 2,
          'the turn on the reopened session'
        );
        rig.runtime.emit({ type: 'completed' });
        await running;

        expect(
          {
            live: announced.map((entry) => entry.conversationReset),
            stored: await storedResetOf(assistantMessageId),
          },
          'expected the reply, which has none of the earlier messages, to keep the unavailable notice'
        ).toEqual({ live: ['unavailable', 'unavailable'], stored: 'unavailable' });
      });
    });

    describe('for Claude, whose harness refuses a fallback resume', () => {
      beforeEach(async () => {
        await getDb()
          .updateTable('chats')
          .set({ runnerTargetId: 'claude' })
          .where('id', '=', chatId)
          .execute();
      });

      /** A first turn that completes, so the chat has a stored conversation to resume. */
      async function completedFirstTurn(rig: ReturnType<typeof harness>): Promise<void> {
        const first = startTurn(rig.controller);
        await waitForTurnStart(rig.runtime);
        rig.runtime.emit({ type: 'completed' });
        await first;
        userMessageId = `user-message-${crypto.randomUUID()}`;
        assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
        rig.ids.push(userMessageId, assistantMessageId);
      }

      it('resumes strictly when the connection dropped between sends', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        rig.runtime.dropConnection();
        await Promise.resolve();
        // A new controller over the same runtime, as the next request builds one.
        const next = harness({ refuseFallbackResume: true });
        const running = startTurn(next.controller);
        await waitForTurnStart(next.runtime);
        next.runtime.emit({ type: 'completed' });
        const result = await running;

        const open = next.runtime.calls.open[0];
        expect(
          { reason: result.reason, resumeRef: open?.resumeRef, resumeMode: open?.resumeMode },
          'expected a completed turn on a strict resume of native-session-1'
        ).toEqual({ reason: 'completed', resumeRef: 'native-session-1', resumeMode: 'strict' });
      });

      it('resumes strictly when a closed session is reopened inside the send', async () => {
        const rig = harness({ refuseFallbackResume: true, turnFailure: closedOnce() });

        const running = startTurn(rig.controller);
        await waitFor(
          () => rig.runtime.calls.turn.length === 2,
          'the turn on the reopened session'
        );
        rig.runtime.emit({ type: 'completed' });
        const result = await running;

        const modes = rig.runtime.calls.open.map((open) => open.resumeMode ?? 'none');
        expect(
          {
            reason: result.reason,
            opens: rig.runtime.calls.open.length,
            resumeRef: rig.runtime.calls.open[1]?.resumeRef,
            modes: modes.slice(1),
          },
          'expected one strict reopen of native-session-1 and a completed turn'
        ).toEqual({
          reason: 'completed',
          opens: 2,
          resumeRef: 'native-session-1',
          modes: ['strict'],
        });
      });

      it('opens a fresh conversation in the same send when the agent will not run turns on the stored one', async () => {
        const announced: Array<{ sessionId: string; conversationReset?: string }> = [];
        const rig = harness({
          refuseFallbackResume: true,
          turnFailure: refusedOnce('nonresumable'),
        });

        const running = startTurn(rig.controller, {
          observer: { onSession: (session) => announced.push(session) },
        });
        await waitFor(
          () => rig.runtime.calls.turn.length === 2,
          'the turn on the fresh conversation'
        );
        rig.runtime.emit({ type: 'completed' });
        const result = await running;

        const stored = turnPartOf((await readAssistantRow()).parts);
        expect(
          {
            reason: result.reason,
            reopenedWithoutResume: rig.runtime.calls.open[1]?.resumeRef === undefined,
            live: announced.map((entry) => entry.conversationReset),
            stored: stored.conversationReset,
            continuation: (await readContinuation(chatId, getDb()))?.runtimeSessionId,
          },
          'expected a completed turn on a fresh conversation, announced and stored as nonresumable'
        ).toEqual({
          reason: 'completed',
          reopenedWithoutResume: true,
          live: [undefined, 'nonresumable'],
          stored: 'nonresumable',
          continuation: 'session-2',
        });
      });

      /** The ids the next send of the same chat writes under. */
      function nextSendIds(rig?: ReturnType<typeof harness>): void {
        userMessageId = `user-message-${crypto.randomUUID()}`;
        assistantMessageId = `assistant-message-${crypto.randomUUID()}`;
        rig?.ids.push(userMessageId, assistantMessageId);
      }

      /** A turn the user stops, so the SDK may have had to kill the child. */
      async function stoppedTurn(rig: ReturnType<typeof harness>): Promise<void> {
        const running = startTurn(rig.controller);
        await waitFor(() => rig.runtime.calls.turn.length >= 2, 'the turn to reach the runtime');
        cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled');
        expect((await running).reason).toBe('cancelled-by-user');
        nextSendIds(rig);
      }

      /** The next request, on a runtime that has lost the earlier session. */
      async function sendOnNewRuntime(
        announced: Array<{ sessionId: string; conversationReset?: string }> = []
      ) {
        const next = harness({ refuseFallbackResume: true });
        const running = startTurn(next.controller, {
          observer: { onSession: (session) => announced.push(session) },
        });
        await waitFor(() => next.runtime.calls.turn.length === 1, 'the turn on the new runtime');
        next.runtime.emit({ type: 'completed' });
        return { next, result: await running };
      }

      it('opens a fresh conversation, saying so, when the connection dropped after a stopped turn', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        await stoppedTurn(rig);
        rig.runtime.dropConnection();
        await Promise.resolve();
        const announced: Array<{ sessionId: string; conversationReset?: string }> = [];

        const { next, result } = await sendOnNewRuntime(announced);

        const stored = turnPartOf((await readAssistantRow()).parts);
        expect(
          {
            reason: result.reason,
            resumeRef: next.runtime.calls.open[0]?.resumeRef,
            live: announced.map((entry) => entry.conversationReset),
            stored: stored.conversationReset,
          },
          'expected a fresh open, announced and stored as nonresumable, so the stopped turn is not continued'
        ).toEqual({
          reason: 'completed',
          resumeRef: undefined,
          live: ['nonresumable'],
          stored: 'nonresumable',
        });
      });

      it('opens a fresh conversation when the hub restarted after a stopped turn, reading the row from the store', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        const running = startTurn(rig.controller);
        await waitFor(() => rig.runtime.calls.turn.length >= 2, 'the turn to reach the runtime');
        // The hub dies mid-turn: the message is left generating and the boot sweep records why.
        await reconcileExternalTurns({ reason: 'hub-restarted', chatId }, getDb());
        rig.runtime.dropConnection();
        await running;
        nextSendIds();

        const { next } = await sendOnNewRuntime();

        expect(
          next.runtime.calls.open[0]?.resumeRef,
          'expected no resume reference after a hub restart mid-turn'
        ).toBeUndefined();
      });

      it('resumes the conversation when a later turn on the same session completed after a stop', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        await stoppedTurn(rig);
        // The SDK accepts a turn after a stop only when the interrupt ended the child cleanly.
        const second = startTurn(rig.controller);
        await waitFor(() => rig.runtime.calls.turn.length >= 3, 'the turn after the stop');
        rig.runtime.emit({ type: 'completed' });
        expect((await second).reason).toBe('completed');
        nextSendIds(rig);
        rig.runtime.dropConnection();
        await Promise.resolve();

        const { next } = await sendOnNewRuntime();

        const open = next.runtime.calls.open[0];
        expect(
          { resumeRef: open?.resumeRef, resumeMode: open?.resumeMode },
          'expected a strict resume once a completed turn proved the session was not killed'
        ).toEqual({ resumeRef: 'native-session-1', resumeMode: 'strict' });
      });

      it.each([
        ['claude-no-result', 'a process that ended without a result', undefined],
        ['claude-stream-broken', 'a stream that broke', undefined],
        ['adapter-stream', "the runtime's own timeout or overflow stop", undefined],
        ['claude-a-code-a-later-sdk-adds', 'a code nobody has seen', undefined],
        ['claude-error', 'an ordinary vendor error', 'native-session-1'],
        ['claude-error_max_turns', 'a vendor result that hit its turn limit', 'native-session-1'],
      ])('after %s (%s) resumes: %p', async (code, _label, expectedResume) => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        const failing = startTurn(rig.controller);
        await waitFor(() => rig.runtime.calls.turn.length >= 2, 'the turn to reach the runtime');
        rig.runtime.emit({ type: 'error', error: { code, message: 'the vendor failed' } });
        expect((await failing).reason).toBe('vendor-error');
        nextSendIds(rig);
        rig.runtime.dropConnection();
        await Promise.resolve();

        const { next } = await sendOnNewRuntime();

        expect(
          next.runtime.calls.open[0]?.resumeRef,
          `expected the open after ${code} to ${expectedResume ? 'resume' : 'start fresh'}`
        ).toBe(expectedResume);
      });

      it('resumes the conversation after a turn the vendor never accepted', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        // A deterministic refusal at start: nothing reached the vendor, so nothing was killed.
        let refused = false;
        const refusing = harness({
          refuseFallbackResume: true,
          turnFailure: () => {
            if (refused) return undefined;
            refused = true;
            return new RemoteError('INVALID_PARAMS', 'the prompt is too long', {
              kind: 'external_agent_turn_refused',
            });
          },
        });
        rig.runtime.dropConnection();
        await Promise.resolve();
        const failing = await startTurn(refusing.controller);
        expect(failing.reason).toBe('vendor-error');
        nextSendIds();
        refusing.runtime.dropConnection();
        await Promise.resolve();

        const { next } = await sendOnNewRuntime();

        expect(
          next.runtime.calls.open[0]?.resumeRef,
          'expected the open after a refused start to resume native-session-1'
        ).toBe('native-session-1');
      });

      it('fails one send for a gone conversation, then opens fresh even after the runtime restarts', async () => {
        const rig = harness({ refuseFallbackResume: true });
        await completedFirstTurn(rig);
        rig.runtime.dropConnection();
        await Promise.resolve();
        // The strict resume opens lazily; the first turn reveals the conversation is gone.
        const lost = harness({ refuseFallbackResume: true });
        const failing = startTurn(lost.controller);
        await waitFor(() => lost.runtime.calls.turn.length === 1, 'the turn on the strict resume');
        lost.runtime.emit({
          type: 'error',
          error: { code: 'claude-no-result', message: 'No conversation found' },
        });
        expect((await failing).reason).toBe('vendor-error');
        nextSendIds();
        lost.runtime.dropConnection();
        await Promise.resolve();

        const announced: Array<{ sessionId: string; conversationReset?: string }> = [];
        const { next, result } = await sendOnNewRuntime(announced);

        expect(
          {
            strictOpens: lost.runtime.calls.open.map((open) => open.resumeMode),
            reason: result.reason,
            resumeRef: next.runtime.calls.open[0]?.resumeRef,
            live: announced.map((entry) => entry.conversationReset),
          },
          'expected exactly one strict resume to fail and the next send to open fresh with the notice'
        ).toEqual({
          strictOpens: ['strict'],
          reason: 'completed',
          resumeRef: undefined,
          live: ['nonresumable'],
        });
      });

      it('shows the refusal card, without a fresh open, when the strict reopen is refused for another reason', async () => {
        let opens = 0;
        const rig = harness({
          refuseFallbackResume: true,
          turnFailure: closedOnce(),
          openFailure: () => {
            opens += 1;
            if (opens === 1) return undefined;
            return new RemoteError('UNAVAILABLE', 'signed out', {
              kind: 'external_agent_signed_out',
            });
          },
        });

        const result = await startTurn(rig.controller);
        const part = turnPartOf((await readAssistantRow()).parts);

        expect(
          {
            reason: result.reason,
            opens,
            unavailable: part.unavailableReason,
            reset: part.conversationReset,
          },
          'expected the signed-out card after one strict reopen and no fresh conversation'
        ).toEqual({
          reason: 'vendor-error',
          opens: 2,
          unavailable: 'signed-out',
          reset: undefined,
        });
      });
    });

    it('opens at most three sessions for one message, however many capacity retries each open needs', async () => {
      const script = [
        sessionRefusal('closed'),
        sessionRefusal('nonresumable'),
        sessionRefusal('closed'),
      ];
      let opens = 0;
      const capacity = new RemoteError('UNAVAILABLE', 'External-agent session capacity is 4', {
        kind: 'external_agent_capacity',
      });
      const { runtime, controller } = harness({
        capacityRetryMs: 1_000,
        turnFailure: () => script.shift(),
        // The first open of each reopen finds the runtime at its cap once, then gets in.
        openFailure: () => {
          opens += 1;
          return opens === 2 || opens === 4 ? capacity : undefined;
        },
      });

      const result = await startTurn(controller);

      expect(
        {
          reason: result.reason,
          sessionsThatTookTheTurn: runtime.calls.turn.length,
          openRequests: runtime.calls.open.length,
          clientMessageIds: new Set(runtime.calls.turn.map((call) => call.clientMessageId)).size,
        },
        'expected three sessions (one open each) and two capacity retries for one clientMessageId'
      ).toEqual({
        reason: 'session-lost',
        sessionsThatTookTheTurn: 3,
        openRequests: 5,
        clientMessageIds: 1,
      });
    });

    it('ends the turn session-lost on a third refusal, after one reopen per reason', async () => {
      const script = [
        sessionRefusal('closed'),
        sessionRefusal('nonresumable'),
        sessionRefusal('closed'),
      ];
      const { runtime, controller } = harness({ turnFailure: () => script.shift() });

      const result = await startTurn(controller);

      expect(
        {
          reason: result.reason,
          opens: runtime.calls.open.length,
          turns: runtime.calls.turn.length,
        },
        'expected closed then nonresumable to be replaced once each and a third refusal to end the turn'
      ).toEqual({ reason: 'session-lost', opens: 3, turns: 3 });
    });

    it('ends in the consent refusal card, opening nothing, when consent was withdrawn under the session', async () => {
      let opens = 0;
      const { runtime, controller } = harness({
        turnFailure: closedOnce(),
        openFailure: () => {
          opens += 1;
          if (opens === 1) return undefined;
          return new RuntimeConsentDeniedError('External agents were not granted.', {
            capability: 'externalAgents',
            method: 'external-agent.open',
            slot: 'externalAgents',
          });
        },
      });

      const result = await startTurn(controller);
      const part = turnPartOf((await readAssistantRow()).parts);

      expect(
        {
          reason: result.reason,
          opens,
          turns: runtime.calls.turn.length,
          unavailable: part.unavailableReason,
        },
        'expected consent-revoked, the runtime-denied card and no session opened after the denial'
      ).toEqual({ reason: 'consent-revoked', opens: 2, turns: 1, unavailable: 'runtime-denied' });
    });

    it('keeps the terminal reason of a vendor that dies mid-turn', async () => {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      runtime.emit({
        type: 'error',
        error: { code: 'adapter-stream', message: 'the app-server exited' },
      });
      const result = await running;

      expect(
        {
          reason: result.reason,
          opens: runtime.calls.open.length,
          turns: runtime.calls.turn.length,
        },
        'expected a mid-turn death to stay vendor-error with no reopen'
      ).toEqual({ reason: 'vendor-error', opens: 1, turns: 1 });
    });
  });

  it('records an accepted approval without waiting for the vendor to echo it', async () => {
    const { runtime, controller, approvals } = harness();
    const running = startTurn(controller);
    await waitForTurnStart(runtime);

    runtime.emit({
      type: 'approval_requested',
      request: {
        requestId: 'req-1',
        kind: 'command',
        title: 'Run the migration',
        options: [{ id: 'approve', isDestructive: false }],
        expiresAtMs: Date.now() + 60_000,
      },
    });
    await waitFor(() => approvals.pendingCount(chatId) === 1, 'the approval to reach the registry');
    await controller.answerApproval({ userId, chatId, requestId: 'req-1', optionId: 'approve' });

    // No `approval_resolved`: the echo is optional, and a transcript that
    // recorded this card as expired would contradict the authorization the
    // vendor was actually sent.
    runtime.emit({ type: 'completed' });
    await running;

    const approval = (await readAssistantRow()).parts.find(
      (part): part is ExternalApprovalPart => part.type === 'external_approval'
    );
    expect(approval).toMatchObject({ decision: 'approve', decisionSource: 'user' });
  });

  it('keeps the vendor session handle out of the observer feed', async () => {
    const { runtime, controller } = harness();
    const events: string[] = [];
    const sessionIds: string[] = [];
    const running = controller.start(
      {
        userId,
        chatId,
        prompt: 'refactor the parser',
        configuration: CONFIGURATION,
        canonicalWorkspacePath: '/work/repo',
        vendorAccountFingerprint: 'account-a',
        credentialHomeFingerprint: 'sha256:home-a',
        observer: {
          onSession: (session) => void sessionIds.push(session.sessionId),
          onEvent: (event) => void events.push(event.type),
        },
      },
      getDb()
    );
    await waitForTurnStart(runtime);

    runtime.emit({ type: 'session_started', sessionId: 'native-session-1', resumed: false });
    runtime.emit({ type: 'text_delta', text: 'hello' });
    runtime.emit({ type: 'completed' });
    await running;

    // The hub-minted id, and only that: `session_started` carries the vendor's
    // resumable handle, which no client may address.
    expect(sessionIds).toEqual(['session-1']);
    expect(events).toEqual(['text_delta', 'completed']);
  });

  describe('native review', () => {
    const REVIEW_CAPABILITIES = {
      ...NO_EXTERNAL_AGENT_CAPABILITIES,
      structuredStreaming: true,
      cancellation: true,
      steering: true,
      nativeReview: true,
    };

    function startReview(
      controller: ReturnType<typeof harness>['controller']
    ): Promise<ExternalTurnResult> {
      return controller.start(
        {
          userId,
          chatId,
          prompt: 'Review my uncommitted changes.',
          configuration: CONFIGURATION,
          canonicalWorkspacePath: '/work/repo',
          vendorAccountFingerprint: 'account-a',
          credentialHomeFingerprint: 'sha256:home-a',
          review: { target: { type: 'uncommittedChanges' } },
        },
        getDb()
      );
    }

    it('never reopens a closed session for a review, which is an explicit action', async () => {
      const { runtime, controller } = harness({
        capabilities: REVIEW_CAPABILITIES,
        reviewFailure: () => sessionRefusal('closed'),
      });

      const result = await startReview(controller);

      expect(
        {
          reason: result.reason,
          opens: runtime.calls.open.length,
          reviews: runtime.calls.startReview.length,
        },
        'expected a refused review to end session-lost after one open and one review call'
      ).toEqual({ reason: 'session-lost', opens: 1, reviews: 1 });
    });

    it('reports a review whose connection closed before it was sent as a disconnect', async () => {
      const { runtime, sessions: base, approvals, commandCatalog } = await realHarness();
      const sessions: typeof base = {
        ...base,
        async ensureSession(input) {
          const handle = await base.ensureSession(input);
          await runtime.close();
          return handle;
        },
      };
      const ids = [userMessageId, assistantMessageId];
      const controller = createExternalTurnController({
        sessions,
        approvals,
        commandCatalog,
        newId: () => ids.shift() ?? `id-${crypto.randomUUID()}`,
      });
      try {
        const result = await startReview(controller);
        expect(runtime.calls.startReview).toEqual([]);
        expect(
          result.reason,
          `expected terminal reason: runtime-disconnected | received: ${result.reason}`
        ).toBe('runtime-disconnected');
      } finally {
        await runtime.close();
      }
    });

    it('reconciles an unanswered review deadline through the same-session receipt', async () => {
      let lostReply = true;
      function reviewDeadline(): Error | undefined {
        if (!lostReply) return undefined;
        lostReply = false;
        return new ToolExecutionTimedOutError('Review acknowledgement timed out.', {
          cause: new RuntimeRequestNoReplyError(
            new RemoteError('TIMEOUT', 'Review acknowledgement timed out.'),
            'deadline'
          ),
        });
      }
      const clock = createFakeBackoffClock({ auto: true });
      const { runtime, controller } = harness({
        capabilities: REVIEW_CAPABILITIES,
        reviewFailure: reviewDeadline,
        sleep: clock.sleep,
      });
      const running = startReview(controller);
      await waitFor(() => runtime.calls.startReview.length === 2, 'the review receipt replay');
      expect(runtime.calls.startReview[1]).toEqual(runtime.calls.startReview[0]);
      runtime.emit({ type: 'completed' });
      expect((await running).reason).toBe('completed');
      expect(runtime.calls.close).toEqual([]);
      expect(runtime.calls.cancel).toEqual([]);
      expect(clock.waits).toHaveLength(1);
    });

    for (const dispatch of [undefined, 'not-submitted'] as const) {
      it(`settles deterministic review refusal once and keeps the session usable (${dispatch ?? 'no dispatch'})`, async () => {
        let refuse = true;
        const { runtime, controller, sessions } = harness({
          capabilities: REVIEW_CAPABILITIES,
          reviewFailure: () =>
            refuse
              ? new RemoteError('INTERNAL', 'Review target is unsupported.', {
                  kind: 'external_agent_turn_refused',
                  ...(dispatch ? { dispatch } : {}),
                })
              : undefined,
        });
        const result = await startReview(controller);
        expect(result.reason).toBe('vendor-error');
        expect(result.error).toEqual({
          code: 'review-start',
          message: 'Review target is unsupported.',
        });
        expect(runtime.calls.startReview).toHaveLength(1);
        expect(runtime.calls.turn).toEqual([]);
        expect(runtime.calls.close).toEqual([]);
        expect(runtime.calls.cancel).toEqual([]);
        expect(sessions.liveSessionCount()).toBe(1);
        expect(await readContinuation(chatId, getDb())).toBeDefined();
        expect((await readAssistantRow()).generating).toBe(false);
        expect(turnPartOf((await readAssistantRow()).parts).terminalReason).toBe('vendor-error');

        refuse = false;
        const next = startReview(controller);
        await waitFor(() => runtime.calls.startReview.length === 2, 'the next valid review');
        runtime.emit({ type: 'completed' });
        expect((await next).reason).toBe('completed');
        expect(runtime.calls.open).toHaveLength(1);
        expect(runtime.calls.close).toEqual([]);
        expect(runtime.calls.startReview[1]?.sessionId).toBe(result.sessionId);
      });
    }

    for (const [label, code, details, expected] of [
      [
        'Busy',
        'INTERNAL',
        { kind: 'external_agent_busy', dispatch: 'not-submitted' },
        'vendor-error',
      ],
      [
        'Accepted',
        'INTERNAL',
        { kind: 'external_agent_vendor', dispatch: 'accepted', cleanupRequired: true },
        'vendor-error',
      ],
      [
        'AcceptanceUnknown',
        'UNAVAILABLE',
        {
          kind: 'external_agent_link_lost',
          dispatch: 'acceptance-unknown',
          cleanupRequired: true,
          cleanup: 'unconfirmed',
        },
        'acceptance-unknown',
      ],
      [
        'contradictory cleanup refusal',
        'INTERNAL',
        { kind: 'external_agent_turn_refused', dispatch: 'not-submitted', cleanupRequired: true },
        'acceptance-unknown',
      ],
      [
        'malformed cleanup refusal',
        'INTERNAL',
        { kind: 'external_agent_turn_refused', cleanupRequired: 'true' },
        'acceptance-unknown',
      ],
      [
        'normalized timeout uncertainty',
        'TIMEOUT',
        { kind: 'external_agent_failure', dispatch: 'acceptance-unknown' },
        'acceptance-unknown',
      ],
      [
        'normalized cancellation uncertainty',
        'CANCELLED',
        { kind: 'external_agent_failure', dispatch: 'acceptance-unknown' },
        'acceptance-unknown',
      ],
    ] as const) {
      it(`preserves ${label} on a refused review start without retrying or reaping`, async () => {
        const error = new RemoteError(code, `Review failed: ${label}.`, details);
        function refuseReview(): Error {
          return error;
        }
        const { runtime, controller, sessions } = await realHarness({
          reviewFailure: refuseReview,
        });
        try {
          const result = await startReview(controller);
          expect(result.reason).toBe(expected);
          expect(result.error).toEqual({
            code: 'review-start',
            message: `Review failed: ${label}.`,
          });
          expect(runtime.calls.startReview).toHaveLength(1);
          expect(runtime.calls.turn).toEqual([]);
          expect(runtime.calls.cancel).toEqual([]);
          expect(runtime.calls.close).toEqual([]);
          expect(sessions.liveSessionCount()).toBe(1);
          const stored = await readAssistantRow();
          expect(stored.generating).toBe(false);
          expect(turnPartOf(stored.parts).terminalReason).toBe(expected);
        } finally {
          await runtime.close();
        }
      });
    }

    it('runs the review as an ordinary turn, on the same session and transcript', async () => {
      const { runtime, controller } = harness({ capabilities: REVIEW_CAPABILITIES });
      const running = startReview(controller);
      await waitFor(
        () => runtime.calls.startReview.length === 1,
        'the review to reach the runtime'
      );

      // The review replaces the vendor call, not the orchestration: no
      // `external-agent.turn` is sent, and the prompt is a caption rather than
      // input the vendor was handed.
      expect(runtime.calls.turn).toHaveLength(0);
      expect(runtime.calls.startReview[0]).toMatchObject({
        sessionId: 'session-1',
        clientMessageId: userMessageId,
        target: { type: 'uncommittedChanges' },
      });

      runtime.emit({
        type: 'activity_started',
        callId: 'item-review-in',
        activity: { name: 'enteredReviewMode', kind: 'review', title: 'uncommitted changes' },
      });
      runtime.emit({ type: 'text_delta', text: 'P1: the retry loop never exits.' });
      runtime.emit({ type: 'completed' });

      const result = await running;
      expect(result.reason).toBe('completed');
      const stored = await readAssistantRow();
      expect(stored.text).toContain('P1: the retry loop never exits.');
      expect(turnPartOf(stored.parts)).toMatchObject({
        status: 'terminal',
        nativeTurnId: 'native-turn-1',
      });
    });

    it('refuses to steer a review, before anything durable is written', async () => {
      const { runtime, controller } = harness({ capabilities: REVIEW_CAPABILITIES });
      const running = startReview(controller);
      await waitFor(
        () => runtime.calls.startReview.length === 1,
        'the review to reach the runtime'
      );

      const outcome = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'also check the tests',
      });

      // The session supports steering in general; this turn does not, which is
      // exactly what `turn-not-steerable` is for.
      expect(outcome).toEqual({
        accepted: false,
        reasonCode: 'turn-not-steerable',
        recorded: false,
      });
      expect(runtime.calls.steer).toHaveLength(0);
      const parts = (await readAssistantRow()).parts;
      expect(parts.some((part) => part.type === 'external_steer')).toBe(false);

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('fails the turn when the vendor ran the review on another thread', async () => {
      // Inline delivery is documented to answer with the session's own thread.
      // A different one means the events are arriving somewhere the hub is not
      // listening, so the turn ends rather than appearing to run forever.
      const { runtime, controller } = harness({
        capabilities: REVIEW_CAPABILITIES,
        reviewThreadId: 'some-other-thread',
      });

      const result = await startReview(controller);
      expect(result.reason).toBe('vendor-error');
      expect(result.error?.code).toBe('review-start');
      expect(result.error?.message).toContain('some-other-thread');
      expect(runtime.calls.startReview).toHaveLength(1);
      // The turn is refused here but already accepted over there, and the hub
      // never records its id — so nothing else would ever stop it, and the
      // session would stay busy for a turn nobody can see.
      expect(runtime.calls.cancel).toContainEqual({
        sessionId: 'session-1',
        nativeTurnId: 'native-turn-1',
      });
    });

    it('refuses a review on a session whose adapter reported no nativeReview', async () => {
      // The session's own answer, not the cached descriptor the caller
      // preflighted against: an old runtime paired with a new hub says here
      // what it can actually do.
      const { controller } = harness();

      await expect(startReview(controller)).rejects.toThrow(/cannot review the working tree/);
    });
  });

  describe('steer', () => {
    it('persists the steered text before the vendor call resolves', async () => {
      const held = Promise.withResolvers<ExternalAgentSteerResult>();
      const { runtime, controller } = harness({ steerResult: () => held.promise });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'actually use the existing helper',
      });
      await waitFor(() => runtime.calls.steer.length === 1, 'the steer to reach the runtime');

      // The vendor call is still open, but the durable record already exists —
      // a lost acknowledgement must not erase what the user said.
      const midFlight = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      expect(midFlight).toMatchObject({
        text: 'actually use the existing helper',
        status: 'accepted',
      });

      held.resolve({ accepted: true });
      await expect(steering).resolves.toEqual({ accepted: true });

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('holds a vendor event behind a steer that has not been reported yet', async () => {
      const held = Promise.withResolvers<ExternalAgentSteerResult>();
      const { runtime, controller } = harness({ steerResult: () => held.promise });
      const log: string[] = [];
      const running = controller.start(
        {
          userId,
          chatId,
          prompt: 'refactor the parser',
          configuration: CONFIGURATION,
          canonicalWorkspacePath: '/work/repo',
          vendorAccountFingerprint: 'account-a',
          credentialHomeFingerprint: 'sha256:home-a',
          observer: {
            onEvent: (event) => void log.push(event.type),
            onSteer: (steer) => void log.push(`steer:${steer.status}`),
          },
        },
        getDb()
      );
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'switch approach',
      });
      await waitFor(() => runtime.calls.steer.length === 1, 'the steer to reach the runtime');

      // Durably recorded after the steer — `transcript.parts` already has the
      // steer ahead of it — but the steer's own outcome has not been reported
      // to the observer yet. A live listener must not see this before it.
      runtime.emit({ type: 'text_delta', text: 'still working' });
      expect(log).toEqual([]);

      held.resolve({ accepted: true });
      await steering;

      expect(log).toEqual(['steer:accepted', 'text_delta']);

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('corrects the durable record in place when Codex refuses the turn', async () => {
      const { runtime, controller } = harness({
        steerResult: () => ({ accepted: false, reasonCode: 'turn-not-steerable' }),
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'switch to plan mode',
      });
      expect(result).toEqual({ accepted: false, reasonCode: 'turn-not-steerable', recorded: true });

      const part = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      expect(part).toMatchObject({
        text: 'switch to plan mode',
        status: 'rejected',
        reasonCode: 'turn-not-steerable',
      });

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('records a steer that ends the turn over its budget as rejected, live and stored', async () => {
      const { runtime, controller } = harness();
      const reported: unknown[] = [];
      const running = startTurn(controller, {
        observer: { onSteer: (steer) => void reported.push(steer) },
      });
      await waitForTurnStart(runtime);

      const text = 'x'.repeat(EXTERNAL_TURN_PAYLOAD_MAX_BYTES + 1);
      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text,
      });
      expect((await running).reason).toBe('limit-exceeded');

      expect(result).toEqual({
        accepted: false,
        reasonCode: 'turn-already-completed',
        recorded: true,
      });
      expect(runtime.calls.steer, 'expected the vendor to receive no steer').toHaveLength(0);
      const { status, reasonCode } = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      expect(
        { status, reasonCode },
        `(stored steer): expected status: rejected | received: ${status}`
      ).toEqual({ status: 'rejected', reasonCode: 'turn-already-completed' });
      expect(reported).toEqual([
        {
          clientMessageId: 'steer-1',
          text,
          status: 'rejected',
          reasonCode: 'turn-already-completed',
        },
      ]);
    });

    it('shares an in-flight clientMessageId and calls the runtime once', async () => {
      const held = Promise.withResolvers<ExternalAgentSteerResult>();
      const { runtime, controller } = harness({ steerResult: () => held.promise });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const input = { userId, chatId, clientMessageId: 'steer-1', text: 'once' };
      const first = controller.steer(input);
      await waitFor(() => runtime.calls.steer.length === 1, 'the first steer to reach the runtime');
      const second = controller.steer(input);
      held.resolve({ accepted: true });

      expect(await first).toEqual({ accepted: true });
      expect(await second).toEqual({ accepted: true });
      expect(runtime.calls.steer).toHaveLength(1);

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('refuses a reused clientMessageId whose text no longer matches', async () => {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const first = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'first draft',
      });
      expect(first).toEqual({ accepted: true });

      const second = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'edited draft',
      });
      expect(second).toEqual({ accepted: false, reasonCode: 'id-reused', recorded: false });

      // The edit never reached the runtime, and the durable record still
      // shows only the original text — the second call must not have
      // recorded a duplicate part for it either.
      expect(runtime.calls.steer).toHaveLength(1);
      const part = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      expect(part).toMatchObject({ text: 'first draft', status: 'accepted' });

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('answers a failed attempt as delivery unknown and never dispatches its id twice', async () => {
      const { runtime, controller } = harness({
        steerFailure: () => new Error('runtime unreachable'),
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      // A throw is reported as the value received, so a red run shows the
      // failure leaking out of `steer` instead of an incidental rejection.
      const attempt = () =>
        controller
          .steer({ userId, chatId, clientMessageId: 'steer-1', text: 'once' })
          .catch((error: unknown) => ({ threw: String(error) }));
      expect(await attempt()).toEqual({ accepted: false, deliveryUnknown: true });
      expect(await attempt()).toEqual({ accepted: false, deliveryUnknown: true });

      expect(runtime.calls.steer).toHaveLength(1);
      const parts = (await readAssistantRow()).parts.filter(
        (part): part is ExternalSteerPart =>
          part.type === 'external_steer' && part.clientMessageId === 'steer-1'
      );
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ text: 'once', status: 'delivery-unknown' });
      expect(parts[0]?.reasonCode).toBeUndefined();

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('answers a steer the runtime never received with a rejection and dispatches a new id', async () => {
      const notReceived = new RuntimeRequestNotSentError('external-agent.steer', undefined);
      const attempts = [() => Promise.reject(notReceived)];
      const { runtime, controller } = harness({
        steerResult: () => attempts.shift()?.() ?? Promise.resolve({ accepted: true as const }),
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      // A throw is reported as the value received, so a red run shows the
      // dispatch failure leaking out rather than an incidental rejection.
      const first = await controller
        .steer({ userId, chatId, clientMessageId: 'steer-1', text: 'switch approach' })
        .catch((error: unknown) => ({ threw: String(error) }));
      expect(first).toEqual({ accepted: false, reasonCode: 'turn-not-steerable', recorded: true });
      expectSteerNotAccepted(steerPartOf((await readAssistantRow()).parts, 'steer-1'));

      const second = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-2',
        text: 'switch approach',
      });
      expect(second).toEqual({ accepted: true });
      expect(runtime.calls.steer.map((call) => call.clientMessageId)).toEqual([
        'steer-1',
        'steer-2',
      ]);

      runtime.emit({ type: 'completed' });
      await running;
      const parts = (await readAssistantRow()).parts;
      expect(steerPartOf(parts, 'steer-1').status).toBe('rejected');
      expect(steerPartOf(parts, 'steer-2').status).toBe('accepted');
    });

    it('answers a steer the runtime reports as not submitted with a rejection and tells the observer', async () => {
      const notSubmitted = new RemoteError('UNAVAILABLE', 'vendor link down', {
        dispatch: 'not-submitted',
      });
      const notifications: unknown[] = [];
      const { runtime, controller } = harness({ steerResult: () => Promise.reject(notSubmitted) });
      const running = startTurn(controller, {
        observer: { onSteer: (steer) => void notifications.push(steer) },
      });
      await waitForTurnStart(runtime);

      const first = await controller
        .steer({ userId, chatId, clientMessageId: 'steer-1', text: 'switch approach' })
        .catch((error: unknown) => ({ threw: String(error) }));

      expect(first).toEqual({ accepted: false, reasonCode: 'turn-not-steerable', recorded: true });
      expect(notifications).toEqual([
        {
          clientMessageId: 'steer-1',
          text: 'switch approach',
          status: 'rejected',
          reasonCode: 'turn-not-steerable',
        },
      ]);
      expectSteerNotAccepted(steerPartOf((await readAssistantRow()).parts, 'steer-1'));

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('records a steer whose runtime answer leaves delivery unknown, tells the observer, and replays it for the same id', async () => {
      const unknown = new RemoteError('INTERNAL', 'vendor may have taken it', {
        dispatch: 'acceptance-unknown',
      });
      const notifications: unknown[] = [];
      const { runtime, controller } = harness({ steerResult: () => Promise.reject(unknown) });
      const running = startTurn(controller, {
        observer: { onSteer: (steer) => void notifications.push(steer) },
      });
      await waitForTurnStart(runtime);

      const input = { userId, chatId, clientMessageId: 'steer-1', text: 'switch approach' };
      const answer = () =>
        controller.steer(input).catch((error: unknown) => ({ threw: String(error) }));
      expect(await answer()).toEqual({ accepted: false, deliveryUnknown: true });
      expect(await answer()).toEqual({ accepted: false, deliveryUnknown: true });
      expect(runtime.calls.steer).toHaveLength(1);

      // Once, and with the resolved status the live listener renders: the same
      // update the not-submitted rejection sends.
      expect(notifications).toEqual([
        { clientMessageId: 'steer-1', text: 'switch approach', status: 'delivery-unknown' },
      ]);
      expect(steerPartOf((await readAssistantRow()).parts, 'steer-1').status).toBe(
        'delivery-unknown'
      );

      runtime.emit({ type: 'completed' });
      await running;
      // The turn's final write must not turn the uncertainty back into a delivery.
      expect(steerPartOf((await readAssistantRow()).parts, 'steer-1').status).toBe(
        'delivery-unknown'
      );
    });

    it('keeps a steer id that was never dispatched distinct from one whose delivery is unknown', async () => {
      const unknown = new Error('connection closed under the call');
      const attempts = [() => Promise.reject(unknown)];
      const { runtime, controller } = harness({
        steerResult: () => attempts.shift()?.() ?? Promise.resolve({ accepted: true as const }),
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const first = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'switch approach',
      });
      // The user's explicit "send again": a fresh id, never a silent redispatch.
      const second = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-2',
        text: 'switch approach',
      });

      expect(first).toEqual({ accepted: false, deliveryUnknown: true });
      expect(second).toEqual({ accepted: true });
      expect(runtime.calls.steer.map((call) => call.clientMessageId)).toEqual([
        'steer-1',
        'steer-2',
      ]);

      runtime.emit({ type: 'completed' });
      await running;
      const parts = (await readAssistantRow()).parts;
      expect(steerPartOf(parts, 'steer-1').status).toBe('delivery-unknown');
      expect(steerPartOf(parts, 'steer-2').status).toBe('accepted');
    });

    it('persists a rejected steer before terminal finalization', async () => {
      const held = Promise.withResolvers<ExternalAgentSteerResult>();
      const { runtime, controller } = harness({ steerResult: () => held.promise });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'switch to plan mode',
      });
      await waitFor(() => runtime.calls.steer.length === 1, 'the steer to reach the runtime');
      runtime.emit({ type: 'completed' });
      held.resolve({ accepted: false, reasonCode: 'turn-not-steerable' });

      await expect(steering).resolves.toEqual({
        accepted: false,
        reasonCode: 'turn-not-steerable',
        recorded: true,
      });
      await running;
      expect(steerPartOf((await readAssistantRow()).parts, 'steer-1')).toMatchObject({
        status: 'rejected',
        reasonCode: 'turn-not-steerable',
      });
    });

    it('refuses with turn-already-completed when no turn is running', async () => {
      const { runtime, controller } = harness();

      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'hello?',
      });

      expect(result).toEqual({
        accepted: false,
        reasonCode: 'turn-already-completed',
        recorded: false,
      });
      expect(runtime.calls.steer).toHaveLength(0);
    });

    it('refuses a steer from a user who did not start the turn, indistinguishably from no turn', async () => {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      const other = await insertTestUser();

      const result = await controller.steer({
        userId: other.id,
        chatId,
        clientMessageId: 'steer-1',
        text: 'hijacked',
      });

      expect(result).toEqual({
        accepted: false,
        reasonCode: 'turn-already-completed',
        recorded: false,
      });
      expect(runtime.calls.steer).toHaveLength(0);

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('refuses to write after the turn has already ended', async () => {
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);
      runtime.emit({ type: 'completed' });
      await running;
      const finishedParts = (await readAssistantRow()).parts;

      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'too late',
      });

      expect(result).toEqual({
        accepted: false,
        reasonCode: 'turn-already-completed',
        recorded: false,
      });
      expect(runtime.calls.steer).toHaveLength(0);
      expect((await readAssistantRow()).parts).toEqual(finishedParts);
    });

    it('refuses with not-supported when the session capabilities never claimed steering', async () => {
      const { runtime, controller } = harness({
        capabilities: {
          ...NO_EXTERNAL_AGENT_CAPABILITIES,
          structuredStreaming: true,
          interactiveApprovals: true,
          cancellation: true,
          resume: true,
        },
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'hello?',
      });

      expect(result).toEqual({ accepted: false, reasonCode: 'not-supported', recorded: true });
      expect(runtime.calls.steer).toHaveLength(0);
      const part = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      expect(part.status).toBe('rejected');

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('maps a session the runtime no longer has to session-lost', async () => {
      const { runtime, controller } = harness({
        steerFailure: () => Object.assign(new Error('session gone'), { name: 'ToolArgumentError' }),
      });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const result = await controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'hello?',
      });

      expect(result).toEqual({ accepted: false, reasonCode: 'session-lost', recorded: true });

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('keeps a steer whose required checkpoint failed undispatched and not accepted', async () => {
      const databaseFailure = new Error('steer checkpoint database failure');
      gateSteerCheckpoint({ fail: databaseFailure });
      const notifications: unknown[] = [];
      const { runtime, controller } = harness();
      const running = startTurn(controller, {
        observer: { onSteer: (steer) => void notifications.push(steer) },
      });
      await waitForTurnStart(runtime);

      const input = { userId, chatId, clientMessageId: 'steer-1', text: 'switch to plan mode' };
      await expect(controller.steer(input)).rejects.toBe(databaseFailure);
      await expect(controller.steer(input)).rejects.toBe(databaseFailure);
      expect(runtime.calls.steer).toHaveLength(0);
      expect(notifications).toHaveLength(0);

      runtime.emit({ type: 'completed' });
      await running;

      const part = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      if (part.status === 'accepted') {
        throw new Error(`expected steer status: not accepted | received: ${part.status}`);
      }
      expect(part).toMatchObject({ status: 'rejected', reasonCode: 'turn-not-steerable' });
    });

    it('does not let a concurrent steer persist a failed steer as accepted', async () => {
      const databaseFailure = new Error('steer checkpoint database failure');
      gateSteerCheckpoint({ fail: databaseFailure });
      const { runtime, controller } = harness();
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const first = controller
        .steer({ userId, chatId, clientMessageId: 'steer-1', text: 'first' })
        .then(
          () => undefined,
          (error: unknown) => error
        );
      const second = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-2',
        text: 'second',
      });
      expect(await first).toBe(databaseFailure);
      expect(await second).toEqual({ accepted: true });

      // Before any later checkpoint or the finalization: what a reload or a
      // crash right now would show.
      const durable = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      if (durable.status === 'accepted') {
        throw new Error(`expected durable steer-1 status: rejected | received: ${durable.status}`);
      }
      expect(runtime.calls.steer.map((call) => call.clientMessageId)).toEqual(['steer-2']);

      runtime.emit({ type: 'completed' });
      await running;
    });

    it('does not dispatch a steer whose required checkpoint resolves after a cancel', async () => {
      const gate = gateSteerCheckpoint({ hold: true });
      const notifications: unknown[] = [];
      const { runtime, controller } = harness({ steerTerminationGraceMs: 20 });
      const running = startTurn(controller, {
        observer: { onSteer: (steer) => void notifications.push(steer) },
      });
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'too late',
      });
      await gate.reached;
      expect(runtime.calls.steer).toHaveLength(0);

      // The fake clock starts with the cancel, so the 20 ms steer grace it arms is measured from 0.
      installFakeClock();
      const isTurnSettled = trackSettled(running);
      expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);
      await waitFor(() => runtime.calls.cancel.length === 1, 'the cancel to reach the runtime');
      // The held checkpoint outlives the grace: one tick short of it, at it, and well past it,
      // the steer has not been dispatched.
      await advanceClock(19);
      expect(isTurnSettled()).toBe(false);
      expect(runtime.calls.steer).toHaveLength(0);
      await advanceClock(1);
      expect(runtime.calls.steer).toHaveLength(0);
      await advanceClock(40);
      expect(runtime.calls.steer).toHaveLength(0);

      gate.release();
      const outcome = await steering;
      const result = await running;

      const dispatched = runtime.calls.steer.length;
      if (dispatched !== 0) {
        throw new Error(`expected runtime steer calls after cancel: 0 | received: ${dispatched}`);
      }
      expect(outcome).toEqual({
        accepted: false,
        reasonCode: 'turn-already-completed',
        recorded: true,
      });
      expect(notifications).toEqual([
        {
          clientMessageId: 'steer-1',
          text: 'too late',
          status: 'rejected',
          reasonCode: 'turn-already-completed',
        },
      ]);
      expect(result.reason).toBe('cancelled-by-user');
      const stored = await readAssistantRow();
      expect(steerPartOf(stored.parts, 'steer-1')).toMatchObject({
        status: 'rejected',
        reasonCode: 'turn-already-completed',
      });
      expect(turnPartOf(stored.parts).terminalReason).toBe('cancelled-by-user');
    });

    it('keeps a steer undispatched and not accepted when its held checkpoint fails after a cancel', async () => {
      const databaseFailure = new Error('steer checkpoint database failure after cancel');
      const gate = gateSteerCheckpoint({ hold: true, thenFail: databaseFailure });
      const { runtime, controller } = harness({ steerTerminationGraceMs: 20 });
      const running = startTurn(controller);
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'too late',
      });
      const outcome = steering.then(
        () => undefined,
        (error: unknown) => error
      );
      await gate.reached;
      // The fake clock starts with the cancel, so the 20 ms steer grace it arms is measured from 0.
      installFakeClock();
      expect(cancelActiveTurn(assistantMessageId, userId, chatId, 'user_cancelled')).toBe(true);
      await waitFor(() => runtime.calls.cancel.length === 1, 'the cancel to reach the runtime');
      // One tick short of the grace, at it, and well past it, with the checkpoint still held.
      await advanceClock(19);
      expect(runtime.calls.steer).toHaveLength(0);
      await advanceClock(1);
      expect(runtime.calls.steer).toHaveLength(0);
      await advanceClock(40);
      expect(runtime.calls.steer).toHaveLength(0);

      gate.release();
      expect(await outcome).toBe(databaseFailure);
      const result = await running;

      expect(runtime.calls.steer).toHaveLength(0);
      expect(result.reason).toBe('cancelled-by-user');
      const part = steerPartOf((await readAssistantRow()).parts, 'steer-1');
      if (part.status === 'accepted') {
        throw new Error(`expected steer status: not accepted | received: ${part.status}`);
      }
      expect(part.status).toBe('rejected');
    });

    it('finalizes without waiting out a hung steer acknowledgement, and records it as unknown', async () => {
      const hung = Promise.withResolvers<ExternalAgentSteerResult>();
      const { runtime, controller } = harness({
        steerResult: () => hung.promise,
        steerTerminationGraceMs: 20,
      });
      const log: string[] = [];
      const running = startTurn(controller, {
        observer: {
          onEvent: (event) => void log.push(event.type),
          onSteer: (steer) => void log.push(`steer:${(steer as { status: string }).status}`),
        },
      });
      await waitForTurnStart(runtime);

      const steering = controller.steer({
        userId,
        chatId,
        clientMessageId: 'steer-1',
        text: 'switch approach',
      });
      await waitFor(() => runtime.calls.steer.length === 1, 'the steer to reach the runtime');

      // The fake clock starts with the completion, so the 20 ms steer grace it arms is measured from 0.
      installFakeClock();
      const isTurnSettled = trackSettled(running);
      runtime.emit({ type: 'completed' });
      // Bounded by the grace period, not by the runtime call that never answers: the turn is
      // still held one tick short of it and ends at it.
      await advanceClock(19);
      expect(isTurnSettled()).toBe(false);
      await advanceClock(1);
      const result = await settleTurn(running, 'a completed result once the 20 ms grace elapsed');

      expect(result.reason).toBe('completed');
      expect(steerPartOf((await readAssistantRow()).parts, 'steer-1').status).toBe(
        'delivery-unknown'
      );
      // The stored steer precedes the completion it held back, so the live one does too.
      expect(log).toEqual(['steer:delivery-unknown', 'completed']);

      // An answer after the end changes neither the record nor what the caller hears.
      hung.resolve({ accepted: true });
      expect(await steering).toEqual({ accepted: false, deliveryUnknown: true });
      expect(log).toEqual(['steer:delivery-unknown', 'completed']);
    });
  });
});

async function waitForStoredText(expected: string) {
  let stored = await readAssistantRow();
  await waitUntil(
    async () => {
      stored = await readAssistantRow();
      return stored.text.includes(expected);
    },
    `stored text to include "${expected}"`,
    undefined,
    () => `stored text: "${stored.text}"`
  );
  return stored;
}
