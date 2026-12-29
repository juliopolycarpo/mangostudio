import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { RemoteError } from '@mangostudio/protocol';
import type {
  ExternalAgentDescriptor,
  ExternalNativeSession,
} from '@mangostudio/shared/external-agents';
import { NO_EXTERNAL_AGENT_CAPABILITIES } from '@mangostudio/shared/external-agents';

import { getDb } from '../../../../src/db/database';
import { EnvironmentUnavailableError } from '../../../../src/lib/environment-unavailable';
import { createChat } from '../../../../src/modules/chats/infrastructure/chat-repository';
import type { ExternalAgentDiscoveryService } from '../../../../src/modules/external-agents/application/external-agent-discovery';
import { createExternalIdentityIsolationRegistry } from '../../../../src/modules/external-agents/application/external-identity-isolation';
import {
  createExternalNativeSessionService,
  EXTERNAL_SESSION_ADOPTED_EVENT,
} from '../../../../src/modules/external-agents/application/external-native-sessions';
import {
  createExternalSessionManager,
  type EnsureExternalSessionInput,
} from '../../../../src/modules/external-agents/application/external-session-manager';
import { readAdoptionLease } from '../../../../src/modules/external-agents/infrastructure/external-session-adoption-lease-repository';
import { readContinuation } from '../../../../src/modules/external-agents/infrastructure/external-session-continuation-repository';
import { ToolArgumentError } from '../../../../src/services/tools/arg-parsing';
import {
  createFakeExternalRuntime,
  type FakeExternalRuntimeOptions,
} from '../../../support/external-agents/fake-external-runtime';
import { insertTestUser } from '../../../support/factories';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../../support/mocks/recording-realtime-bus';

/**
 * A picker row.
 *
 * The id is unique per test on purpose: the adoption lease is keyed by the
 * *session*, not by the chat or the user, so two tests sharing one id would
 * have the first one's lease refuse the second — which is the behaviour under
 * test rather than a fixture detail to work around.
 */
function session(overrides: Partial<ExternalNativeSession> = {}): ExternalNativeSession {
  return {
    targetId: 'codex',
    nativeSessionId: `thread-${crypto.randomUUID()}`,
    title: 'Fix the flaky test',
    workspacePath: '/work/repo',
    updatedAtMs: 1_786_284_100_000,
    ...overrides,
  };
}

let userId = '';

function descriptor(overrides: Partial<ExternalAgentDescriptor> = {}): ExternalAgentDescriptor {
  return {
    targetId: 'codex',
    environmentId: 'local',
    installed: true,
    authState: 'signed-in',
    capabilities: { ...NO_EXTERNAL_AGENT_CAPABILITIES, sessionListing: true },
    supportedConfigurations: [],
    account: { label: 'ChatGPT', fingerprint: 'account-a' },
    ...overrides,
  };
}

/** The adapter's answer, or before it the placeholder a cold cache serves. */
function discoveryOf(
  agents: readonly ExternalAgentDescriptor[],
  adapter: 'answered' | 'slow' | 'silent'
): Pick<ExternalAgentDiscoveryService, 'describeExternalAgents'> {
  return {
    describeExternalAgents: (_scope, options) => {
      const adapterAnswered =
        adapter === 'answered' || (adapter === 'slow' && options?.waitForAdapter === true);
      return Promise.resolve(
        agents.map((agent) => ({
          descriptor: adapterAnswered
            ? agent
            : { ...agent, capabilities: NO_EXTERNAL_AGENT_CAPABILITIES },
          adapterAnswered,
        }))
      );
    },
  };
}

function serviceFor(
  options: {
    readonly runtime?: FakeExternalRuntimeOptions;
    readonly agents?: readonly ExternalAgentDescriptor[];
    readonly adapter?: 'answered' | 'slow' | 'silent';
    readonly attested?: boolean;
    /** What `resolveRuntimeClient` rejects with, when set. */
    readonly unreachable?: Error;
    readonly now?: () => number;
  } = {}
) {
  const runtime = createFakeExternalRuntime(options.runtime ?? {});
  const isolationRegistry = createExternalIdentityIsolationRegistry({
    sessions: { reapScope: () => Promise.resolve() },
  });
  const sessions = createExternalSessionManager({
    resolveRuntimeClient: () => Promise.resolve(runtime.client),
    ...(options.now ? { now: options.now } : {}),
  });
  const service = createExternalNativeSessionService({
    discovery: discoveryOf(options.agents ?? [descriptor()], options.adapter ?? 'answered'),
    resolveRuntimeClient: () =>
      options.unreachable
        ? Promise.reject(options.unreachable)
        : Promise.resolve(
            options.attested === false
              ? ({ ...runtime.client, manifest: {} } as typeof runtime.client)
              : runtime.client
          ),
    isolationRegistry,
    sessions,
    ...(options.now ? { now: options.now } : {}),
  });
  return { service, runtime, sessions };
}

