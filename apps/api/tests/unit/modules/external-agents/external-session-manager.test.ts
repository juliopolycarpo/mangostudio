import { beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';
import type { ToolchainSelection } from '@mangostudio/shared/environments';
import type { ExternalAgentConfiguration } from '@mangostudio/shared/external-agents';
import { DeleteQueryBuilder, InsertQueryBuilder, UpdateQueryBuilder } from 'kysely';

import { getDb } from '../../../../src/db/database';
import {
  createExternalSessionManager,
  type EnsureExternalSessionInput,
  type ExternalSessionConsumer,
  ExternalSessionHeldError,
  ExternalSessionOpenStoppedError,
  ExternalSessionReapedError,
  isUnconfirmedClose,
} from '../../../../src/modules/external-agents/application/external-session-manager';
import {
  acquireAdoptionLease,
  readAdoptionLease,
} from '../../../../src/modules/external-agents/infrastructure/external-session-adoption-lease-repository';
import {
  readContinuation,
  setContinuationUnresumable,
  UNVERIFIED_VENDOR_ACCOUNT,
  writeContinuation,
} from '../../../../src/modules/external-agents/infrastructure/external-session-continuation-repository';
import { RuntimeRequestNoReplyError } from '../../../../src/services/runtime-client/request-not-sent';
import { ToolExecutionTimedOutError } from '../../../../src/services/tools/execution-timeout';
import {
  createFakeExternalRuntime,
  type FakeExternalRuntime,
} from '../../../support/external-agents/fake-external-runtime';
import { insertTestExternalChat, insertTestUser } from '../../../support/factories';

const CONFIGURATION: ExternalAgentConfiguration = {
  level: 'default',
  routing: 'user',
  workspaceRoots: ['/work/repo'],
};

let userId = '';
let chatId = '';

async function insertExternalChat(owner: string, id: string): Promise<void> {
  await insertTestExternalChat(owner, { id });
}

function baseInput(overrides: Partial<EnsureExternalSessionInput> = {}) {
  return {
    userId,
    chatId,
    environmentId: 'local',
    targetId: 'codex',
    canonicalWorkspacePath: '/work/repo',
    vendorAccountFingerprint: 'account-a',
    credentialHomeFingerprint: 'sha256:home-a',
    configuration: CONFIGURATION,
    ...overrides,
  } satisfies EnsureExternalSessionInput;
}

function managerFor(
  runtime: FakeExternalRuntime,
  sessionIds: readonly string[] = [],
  resolveToolchain?: (userId: string, environmentId: string) => Promise<ToolchainSelection>
) {
  let index = 0;
  return createExternalSessionManager({
    resolveRuntimeClient: () => Promise.resolve(runtime.client),
    ...(resolveToolchain && { resolveToolchain }),
    newSessionId: () => sessionIds[index++] ?? `session-${index}`,
    now: () => 1_000,
  });
}

/**
 * A continuation store whose writes to the unresumable mark fail, as a database that has gone
 * read-only would. Every other statement runs against the real database.
 */
function refuseContinuationWrites() {
  const original = UpdateQueryBuilder.prototype.execute;
  let refused = 0;
  const spy = spyOn(UpdateQueryBuilder.prototype, 'execute');
  spy.mockImplementation(function (this: UpdateQueryBuilder<never, never, never, never>) {
    if (this.compile().sql.startsWith('update "external_session_continuations"')) {
      refused += 1;
      return Promise.reject(new Error('attempt to write a readonly database'));
    }
    return original.call(this);
  } as typeof original);
  return { refused: () => refused, restore: () => spy.mockRestore() };
}

/** Fails every continuation insert, as a database that has gone read-only would. */
function refuseContinuationInserts() {
  const original = InsertQueryBuilder.prototype.execute;
  const spy = spyOn(InsertQueryBuilder.prototype, 'execute');
  spy.mockImplementation(function (this: InsertQueryBuilder<never, never, never>) {
    return this.compile().sql.startsWith('insert into "external_session_continuations"')
      ? Promise.reject(new Error('attempt to write a readonly database'))
      : original.call(this);
  } as typeof original);
  return { restore: () => spy.mockRestore() };
}

/** Fails every delete from `table`, as a database that has gone read-only would. */
function refuseDeletesFrom(table: string) {
  const original = DeleteQueryBuilder.prototype.execute;
  const spy = spyOn(DeleteQueryBuilder.prototype, 'execute');
  spy.mockImplementation(function (this: DeleteQueryBuilder<never, never, never>) {
    return this.compile().sql.startsWith(`delete from "${table}"`)
      ? Promise.reject(new Error(`attempt to write a readonly database: ${table}`))
      : original.call(this);
  } as typeof original);
  return { restore: () => spy.mockRestore() };
}

/** The fake runtime's client, with every `external-agent.close` held until `release`. */
function withHeldClose(runtime: FakeExternalRuntime) {
  type CloseResult = Awaited<ReturnType<typeof runtime.client.externalAgents.close>>;
  const held = Promise.withResolvers<CloseResult>();
  const asked = Promise.withResolvers<void>();
  const externalAgents = {
    ...runtime.client.externalAgents,
    close: (): Promise<CloseResult> => {
      asked.resolve();
      return held.promise;
    },
  };
  // A proxy keeps every other member of the fake client, getters included.
  const client = new Proxy(runtime.client, {
    get: (target, property) =>
      property === 'externalAgents' ? externalAgents : Reflect.get(target, property),
  });
  return { client, asked: asked.promise, release: () => held.resolve({ ok: true } as CloseResult) };
}

/** A manager whose first runtime connect is held until `connect` is called. */
function managerWithHeldConnect(runtime: FakeExternalRuntime, shutdownCloseWaitMs?: number) {
  const connected = Promise.withResolvers<FakeExternalRuntime['client']>();
  const asked = Promise.withResolvers<void>();
  const manager = createExternalSessionManager({
    resolveRuntimeClient: () => {
      asked.resolve();
      return connected.promise;
    },
    newSessionId: () => 'session-a',
    now: () => 1_000,
    ...(shutdownCloseWaitMs !== undefined && { shutdownCloseWaitMs }),
  });
  return { manager, asked: asked.promise, connect: () => connected.resolve(runtime.client) };
}

/**
 * Aborts `stop` right after the first statement whose SQL starts with `sqlPrefix` has run, as a
 * Stop landing in the window between two awaits of the session open. Other statements run as usual.
 */
function abortAfterStatement(
  builder: typeof InsertQueryBuilder | typeof UpdateQueryBuilder,
  sqlPrefix: string,
  stop: AbortController
) {
  // Both builders share the `execute()` shape; the cast only unifies their generics.
  const prototype = builder.prototype as unknown as {
    execute(): Promise<unknown>;
    compile(): { sql: string };
  };
  const original = prototype.execute;
  let fired = false;
  const spy = spyOn(prototype, 'execute');
  spy.mockImplementation(async function (this: typeof prototype) {
    const result = await original.call(this);
    if (!fired && this.compile().sql.startsWith(sqlPrefix)) {
      fired = true;
      stop.abort();
    }
    return result;
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

function recordingConsumer(): ExternalSessionConsumer & { readonly teardowns: string[] } {
  const teardowns: string[] = [];
  return {
    teardowns,
    onEnvelope() {
      // Ordering is covered by the sequencer's own tests.
    },
    onTeardown(reason) {
      teardowns.push(reason);
    },
  };
}

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
  chatId = `chat-${crypto.randomUUID()}`;
  await insertExternalChat(userId, chatId);
});

function capacityRefusal(): RemoteError {
  return new RemoteError(
    'INTERNAL',
    'External-agent session capacity is 4; close a session first.',
    {
      kind: 'external_agent_capacity',
    }
  );
}

function retryingManager(runtime: FakeExternalRuntime, capacityRetryMs: number) {
  return createExternalSessionManager({
    resolveRuntimeClient: () => Promise.resolve(runtime.client),
    newSessionId: () => 'session-a',
    now: () => 1_000,
    capacityRetryMs,
    capacityRetryIntervalMs: 5,
  });
}

describe('isUnconfirmedClose', () => {
  it('is true only for a close the hub stopped waiting for', () => {
    const hubDeadline = new ToolExecutionTimedOutError('late', {
      cause: new RuntimeRequestNoReplyError(new RemoteError('TIMEOUT', 'late'), 'deadline'),
    });
    const connectionClosed = new RuntimeRequestNoReplyError(
      new RemoteError('UNAVAILABLE', 'closed'),
      'connection-closed'
    );
    const refused = new RemoteError('INTERNAL', 'cleanup failed');
    const received = [hubDeadline, connectionClosed, refused, 'x'].map(isUnconfirmedClose);
    expect(received).toEqual([true, false, false, false]);
  });
});

describe('opening against a runtime at its session cap', () => {
  it('retries the refusal until the slot frees, then opens', async () => {
    // A reap that stopped waiting for a slow runtime close is followed by an open: the runtime
    // frees the slot when its close ends, so the refusal is retried rather than failing the send.
    let refusals = 2;
    const runtime = createFakeExternalRuntime({
      openFailure: () => (refusals-- > 0 ? capacityRefusal() : undefined),
    });

    const handle = await retryingManager(runtime, 2_000).ensureSession(baseInput());

    expect({ opens: runtime.calls.open.length, session: handle.sessionId }).toEqual({
      opens: 3,
      session: 'session-a',
    });
  });

  it("gives up with the runtime's own refusal once the wait has passed", async () => {
    const runtime = createFakeExternalRuntime({ openFailure: () => capacityRefusal() });

    const attempt = retryingManager(runtime, 40).ensureSession(baseInput());

    await expect(attempt).rejects.toMatchObject({ details: { kind: 'external_agent_capacity' } });
    expect(runtime.calls.open.length).toBeGreaterThan(1);
  });

  it('does not ask the runtime again once the chat was reaped during the wait', async () => {
    const runtime = createFakeExternalRuntime({ openFailure: () => capacityRefusal() });
    const manager = retryingManager(runtime, 2_000);
    const attempt = manager.ensureSession(baseInput()).catch((error: unknown) => error);
    while (runtime.calls.open.length === 0) await Bun.sleep(0);
    const opensBefore = runtime.calls.open.length;

    await manager.reapAll('hub-restarted');

    expect(await attempt).toBeInstanceOf(ExternalSessionReapedError);
    expect(runtime.calls.open).toHaveLength(opensBefore);
  });

  it('does not retry any other refusal', async () => {
    const runtime = createFakeExternalRuntime({
      openFailure: () => new RemoteError('INTERNAL', 'not installed', { kind: 'tool_argument' }),
    });

    await expect(retryingManager(runtime, 2_000).ensureSession(baseInput())).rejects.toThrow(
      'not installed'
    );
    expect(runtime.calls.open).toHaveLength(1);
  });
});

describe('external session manager', () => {
  it('collapses concurrent sends into one vendor session and one continuation row', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);

    const [first, second] = await Promise.all([
      manager.ensureSession(baseInput()),
      manager.ensureSession(baseInput()),
    ]);

    expect(runtime.calls.open).toHaveLength(1);
    expect(first?.sessionId).toBe(second?.sessionId as string);
    await expect(readContinuation(chatId, getDb())).resolves.toMatchObject({
      chatId,
      runtimeSessionId: first?.sessionId,
      nativeSessionId: 'native-session-1',
    });
  });

  it('resolves the environment toolchain and forwards it on open', async () => {
    const runtime = createFakeExternalRuntime();
    const toolchain: ToolchainSelection = { node: '/opt/custom/node/bin/node', bun: 'auto' };
    const seen: Array<{ userId: string; environmentId: string }> = [];
    const manager = managerFor(runtime, [], (resolvedUserId, environmentId) => {
      seen.push({ userId: resolvedUserId, environmentId });
      return Promise.resolve(toolchain);
    });

    await manager.ensureSession(baseInput());

    expect(runtime.calls.open[0]).toMatchObject({ toolchain });
    expect(seen).toEqual([{ userId, environmentId: 'local' }]);
  });

  it('omits the toolchain when the peer does not advertise support for it', async () => {
    const runtime = createFakeExternalRuntime();
    (runtime.client.manifest.features as { toolchain?: boolean }).toolchain = undefined;
    const manager = managerFor(runtime, [], () =>
      Promise.resolve({ node: '/opt/custom/node/bin/node', bun: 'auto' })
    );

    await manager.ensureSession(baseInput());

    expect(runtime.calls.open[0]).not.toHaveProperty('toolchain');
  });

  it('reuses the live session for a later send with the same binding', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);

    await manager.ensureSession(baseInput());
    await manager.ensureSession(baseInput());

    expect(runtime.calls.open).toHaveLength(1);
  });

  it('resumes the stored native session after the hub forgot it', async () => {
    const first = createFakeExternalRuntime();
    await managerFor(first).ensureSession(baseInput());

    const second = createFakeExternalRuntime();
    const handle = await managerFor(second).ensureSession(baseInput());

    expect(second.calls.open[0]?.resumeRef).toBe('native-session-1');
    expect(handle.resumed).toBe(true);
  });

  it('resumes an adopted session strictly, and stops once the vendor confirms it', async () => {
    // The ordinary send wants a conversation rather than a failure when the
    // vendor forgot the session. Adoption is the opposite: the user named
    // *that* conversation, and a fallback would hand them an empty one.
    await writeContinuation(
      {
        chatId,
        userId,
        environmentId: 'local',
        targetId: 'codex',
        canonicalWorkspacePath: '/work/repo',
        vendorAccountFingerprint: 'account-a',
        credentialHomeFingerprint: 'sha256:home-a',
        runtimeSessionId: '',
        nativeSessionId: 'adopted-thread',
        effectiveConfiguration: null,
        updatedAt: 1,
        pendingAdoption: true,
      },
      getDb()
    );

    const runtime = createFakeExternalRuntime({ nativeSessionId: 'adopted-thread' });
    await managerFor(runtime).ensureSession(baseInput());

    expect(runtime.calls.open[0]).toMatchObject({
      resumeRef: 'adopted-thread',
      resumeMode: 'strict',
    });
    await expect(readContinuation(chatId, getDb())).resolves.toMatchObject({
      pendingAdoption: false,
    });

    // The next send is an ordinary turn again.
    const later = createFakeExternalRuntime({ nativeSessionId: 'adopted-thread' });
    await managerFor(later).ensureSession(baseInput());
    expect(later.calls.open[0]?.resumeMode).toBe('fallback');
  });

  it('releases the adoption lease when the continuation is dropped', async () => {
    await writeContinuation(
      {
        chatId,
        userId,
        environmentId: 'local',
        targetId: 'codex',
        canonicalWorkspacePath: '/work/repo',
        vendorAccountFingerprint: 'account-a',
        credentialHomeFingerprint: 'sha256:home-a',
        runtimeSessionId: '',
        nativeSessionId: 'adopted-thread',
        effectiveConfiguration: null,
        updatedAt: 1,
        pendingAdoption: true,
      },
      getDb()
    );
    const key = {
      environmentId: 'local',
      targetId: 'codex',
      nativeSessionId: 'adopted-thread',
    } as const;
    await acquireAdoptionLease(
      { ...key, userId, chatId, acquiredAt: 1, expiresAt: 10_000_000 },
      getDb()
    );

    const runtime = createFakeExternalRuntime({ nativeSessionId: 'adopted-thread' });
    const manager = managerFor(runtime);
    await manager.ensureSession(baseInput());
    await manager.reapChat(chatId, 'session-lost');

    // The lease protects a pointer. Keeping it once the pointer is gone would
    // make the vendor session unadoptable for nobody's benefit.
    await expect(readAdoptionLease(key, getDb())).resolves.toBeUndefined();
  });

  it('reports resumed: false when the vendor could not resume', async () => {
    const first = createFakeExternalRuntime();
    await managerFor(first).ensureSession(baseInput());

    const second = createFakeExternalRuntime({ resumeSucceeds: false });
    const handle = await managerFor(second).ensureSession(baseInput());

    expect(handle.resumed).toBe(false);
  });

  describe('the resume mode a reopen asks for', () => {
    it.each([
      ['claude', 'strict'],
      ['codex', 'fallback'],
      ['cursor', 'fallback'],
    ] as const)('asks %s for a %s resume', async (targetId, expected) => {
      const first = createFakeExternalRuntime({ refuseFallbackResume: targetId === 'claude' });
      await managerFor(first).ensureSession(baseInput({ targetId }));
      const second = createFakeExternalRuntime({ refuseFallbackResume: targetId === 'claude' });

      await managerFor(second).ensureSession(baseInput({ targetId }));

      const open = second.calls.open[0];
      expect(
        { resumeRef: open?.resumeRef, resumeMode: open?.resumeMode },
        `expected a ${targetId} reopen to resume native-session-1 in ${expected} mode`
      ).toEqual({ resumeRef: 'native-session-1', resumeMode: expected });
    });

    it('opens a Claude session whose runtime refuses fallback resume, without a reset notice', async () => {
      const first = createFakeExternalRuntime({ refuseFallbackResume: true });
      await managerFor(first).ensureSession(baseInput({ targetId: 'claude' }));
      const second = createFakeExternalRuntime({ refuseFallbackResume: true });

      const handle = await managerFor(second).ensureSession(baseInput({ targetId: 'claude' }));

      // Claude confirms a resume on its first turn, so `resumed: false` here means unconfirmed.
      expect({ resumed: handle.resumed, reset: handle.takeConversationReset() }).toEqual({
        resumed: false,
        reset: undefined,
      });
    });

    it('reports a conversation reset when the agent declines the resume on open', async () => {
      const first = createFakeExternalRuntime();
      await managerFor(first).ensureSession(baseInput());
      const second = createFakeExternalRuntime({ resumeSucceeds: false });

      const handle = await managerFor(second).ensureSession(baseInput());

      expect(
        { first: handle.takeConversationReset(), again: handle.takeConversationReset() },
        'expected conversationReset: unavailable once, then none'
      ).toEqual({ first: 'unavailable', again: undefined });
    });

    describe('a stored conversation marked unresumable', () => {
      async function markedConversation() {
        const first = createFakeExternalRuntime({ refuseFallbackResume: true });
        const firstHandle = await managerFor(first).ensureSession(
          baseInput({ targetId: 'claude' })
        );
        await setContinuationUnresumable(chatId, firstHandle.sessionId, true, getDb());
        return firstHandle;
      }

      it('opens a new conversation instead of resuming it, and says so once', async () => {
        await markedConversation();
        const second = createFakeExternalRuntime({ refuseFallbackResume: true });

        const handle = await managerFor(second).ensureSession(baseInput({ targetId: 'claude' }));

        expect(
          {
            resumeRef: second.calls.open[0]?.resumeRef,
            first: handle.takeConversationReset(),
            again: handle.takeConversationReset(),
          },
          'expected an open without a resume reference that reports nonresumable once'
        ).toEqual({ resumeRef: undefined, first: 'nonresumable', again: undefined });
      });

      it('writes the new conversation unmarked, so the open after it resumes', async () => {
        await markedConversation();
        const second = createFakeExternalRuntime({ refuseFallbackResume: true });
        const reopened = await managerFor(second).ensureSession(baseInput({ targetId: 'claude' }));

        const row = await readContinuation(chatId, getDb());
        const third = createFakeExternalRuntime({ refuseFallbackResume: true });
        await managerFor(third).ensureSession(baseInput({ targetId: 'claude' }));

        expect(
          {
            unresumable: row?.unresumable,
            runtimeSessionId: row?.runtimeSessionId,
            thirdResumeRef: third.calls.open[0]?.resumeRef,
          },
          'expected the new conversation to be stored unmarked and resumed by the next open'
        ).toEqual({
          unresumable: false,
          runtimeSessionId: reopened.sessionId,
          thirdResumeRef: row?.nativeSessionId,
        });
      });

      it('is not resumed when the mark could not be written, until a write lands', async () => {
        const first = createFakeExternalRuntime({ refuseFallbackResume: true });
        const manager = managerFor(first);
        const handle = await manager.ensureSession(baseInput({ targetId: 'claude' }));
        const store = refuseContinuationWrites();
        try {
          await expect(
            handle.setConversationUnresumable(true),
            'expected a refused mark write to be absorbed, not thrown'
          ).resolves.toBeUndefined();
        } finally {
          store.restore();
        }
        const stored = await readContinuation(chatId, getDb());
        await handle.retire();

        const reopened = await manager.ensureSession(baseInput({ targetId: 'claude' }));

        expect(
          {
            writes: store.refused(),
            storedMark: stored?.unresumable,
            resumeRef: first.calls.open[1]?.resumeRef,
            reset: reopened.takeConversationReset(),
          },
          'expected the mark to be refused once, the row unmarked, and the next open fresh'
        ).toEqual({ writes: 1, storedMark: false, resumeRef: undefined, reset: 'nonresumable' });
      });

      it('is not marked by the end of a turn on a session an open has since replaced', async () => {
        const first = await markedConversation();
        const second = createFakeExternalRuntime({ refuseFallbackResume: true });
        await managerFor(second, ['session-replacing']).ensureSession(
          baseInput({ targetId: 'claude' })
        );

        const changed = await setContinuationUnresumable(chatId, first.sessionId, true, getDb());

        expect(
          { changed, unresumable: (await readContinuation(chatId, getDb()))?.unresumable },
          'expected a stale session id to leave the newer conversation unmarked'
        ).toEqual({ changed: false, unresumable: false });
      });
    });

    describe('a stored conversation another chat has taken over', () => {
      // Unique, because a lease is keyed by the vendor session and outlives the test that took it.
      const nativeSessionId = `taken-over-${crypto.randomUUID()}`;
      const LEASE = { environmentId: 'local', targetId: 'codex', nativeSessionId } as const;

      beforeEach(async () => {
        await getDb()
          .deleteFrom('external_session_adoption_leases')
          .where('nativeSessionId', '=', nativeSessionId)
          .execute();
      });

      async function otherChat(): Promise<string> {
        const id = `${chatId}-other`;
        await insertExternalChat(userId, id);
        return id;
      }

      it.each([
        ['starts a new conversation while the lease is current', 1_001, undefined, 'nonresumable'],
        ['resumes once the lease has expired', 1_000, nativeSessionId, undefined],
      ] as const)('%s', async (_label, expiresAt, resumeRef, reset) => {
        await managerFor(createFakeExternalRuntime({ nativeSessionId })).ensureSession(baseInput());
        await acquireAdoptionLease(
          { ...LEASE, userId, chatId: await otherChat(), acquiredAt: 1, expiresAt },
          getDb()
        );
        const runtime = createFakeExternalRuntime({ nativeSessionId });

        const handle = await managerFor(runtime).ensureSession(baseInput());

        expect({
          resumeRef: runtime.calls.open[0]?.resumeRef,
          reset: handle.takeConversationReset(),
        }).toEqual({ resumeRef, reset });
      });

      it('starts a new conversation while the other chat has it open', async () => {
        const other = await otherChat();
        await managerFor(createFakeExternalRuntime({ nativeSessionId })).ensureSession(baseInput());
        const runtime = createFakeExternalRuntime({ nativeSessionId });
        const manager = managerFor(runtime);
        await manager.ensureSession(baseInput({ chatId: other }));

        const handle = await manager.ensureSession(baseInput());

        expect({
          resumeRef: runtime.calls.open[1]?.resumeRef,
          reset: handle.takeConversationReset(),
        }).toEqual({ resumeRef: undefined, reset: 'nonresumable' });
      });

      it('is reported held from the moment a chat starts resuming it until its session ends', async () => {
        await managerFor(createFakeExternalRuntime({ nativeSessionId })).ensureSession(baseInput());
        // eslint-disable-next-line prefer-const -- This binding is assigned after a callback closes over it.
        let manager: ReturnType<typeof managerFor> | undefined;
        const held: (boolean | undefined)[] = [];
        const runtime = createFakeExternalRuntime({
          nativeSessionId,
          onOpen: () => held.push(manager?.holdsNativeSession(LEASE)),
        });
        manager = managerFor(runtime);

        const handle = await manager.ensureSession(baseInput());
        held.push(manager.holdsNativeSession(LEASE));
        const elsewhere = manager.holdsNativeSession({ ...LEASE, environmentId: 'remote' });
        await handle.retire();
        held.push(manager.holdsNativeSession(LEASE));

        expect({ held, elsewhere }).toEqual({ held: [true, true, false], elsewhere: false });
      });

      it('is found by its account until it ends, for a quota refresh', async () => {
        const account = {
          userId,
          environmentId: 'local',
          targetId: 'codex',
          vendorAccountFingerprint: 'account-a',
        } as const;
        const manager = managerFor(createFakeExternalRuntime({ nativeSessionId }));
        const handle = await manager.ensureSession(baseInput());

        expect({
          same: manager.sessionOfAccount(account),
          otherAccount: manager.sessionOfAccount({
            ...account,
            vendorAccountFingerprint: 'account-b',
          }),
          otherUser: manager.sessionOfAccount({ ...account, userId: 'someone-else' }),
          otherMachine: manager.sessionOfAccount({ ...account, environmentId: 'remote' }),
          otherAgent: manager.sessionOfAccount({ ...account, targetId: 'claude' }),
        }).toEqual({
          same: handle.sessionId,
          otherAccount: undefined,
          otherUser: undefined,
          otherMachine: undefined,
          otherAgent: undefined,
        });
        await handle.retire();
        expect(manager.sessionOfAccount(account), 'after it ended').toBeUndefined();
      });

      it('is found for the page, which names no account, when its account check failed', async () => {
        const manager = managerFor(createFakeExternalRuntime({ nativeSessionId }));
        const handle = await manager.ensureSession(
          baseInput({ vendorAccountFingerprint: UNVERIFIED_VENDOR_ACCOUNT })
        );

        expect(
          manager.sessionOfAccount({
            userId,
            environmentId: 'local',
            targetId: 'codex',
            vendorAccountFingerprint: null,
          })
        ).toBe(handle.sessionId);
      });

      it('is not left held by a resume that failed', async () => {
        await managerFor(createFakeExternalRuntime({ nativeSessionId })).ensureSession(baseInput());
        const manager = managerFor(
          createFakeExternalRuntime({ openFailure: () => new Error('vendor did not start') })
        );

        await expect(manager.ensureSession(baseInput())).rejects.toThrow('vendor did not start');

        expect(manager.holdsNativeSession(LEASE)).toBe(false);
      });

      it('refuses the first open of an adopted conversation rather than starting another', async () => {
        await writeContinuation(
          {
            chatId,
            userId,
            environmentId: 'local',
            targetId: 'codex',
            canonicalWorkspacePath: '/work/repo',
            vendorAccountFingerprint: 'account-a',
            credentialHomeFingerprint: 'sha256:home-a',
            runtimeSessionId: '',
            nativeSessionId,
            effectiveConfiguration: null,
            updatedAt: 1,
            pendingAdoption: true,
          },
          getDb()
        );
        await acquireAdoptionLease(
          { ...LEASE, userId, chatId: await otherChat(), acquiredAt: 1, expiresAt: 2_000 },
          getDb()
        );
        const runtime = createFakeExternalRuntime({ nativeSessionId });

        await expect(managerFor(runtime).ensureSession(baseInput())).rejects.toBeInstanceOf(
          ExternalSessionHeldError
        );

        expect(runtime.calls.open).toEqual([]);
        await expect(readContinuation(chatId, getDb())).resolves.toMatchObject({
          nativeSessionId,
          pendingAdoption: true,
        });
      });
    });

    it('reports no reset for a first open', async () => {
      const handle = await managerFor(
        createFakeExternalRuntime({ resumeSucceeds: false })
      ).ensureSession(baseInput());
      expect(handle.takeConversationReset()).toBeUndefined();
    });
  });

  it.each([
    ['environment', { environmentId: 'remote' }],
    ['workspace', { canonicalWorkspacePath: '/work/other' }],
    ['vendor account', { vendorAccountFingerprint: 'account-b' }],
    ['credential home', { credentialHomeFingerprint: 'sha256:home-b' }],
    ['owning user', { userId: 'someone-else' }],
  ])('invalidates the continuation when the %s changes', async (_label, change) => {
    const first = createFakeExternalRuntime();
    await managerFor(first).ensureSession(baseInput());

    const second = createFakeExternalRuntime();
    const handle = await managerFor(second).ensureSession(
      baseInput(change as Partial<EnsureExternalSessionInput>)
    );

    expect({
      resumeRef: second.calls.open[0]?.resumeRef,
      resumed: handle.resumed,
      reset: handle.takeConversationReset(),
    }).toEqual({ resumeRef: undefined, resumed: false, reset: 'nonresumable' });
  });

  it.each([
    ['codex', 'account-a'],
    ['claude', null],
    ['cursor', null],
    ['antigravity', null],
  ] as const)(
    'keeps the %s conversation through a failed account check',
    async (targetId, account) => {
      const send = async (vendorAccountFingerprint: string | null) => {
        const runtime = createFakeExternalRuntime();
        const handle = await managerFor(runtime).ensureSession(
          baseInput({ targetId, vendorAccountFingerprint })
        );
        const { resumeRef } = runtime.calls.open[0] ?? {};
        return { resumeRef, reset: handle.takeConversationReset() };
      };
      await send(account);

      const during = await send(UNVERIFIED_VENDOR_ACCOUNT);
      const stored = await readContinuation(chatId, getDb());
      const after = await send(account);

      const kept = { resumeRef: 'native-session-1', reset: undefined };
      expect(
        { during, after, account: stored?.vendorAccountFingerprint },
        'expected native-session-1 to be resumed during and after the failed check'
      ).toEqual({ during: kept, after: kept, account });
    }
  );

  it('keeps a conversation that began while the account check failed', async () => {
    await managerFor(createFakeExternalRuntime()).ensureSession(
      baseInput({ vendorAccountFingerprint: UNVERIFIED_VENDOR_ACCOUNT })
    );

    const verified = createFakeExternalRuntime();
    await managerFor(verified).ensureSession(baseInput());
    const switched = createFakeExternalRuntime();
    await managerFor(switched).ensureSession(baseInput({ vendorAccountFingerprint: 'account-b' }));

    expect({
      verified: verified.calls.open[0]?.resumeRef,
      switched: switched.calls.open[0]?.resumeRef,
    }).toEqual({ verified: 'native-session-1', switched: undefined });
  });

  it.each([
    ['resumed', true],
    ['new', false],
  ])(
    'notices another account in a live session that was %s during a failed check',
    async (_label, resumed) => {
      if (resumed) await managerFor(createFakeExternalRuntime()).ensureSession(baseInput());
      const runtime = createFakeExternalRuntime();
      const manager = managerFor(runtime);
      const send = (vendorAccountFingerprint: string) =>
        manager.ensureSession(baseInput({ vendorAccountFingerprint }));
      await send(UNVERIFIED_VENDOR_ACCOUNT);
      if (!resumed) await send('account-a');
      const stored = await readContinuation(chatId, getDb());

      const switched = await send('account-b');

      expect({
        recorded: stored?.vendorAccountFingerprint,
        opens: runtime.calls.open.length,
        closes: runtime.calls.close.length,
        reset: switched.takeConversationReset(),
      }).toEqual({ recorded: 'account-a', opens: 2, closes: 1, reset: 'nonresumable' });
    }
  );

  it('keeps a live session through a failed account check', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);
    await manager.ensureSession(baseInput());

    await manager.ensureSession(baseInput({ vendorAccountFingerprint: UNVERIFIED_VENDOR_ACCOUNT }));

    expect({ opens: runtime.calls.open.length, closes: runtime.calls.close.length }).toEqual({
      opens: 1,
      closes: 0,
    });
  });

  it.each([
    ['stored', false],
    ['live', true],
  ])('keeps the %s conversation when its replacement does not open', async (_label, live) => {
    let refusing = false;
    const runtime = createFakeExternalRuntime({
      openFailure: () => (refusing ? new Error('codex app-server exited') : undefined),
    });
    const manager = managerFor(runtime);
    await manager.ensureSession(baseInput());
    const next = live ? manager : managerFor(runtime);
    refusing = true;

    await expect(
      next.ensureSession(baseInput({ vendorAccountFingerprint: 'account-b' }))
    ).rejects.toThrow('codex app-server exited');

    await expect(readContinuation(chatId, getDb())).resolves.toMatchObject({
      nativeSessionId: 'native-session-1',
      vendorAccountFingerprint: 'account-a',
    });
  });

  it('releases the adoption lease of the conversation it replaces', async () => {
    const key = {
      environmentId: 'local',
      targetId: 'codex',
      nativeSessionId: 'native-session-1',
    } as const;
    await managerFor(createFakeExternalRuntime()).ensureSession(baseInput());
    await acquireAdoptionLease(
      { ...key, userId, chatId, acquiredAt: 1, expiresAt: 10_000_000 },
      getDb()
    );

    await managerFor(createFakeExternalRuntime()).ensureSession(
      baseInput({ vendorAccountFingerprint: 'account-b' })
    );

    await expect(readAdoptionLease(key, getDb())).resolves.toBeUndefined();
  });

  it.each([
    ['permission level', { level: 'full-access' as const }],
    ['approval routing', { routing: 'auto-review' as const }],
  ])('keeps the continuation when the %s changes', async (_label, change) => {
    const first = createFakeExternalRuntime();
    await managerFor(first).ensureSession(baseInput());

    const second = createFakeExternalRuntime();
    const handle = await managerFor(second).ensureSession(
      baseInput({ configuration: { ...CONFIGURATION, ...change } })
    );

    expect(second.calls.open[0]?.resumeRef).toBe('native-session-1');
    expect(handle.resumed).toBe(true);
  });

  it('closes a live session whose binding changed under it', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime, ['session-a', 'session-b']);
    const handle = await manager.ensureSession(baseInput());
    const consumer = recordingConsumer();
    handle.subscribe(consumer);

    const next = await manager.ensureSession(baseInput({ canonicalWorkspacePath: '/work/other' }));

    expect(next.takeConversationReset()).toBe('nonresumable');
    expect(consumer.teardowns).toEqual(['session-lost']);
    expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
  });

  it('does not fail the reap, or keep the session counted, when the runtime close outlasts the hub wait', async () => {
    // The runtime's own close can legitimately take longer than the hub waits for it (up to
    // 38 s for Codex at the SDK's default limits). The hub drops its record before it asks, and
    // a timed-out ask abandons only the wait: the runtime finishes the close and frees its own slot.
    const runtime = createFakeExternalRuntime({
      closeFailure: () => new Error('Request "external-agent.close" timed out after 10000 ms'),
    });
    const manager = managerFor(runtime, ['session-a']);
    const handle = await manager.ensureSession(baseInput());
    const consumer = recordingConsumer();
    handle.subscribe(consumer);

    await manager.reapChat(chatId, 'session-lost');

    expect({
      closeAsked: runtime.calls.close,
      teardowns: consumer.teardowns,
      counted: manager.liveSessionCount(),
    }).toEqual({
      closeAsked: [{ sessionId: 'session-a' }],
      teardowns: ['session-lost'],
      counted: 0,
    });
  });

  it('waits a bounded, shorter time for the runtime close than the runtime may take, and a shorter one still at shutdown', async () => {
    // The runtime finishes a close that takes up to 38 s after the hub stopped waiting, so what the
    // hub waits only decides how long a send, a chat update or a stop is held. The stop has 12 s in all.
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime, ['session-a', 'session-b']);
    await manager.ensureSession(baseInput());
    await manager.reapChat(chatId, 'session-lost');
    await manager.ensureSession(baseInput());
    await manager.reapAll('hub-restarted');

    expect(runtime.calls.closeTimeoutMs).toEqual([10_000, 5_000]);
  });

  it('settles every reap at shutdown before it reports the one that failed', async () => {
    // Shutdown closes the database right after `reapAll`, so a rejected reap must not return
    // control while another chat's runtime close is still in flight.
    const runtime = createFakeExternalRuntime();
    type CloseResult = Awaited<ReturnType<typeof runtime.client.externalAgents.close>>;
    const closeHeld = Promise.withResolvers<CloseResult>();
    const closeThatStaysOpen = (): Promise<CloseResult> => closeHeld.promise;
    const heldCloseExternalAgents = {
      ...runtime.client.externalAgents,
      close: closeThatStaysOpen,
    };
    // A proxy keeps every other member of the fake client, getters included.
    const client = new Proxy(runtime.client, {
      get: (target, property) =>
        property === 'externalAgents' ? heldCloseExternalAgents : Reflect.get(target, property),
    });
    const manager = createExternalSessionManager({
      resolveRuntimeClient: () => Promise.resolve(client),
      newSessionId: () => 'session-held',
      now: () => 1_000,
    });
    await manager.ensureSession(baseInput());
    const failingChatId = `${chatId}-hold-only`;
    manager.holdChat(
      {
        chatId: failingChatId,
        userId,
        environmentId: 'local',
        targetId: 'codex',
        credentialHomeFingerprint: 'sha256:home-a',
      },
      () => {
        throw new Error('hold notice failed');
      }
    );

    let settled = false;
    const reaped = manager.reapAll('hub-restarted').then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      }
    );
    reaped.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (settled) {
      throw new Error(
        'expected reapAll to wait for the held runtime close | received: settled while a close was in flight'
      );
    }

    closeHeld.resolve({ ok: true } as CloseResult);
    await expect(reaped).rejects.toThrow('hold notice failed');
  });

  it.each(['external_session_continuations', 'external_session_adoption_leases'])(
    'closes the runtime session and reports the failure when deleting from %s fails',
    async (table) => {
      const runtime = createFakeExternalRuntime();
      const manager = managerFor(runtime, ['session-a']);
      await manager.ensureSession(baseInput());
      const refusal = refuseDeletesFrom(table);
      try {
        await expect(manager.reapChat(chatId, 'session-lost')).rejects.toThrow(
          `readonly database: ${table}`
        );
      } finally {
        refusal.restore();
      }

      expect(
        runtime.calls.close,
        `expected one close of session-a | received ${JSON.stringify(runtime.calls.close)}`
      ).toEqual([{ sessionId: 'session-a' }]);
    }
  );

  it('waits at shutdown for a first open, which closes what it started', async () => {
    const runtime = createFakeExternalRuntime();
    const { manager, asked, connect } = managerWithHeldConnect(runtime);
    const opening = manager.ensureSession(baseInput()).then(
      () => 'registered',
      (error: unknown) => (error as Error).name
    );
    await asked;

    let settled = false;
    const reaped = manager.reapAll('hub-restarted').then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      settled,
      `expected reapAll to be waiting for the open (settled: false) | received settled: ${settled}`
    ).toBe(false);

    connect();
    await reaped;

    const received = {
      opening: await opening,
      closed: runtime.calls.close,
      live: manager.liveSessionCount(),
    };
    expect(received, `received ${JSON.stringify(received)}`).toEqual({
      opening: 'ExternalSessionReapedError',
      closed: [{ sessionId: 'session-a' }],
      live: 0,
    });
  });

  it('stops waiting at shutdown for an open that never settles', async () => {
    const runtime = createFakeExternalRuntime();
    const { manager, asked } = managerWithHeldConnect(runtime, 20);
    void manager.ensureSession(baseInput()).catch(() => undefined);
    await asked;

    const outcome = await Promise.race([
      manager.reapAll('hub-restarted').then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 1s'), 1_000)),
    ]);

    expect(outcome, `expected reapAll: settled | received: ${String(outcome)}`).toBe('settled');
  });

  it('opens no replacement session when shutdown lands while the old one is closing', async () => {
    const runtime = createFakeExternalRuntime();
    const { client, asked, release } = withHeldClose(runtime);
    const manager = createExternalSessionManager({
      resolveRuntimeClient: () => Promise.resolve(client),
      now: () => 1_000,
    });
    await manager.ensureSession(baseInput());
    const reopening = manager
      .ensureSession(baseInput({ canonicalWorkspacePath: '/work/other' }))
      .then(
        () => 'registered',
        (error: unknown) => (error as Error).name
      );
    await asked;

    const reaped = manager.reapAll('hub-restarted');
    release();
    await reaped;

    const received = {
      reopening: await reopening,
      opens: runtime.calls.open.length,
      live: manager.liveSessionCount(),
    };
    expect(received, `received ${JSON.stringify(received)}`).toEqual({
      reopening: 'ExternalSessionReapedError',
      opens: 1,
      live: 0,
    });
  });

  it('tells the live turn when the runtime connection drops, and keeps the continuation', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());
    const consumer = recordingConsumer();
    handle.subscribe(consumer);

    runtime.dropConnection();
    await Promise.resolve();

    expect(consumer.teardowns).toEqual(['runtime-disconnected']);
    await expect(readContinuation(chatId, getDb())).resolves.toBeDefined();
    expect(manager.liveSessionCount()).toBe(0);
  });

  describe('retire', () => {
    it('forgets the session and keeps the continuation, without telling a hold the chat ended', async () => {
      const runtime = createFakeExternalRuntime();
      const manager = managerFor(runtime);
      const handle = await manager.ensureSession(baseInput());
      const holdNotices: string[] = [];
      manager.holdChat(
        {
          chatId,
          userId,
          environmentId: 'local',
          targetId: 'codex',
          credentialHomeFingerprint: 'sha256:home-a',
        },
        (reason) => holdNotices.push(reason)
      );

      await handle.retire();

      expect({
        live: handle.isLive(),
        sessions: manager.liveSessionCount(),
        closes: runtime.calls.close.length,
        holdNotices,
        continuation: (await readContinuation(chatId, getDb()))?.nativeSessionId,
      }).toEqual({
        live: false,
        sessions: 0,
        closes: 1,
        holdNotices: [],
        continuation: 'native-session-1',
      });
    });

    it('drops the continuation when asked, so the next open starts a new conversation', async () => {
      const runtime = createFakeExternalRuntime();
      const manager = managerFor(runtime);
      const handle = await manager.ensureSession(baseInput());

      await handle.retire({ dropContinuation: true });
      await manager.ensureSession(baseInput());

      expect({
        continuationAfterRetire: runtime.calls.open[1]?.resumeRef,
      }).toEqual({ continuationAfterRetire: undefined });
    });

    it('does nothing for a session the chat no longer holds', async () => {
      const runtime = createFakeExternalRuntime();
      const manager = managerFor(runtime);
      const stale = await manager.ensureSession(baseInput());
      await stale.retire();
      const current = await manager.ensureSession(baseInput());

      await stale.retire();

      expect({
        currentLive: current.isLive(),
        closes: runtime.calls.close.length,
      }).toEqual({ currentLive: true, closes: 1 });
    });
  });

  it('drops the continuation when consent is withdrawn', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());
    const consumer = recordingConsumer();
    handle.subscribe(consumer);

    await manager.reapScope({ userId }, 'consent-revoked');

    expect(consumer.teardowns).toEqual(['consent-revoked']);
    expect(runtime.calls.close).toHaveLength(1);
    await expect(readContinuation(chatId, getDb())).resolves.toBeUndefined();
  });

  it('reaps only the sessions and waiting turns on the credential home a scope names', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime, ['session-shared', 'session-laptop']);
    const laptopChatId = `${chatId}-laptop`;
    await insertExternalChat(userId, laptopChatId);
    await manager.ensureSession(baseInput({ credentialHomeFingerprint: 'sha256:shared' }));
    await manager.ensureSession(
      baseInput({ chatId: laptopChatId, credentialHomeFingerprint: 'sha256:laptop' })
    );
    const heldReaps: string[] = [];
    for (const home of ['shared', 'laptop']) {
      // Turns waiting to reconnect, which hold no session of their own.
      manager.holdChat(
        {
          chatId: `${chatId}-waiting-${home}`,
          userId,
          environmentId: 'local',
          targetId: 'codex',
          credentialHomeFingerprint: `sha256:${home}`,
        },
        () => heldReaps.push(home)
      );
    }

    await manager.reapScope(
      { userId, credentialHomeFingerprint: 'sha256:shared' },
      'consent-revoked',
      { keepContinuation: true }
    );

    expect({ closes: runtime.calls.close, live: manager.liveSessionCount(), heldReaps }).toEqual({
      closes: [{ sessionId: 'session-shared' }],
      live: 1,
      heldReaps: ['shared'],
    });
  });

  it('keeps the continuation when the hub shuts down', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());
    const consumer = recordingConsumer();
    handle.subscribe(consumer);

    await manager.reapAll('hub-restarted');

    expect(consumer.teardowns).toEqual(['hub-restarted']);
    expect(runtime.calls.close).toHaveLength(1);
    await expect(readContinuation(chatId, getDb())).resolves.toBeDefined();
  });

  it('closes a session that was reaped while the vendor was starting', async () => {
    // eslint-disable-next-line prefer-const -- This binding is assigned after a callback closes over it.
    let manager: ReturnType<typeof managerFor> | undefined;
    const runtime = createFakeExternalRuntime({
      // Stands in for a consent revocation or a chat deletion landing while the
      // vendor process is still coming up.
      onOpen: () => void manager?.reapChat(chatId, 'consent-revoked'),
    });
    manager = managerFor(runtime, ['session-a']);

    await expect(manager.ensureSession(baseInput())).rejects.toBeInstanceOf(
      ExternalSessionReapedError
    );
    expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
    expect(manager.liveSessionCount()).toBe(0);
  });

  it('closes the session and reports a reap when the chat row is deleted while the vendor starts', async () => {
    // eslint-disable-next-line prefer-const -- This binding is assigned after a callback closes over it.
    let manager: ReturnType<typeof managerFor> | undefined;
    let deleted: Promise<unknown> | undefined;
    const runtime = createFakeExternalRuntime({
      // What `deleteChatUseCase` does: reap without waiting, then delete the row, which makes the
      // continuation insert that follows the open violate its foreign key.
      onOpen: () => {
        void manager?.reapChat(chatId, 'cancelled-by-user');
        deleted = getDb().deleteFrom('chats').where('id', '=', chatId).execute();
      },
    });
    manager = managerFor(runtime, ['session-a']);

    await expect(manager.ensureSession(baseInput())).rejects.toBeInstanceOf(
      ExternalSessionReapedError
    );
    await deleted;
    expect({
      closes: runtime.calls.close,
      live: manager.liveSessionCount(),
      eventListeners: runtime.eventListenerCount(),
      closeListeners: runtime.closeListenerCount(),
    }).toEqual({
      closes: [{ sessionId: 'session-a' }],
      live: 0,
      eventListeners: 0,
      closeListeners: 0,
    });
  });

  it('closes the session and rethrows when the continuation cannot be written', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime, ['session-a']);
    const store = refuseContinuationInserts();
    try {
      await expect(manager.ensureSession(baseInput())).rejects.toThrow(
        'attempt to write a readonly database'
      );
    } finally {
      store.restore();
    }

    expect({
      closes: runtime.calls.close,
      live: manager.liveSessionCount(),
      eventListeners: runtime.eventListenerCount(),
      closeListeners: runtime.closeListenerCount(),
    }).toEqual({
      closes: [{ sessionId: 'session-a' }],
      live: 0,
      eventListeners: 0,
      closeListeners: 0,
    });
  });

  it('closes a session still opening when its scope is revoked', async () => {
    // eslint-disable-next-line prefer-const -- This binding is assigned after a callback closes over it.
    let manager: ReturnType<typeof managerFor> | undefined;
    const runtime = createFakeExternalRuntime({
      // A scoped revocation only sees established sessions; this chat exists
      // only in the single-flight until its slow open returns, and skipping it
      // would register a vendor process the owner has already refused.
      onOpen: () => void manager?.reapScope({ userId }, 'consent-revoked'),
    });
    manager = managerFor(runtime, ['session-a']);

    await expect(manager.ensureSession(baseInput())).rejects.toBeInstanceOf(
      ExternalSessionReapedError
    );
    expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
    expect(manager.liveSessionCount()).toBe(0);
    await expect(readContinuation(chatId, getDb())).resolves.toBeUndefined();
  });

  it('opens nothing for a caller whose stop signal already aborted', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime, ['session-a']);
    const stop = new AbortController();
    stop.abort();

    await expect(manager.ensureSession(baseInput({ signal: stop.signal }))).rejects.toBeInstanceOf(
      ExternalSessionOpenStoppedError
    );
    expect(runtime.calls.open.length).toBe(0);
    expect(manager.liveSessionCount()).toBe(0);
  });

  it('closes a session whose stop landed while the vendor was starting, writing no continuation', async () => {
    const stop = new AbortController();
    const runtime = createFakeExternalRuntime({ onOpen: () => stop.abort() });
    const manager = managerFor(runtime, ['session-a']);

    await expect(manager.ensureSession(baseInput({ signal: stop.signal }))).rejects.toBeInstanceOf(
      ExternalSessionOpenStoppedError
    );
    expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
    expect(manager.liveSessionCount()).toBe(0);
    await expect(readContinuation(chatId, getDb())).resolves.toBeUndefined();
  });

  it('keeps the continuation row when a stop lands while it is being written', async () => {
    const stop = new AbortController();
    const hook = abortAfterStatement(
      InsertQueryBuilder,
      'insert into "external_session_continuations"',
      stop
    );
    try {
      const runtime = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
      await expect(
        managerFor(runtime, ['session-a']).ensureSession(baseInput({ signal: stop.signal }))
      ).rejects.toBeInstanceOf(ExternalSessionOpenStoppedError);
      expect(hook.fired()).toBe(true);
      expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
    } finally {
      hook.restore();
    }

    // A stop is not a reap: the row survives, so the next turn resumes instead of starting over.
    const stored = await readContinuation(chatId, getDb());
    expect(stored?.nativeSessionId).toBe('native-a');
    const next = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
    await managerFor(next, ['session-b']).ensureSession(baseInput());
    expect(next.calls.open[0]?.resumeRef).toBe('native-a');
  });

  it('keeps the continuation row when the runtime disconnects while it is being written', async () => {
    const runtime = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
    const written = new AbortController();
    written.signal.addEventListener('abort', () => runtime.dropConnection());
    const hook = abortAfterStatement(
      InsertQueryBuilder,
      'insert into "external_session_continuations"',
      written
    );
    try {
      await expect(
        managerFor(runtime, ['session-a']).ensureSession(baseInput())
      ).rejects.toBeInstanceOf(ExternalSessionReapedError);
      expect(hook.fired()).toBe(true);
    } finally {
      hook.restore();
    }

    const stored = await readContinuation(chatId, getDb());
    expect(stored?.nativeSessionId, 'expected the conversation link kept after a disconnect').toBe(
      'native-a'
    );
    const next = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
    await managerFor(next, ['session-b']).ensureSession(baseInput());
    expect(next.calls.open[0]?.resumeRef).toBe('native-a');
  });

  it("keeps the stored conversation when the user's Disconnect lands while the vendor is starting", async () => {
    await managerFor(createFakeExternalRuntime({ nativeSessionId: 'native-a' })).ensureSession(
      baseInput()
    );
    // eslint-disable-next-line prefer-const -- This binding is assigned after a callback closes over it.
    let manager: ReturnType<typeof managerFor> | undefined;
    const runtime = createFakeExternalRuntime({
      nativeSessionId: 'native-a',
      onOpen: () =>
        void manager?.reapScope({ userId }, 'runtime-disconnected', {
          keepContinuation: true,
          explicit: true,
        }),
    });
    manager = managerFor(runtime, ['session-b']);

    await expect(manager.ensureSession(baseInput())).rejects.toBeInstanceOf(
      ExternalSessionReapedError
    );

    expect(runtime.calls.close).toEqual([{ sessionId: 'session-b' }]);
    const stored = await readContinuation(chatId, getDb());
    expect(stored?.nativeSessionId, 'expected the conversation link kept after a disconnect').toBe(
      'native-a'
    );
  });

  it('keeps the continuation row when a stop lands during the adoption lease refresh', async () => {
    await writeContinuation(
      {
        chatId,
        userId,
        environmentId: 'local',
        targetId: 'codex',
        canonicalWorkspacePath: '/work/repo',
        vendorAccountFingerprint: 'account-a',
        credentialHomeFingerprint: 'sha256:home-a',
        runtimeSessionId: 'session-old',
        nativeSessionId: 'native-a',
        effectiveConfiguration: null,
        updatedAt: 1,
      },
      getDb()
    );
    const stop = new AbortController();
    const hook = abortAfterStatement(
      UpdateQueryBuilder,
      'update "external_session_adoption_leases"',
      stop
    );
    try {
      const runtime = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
      await expect(
        managerFor(runtime, ['session-a']).ensureSession(baseInput({ signal: stop.signal }))
      ).rejects.toBeInstanceOf(ExternalSessionOpenStoppedError);
      expect(hook.fired()).toBe(true);
      expect(runtime.calls.close).toEqual([{ sessionId: 'session-a' }]);
    } finally {
      hook.restore();
    }

    const stored = await readContinuation(chatId, getDb());
    expect(stored?.nativeSessionId).toBe('native-a');
    const next = createFakeExternalRuntime({ nativeSessionId: 'native-a' });
    await managerFor(next, ['session-b']).ensureSession(baseInput());
    expect(next.calls.open[0]?.resumeRef).toBe('native-a');
  });

  it('does not hand a caller with another stop signal the open of a stopped turn', async () => {
    const stopped = new AbortController();
    const runtime = createFakeExternalRuntime({ onOpen: () => stopped.abort() });
    const manager = managerFor(runtime, ['session-a', 'session-b']);

    const first = manager.ensureSession(baseInput({ signal: stopped.signal }));
    const next = manager.ensureSession(baseInput());

    await expect(first).rejects.toBeInstanceOf(ExternalSessionOpenStoppedError);
    const handle = await next;
    expect(handle.sessionId).toBe('session-b');
    expect(manager.liveSessionCount()).toBe(1);
  });

  it("reads the session's runtime state from the health report, with the caller's deadline", async () => {
    const runtime = createFakeExternalRuntime({ sessionHealth: () => 'idle' });
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());

    await expect(handle.runtimeState({ timeoutMs: 777 })).resolves.toBe('idle');
    expect(runtime.calls.healthTimeoutMs).toEqual([777]);
  });

  it('rejects a runtime state read the runtime cannot answer, rather than guessing', async () => {
    const runtime = createFakeExternalRuntime({
      sessionHealth: () => new Error('runtime.health timed out'),
    });
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());

    await expect(handle.runtimeState({ timeoutMs: 50 })).rejects.toThrow(
      'runtime.health timed out'
    );
  });

  it('never sends a MangoStudio tool definition or environment to the vendor', async () => {
    const runtime = createFakeExternalRuntime();
    const manager = managerFor(runtime);
    const handle = await manager.ensureSession(baseInput());
    await handle.sendTurn(
      handle.turnParams({
        clientMessageId: 'msg-1',
        input: 'hello',
        configuration: CONFIGURATION,
      })
    );

    const serialized = JSON.stringify([runtime.calls.open, runtime.calls.turn]);
    expect(serialized).not.toContain('tools');
    expect(serialized).not.toContain('env');
    expect(Object.keys(runtime.calls.turn[0] ?? {}).sort()).toEqual([
      'clientMessageId',
      'configuration',
      'input',
      'sessionId',
    ]);
  });
});