/** What the turn controller asks for on the first send of a chat adopted from {@link session}. */
function sessionInput(chatId: string): EnsureExternalSessionInput {
  return {
    userId,
    chatId,
    environmentId: 'local',
    targetId: 'codex',
    canonicalWorkspacePath: '/work/repo',
    vendorAccountFingerprint: 'account-a',
    credentialHomeFingerprint: 'sha256:home-a',
    configuration: { level: 'default', routing: 'user', workspaceRoots: ['/work/repo'] },
  };
}

async function chatIds(): Promise<string[]> {
  const rows = await getDb()
    .selectFrom('chats')
    .select('id')
    .where('userId', '=', userId)
    .execute();
  return rows.map((row) => row.id);
}

/** A listing refusal the way the runtime client hands it over: the wire error is the cause. */
function listingRefusal(details: Record<string, string>): ToolArgumentError {
  return new ToolArgumentError('listing refused', {
    cause: new RemoteError('INTERNAL', 'listing refused', details),
  });
}

beforeEach(async () => {
  const user = await insertTestUser();
  userId = user.id;
});

describe('external native session listing', () => {
  it('asks the machine the sessions live on, filtered to one folder', async () => {
    const row = session();
    const { service, runtime } = serviceFor({
      runtime: { listSessions: () => ({ sessions: [row], nextCursor: 'page-2' }) },
    });

    const listing = await service.list({
      userId,
      environmentId: 'local',
      targetId: 'codex',
      workspacePath: '/work/repo',
    });

    expect(listing).toMatchObject({ ok: true, sessions: [row], nextCursor: 'page-2' });
    expect(runtime.calls.listSessions[0]).toMatchObject({
      targetId: 'codex',
      workspacePath: '/work/repo',
    });
  });

  it('does not offer a listing on a machine that has not attested isolation', async () => {
    // A picker would show another OS user's conversation titles, which is a
    // worse disclosure than sharing a credential.
    const { service, runtime } = serviceFor({ attested: false });

    const listing = await service.list({ userId, environmentId: 'local', targetId: 'codex' });

    expect(listing).toMatchObject({ ok: false, code: 'isolation-unproven' });
    expect(runtime.calls.listSessions).toHaveLength(0);
  });

  it('says a vendor has no listing rather than answering with an empty one', async () => {
    // Claude's shape: installed, signed in, and no `sessionListing` capability,
    // because its history is an internal format the vendor will not stabilize.
    const { service, runtime } = serviceFor({
      agents: [
        descriptor({
          targetId: 'claude',
          capabilities: NO_EXTERNAL_AGENT_CAPABILITIES,
        }),
      ],
    });

    const listing = await service.list({ userId, environmentId: 'local', targetId: 'claude' });

    expect(listing).toMatchObject({ ok: false, code: 'unsupported' });
    expect(runtime.calls.listSessions).toHaveLength(0);
  });

  it('waits for an adapter nobody has asked yet', async () => {
    const row = session();
    const { service } = serviceFor({
      adapter: 'slow',
      runtime: { listSessions: () => ({ sessions: [row] }) },
    });

    expect(await service.list({ userId, environmentId: 'local', targetId: 'codex' })).toEqual({
      ok: true,
      sessions: [row],
    });
  });

  it('asks to try again when the adapter does not answer, for listing and adoption', async () => {
    const { service, runtime } = serviceFor({ adapter: 'silent' });
    const refusal = {
      ok: false as const,
      code: 'not-ready' as const,
      message: 'This agent has not finished reporting what it can do here yet. Try again.',
    };

    expect(await service.list({ userId, environmentId: 'local', targetId: 'codex' })).toEqual(
      refusal
    );
    expect(await service.adopt({ userId, environmentId: 'local', session: session() })).toEqual(
      refusal
    );
    expect(runtime.calls.listSessions).toHaveLength(0);
  });

  it('passes on that an agent needs a folder to list, as its own refusal', async () => {
    const { service } = serviceFor({
      agents: [descriptor({ targetId: 'cursor' })],
      runtime: {
        listSessions: () => {
          throw listingRefusal({ kind: 'tool_argument', listing: 'workspace-required' });
        },
      },
    });

    await expect(
      service.list({ userId, environmentId: 'local', targetId: 'cursor' })
    ).resolves.toEqual({
      ok: false,
      code: 'workspace-required',
      message: 'This agent lists its sessions one folder at a time.',
    });
  });

  it('passes on that the installed CLI cannot list, as a refusal and not a failure', async () => {
    const { service } = serviceFor({
      agents: [descriptor({ targetId: 'cursor' })],
      runtime: {
        listSessions: () => {
          throw listingRefusal({ kind: 'tool_argument', listing: 'unsupported' });
        },
      },
    });

    await expect(
      service.list({ userId, environmentId: 'local', targetId: 'cursor' })
    ).resolves.toEqual({
      ok: false,
      code: 'unsupported',
      message: 'This agent does not publish a list of its own sessions.',
    });
  });

  it('does not read any other argument refusal as a missing folder', async () => {
    const { service } = serviceFor({
      runtime: {
        listSessions: () => {
          throw listingRefusal({ kind: 'tool_argument' });
        },
      },
    });

    await expect(
      service.list({ userId, environmentId: 'local', targetId: 'codex' })
    ).rejects.toThrow('listing refused');
  });

  it('answers one way for offline, deleted and somebody else"s machines', async () => {
    const { service } = serviceFor({
      unreachable: new EnvironmentUnavailableError(
        'unavailable',
        'Environment "someone-elses" was not found.'
      ),
    });

    const listing = await service.list({
      userId,
      environmentId: 'someone-elses',
      targetId: 'codex',
    });

    expect(listing).toEqual({
      ok: false,
      code: 'unreachable',
      message: 'The environment is unavailable.',
      reason: 'unavailable',
    });
  });

  it('does not classify an unnamed resolve failure as an unreachable environment', async () => {
    const { service } = serviceFor({ unreachable: new Error('offline') });

    const listing = await service.list({ userId, environmentId: 'local', targetId: 'codex' });

    expect(
      listing,
      `(list): expected code resolve-failed | received: ${JSON.stringify(listing)}`
    ).toMatchObject({ ok: false, code: 'resolve-failed' });
    expect(listing).not.toHaveProperty('reason');
  });
});

describe('external native session adoption', () => {
  afterEach(restoreRealtimeBus);

  it('tells every tab about the adopted chat, and nothing about a refused one', async () => {
    const bus = installRecordingRealtimeBus();
    const row = session();
    const { service } = serviceFor({ runtime: { listSessions: () => ({ sessions: [row] }) } });

    expect((await service.adopt({ userId, environmentId: 'local', session: row })).ok).toBe(true);
    expect(bus.chatListFramesFor(userId)).toHaveLength(1);

    // The lease refuses the second claim and rolls its chat back.
    await expect(
      service.adopt({ userId, environmentId: 'local', session: row })
    ).resolves.toMatchObject({ ok: false, code: 'held' });
    expect(bus.chatListFramesFor(userId)).toHaveLength(1);
  });

  it('creates a chat pointing at the vendor session, with a marker and no transcript', async () => {
    const row = session();
    const { service } = serviceFor({
      runtime: { listSessions: () => ({ sessions: [row] }) },
    });

    const adopted = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;

    expect(adopted.chat).toMatchObject({
      runner: { kind: 'external', targetId: 'codex' },
      workdir: '/work/repo',
    });

    // The native session id lives in the continuation, never in the runner the
    // client can see and set.
    await expect(readContinuation(adopted.chat.id, getDb())).resolves.toMatchObject({
      nativeSessionId: row.nativeSessionId,
      canonicalWorkspacePath: '/work/repo',
      vendorAccountFingerprint: 'account-a',
      pendingAdoption: true,
    });

    const messages = await getDb()
      .selectFrom('messages')
      .selectAll()
      .where('chatId', '=', adopted.chat.id)
      .execute();
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]?.parts ?? '[]')).toEqual([
      { type: 'system_event', event: EXTERNAL_SESSION_ADOPTED_EVENT, detail: 'codex' },
    ]);
  });

  it('refuses a session that vanished between the listing and the click, and creates no chat', async () => {
    const { service } = serviceFor({ runtime: { listSessions: () => ({ sessions: [] }) } });

    const adopted = await service.adopt({ userId, environmentId: 'local', session: session() });

    expect(adopted).toMatchObject({ ok: false, code: 'stale' });
    await expect(
      getDb().selectFrom('chats').selectAll().where('userId', '=', userId).execute()
    ).resolves.toEqual([]);
  });

  it('refuses a session that was written to since the picker rendered', async () => {
    // Somebody is using it — quite possibly in the terminal this feature exists
    // to continue from. Joining mid-sentence is the failure, not the refusal.
    const row = session();
    const { service } = serviceFor({
      runtime: {
        listSessions: () => ({ sessions: [{ ...row, updatedAtMs: 1_786_284_999_000 }] }),
      },
    });

    await expect(
      service.adopt({ userId, environmentId: 'local', session: row })
    ).resolves.toMatchObject({ ok: false, code: 'stale' });
  });

  it('refuses a session with no folder to run in', async () => {
    const { service } = serviceFor();
    const { workspacePath: _dropped, ...withoutWorkspace } = session();

    await expect(
      service.adopt({ userId, environmentId: 'local', session: withoutWorkspace })
    ).resolves.toMatchObject({ ok: false, code: 'no-workspace' });
  });

  it('refuses a second adoption while the lease is held, and leaves no orphan chat', async () => {
    const row = session();
    const { service } = serviceFor({
      runtime: { listSessions: () => ({ sessions: [row] }) },
    });

    const first = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(first.ok).toBe(true);

    const second = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(second).toMatchObject({ ok: false, code: 'held' });

    const chats = await getDb()
      .selectFrom('chats')
      .selectAll()
      .where('userId', '=', userId)
      .execute();
    expect(chats).toHaveLength(1);
  });

  it('refuses a session another chat has had open for longer than the lease lasts', async () => {
    let clock = 1_000;
    const row = session();
    const { service, sessions } = serviceFor({
      runtime: {
        nativeSessionId: row.nativeSessionId,
        listSessions: () => ({ sessions: [row] }),
      },
      now: () => clock,
    });
    const first = await service.adopt({ userId, environmentId: 'local', session: row });
    if (!first.ok) throw new Error(`expected an adopted chat | received: ${first.code}`);
    await sessions.ensureSession(sessionInput(first.chat.id));

    clock += 24 * 60 * 60_000;

    const second = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(second).toMatchObject({ ok: false, code: 'held' });
    expect(await chatIds()).toEqual([first.chat.id]);
  });

  it('refuses a live session MangoStudio started itself, which never had a lease', async () => {
    const row = session();
    const { service, sessions } = serviceFor({
      runtime: {
        nativeSessionId: row.nativeSessionId,
        listSessions: () => ({ sessions: [row] }),
      },
    });
    const chat = await createChat({ title: '', userId, environmentId: 'local' }, getDb());
    await sessions.ensureSession(sessionInput(chat.id));

    const adopted = await service.adopt({ userId, environmentId: 'local', session: row });

    expect(adopted).toMatchObject({ ok: false, code: 'held' });
    expect(await chatIds()).toEqual([chat.id]);
  });

  it('lets an expired lease be re-acquired', async () => {
    let clock = 1_000;
    const row = session();
    const { service } = serviceFor({
      runtime: { listSessions: () => ({ sessions: [row] }) },
      now: () => clock,
    });

    const first = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(first.ok).toBe(true);

    // Past the TTL: a hub that died holding a lease must not make the session
    // unadoptable for good.
    clock += 24 * 60 * 60_000;
    const second = await service.adopt({ userId, environmentId: 'local', session: row });
    expect(second.ok).toBe(true);
    if (!second.ok || !first.ok) return;

    await expect(
      readAdoptionLease(
        { environmentId: 'local', targetId: 'codex', nativeSessionId: row.nativeSessionId },
        getDb()
      )
    ).resolves.toMatchObject({ chatId: second.chat.id });
  });
});
