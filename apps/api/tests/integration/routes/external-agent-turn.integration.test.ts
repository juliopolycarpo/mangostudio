import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { Chat } from '@mangostudio/shared/chat';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { ExternalSteerResponse } from '@mangostudio/shared/external-agents';
import { EXTERNAL_WORKSPACE_TRUST_VERSION } from '@mangostudio/shared/external-agents';

import { getDb } from '../../../src/db/database';
import { EnvironmentUnavailableError } from '../../../src/lib/environment-unavailable';
import { getAppSettings } from '../../../src/modules/app-settings/application/app-settings-service';
import { AppSettingsConflict } from '../../../src/modules/app-settings/domain/app-settings-conflict';
import type { AnswerExternalApprovalResult } from '../../../src/modules/external-agents/application/external-approval-registry';
import type { ExternalTurnController } from '../../../src/modules/external-agents/application/external-turn-controller';
import type {
  ExternalTurnStreamResult,
  StreamExternalTurnInput,
} from '../../../src/modules/external-agents/application/external-turn-stream';
import { requiresWorkspaceTrust } from '../../../src/modules/external-agents/application/external-workspace-trust';
import { createExternalAgentTurnRoutes } from '../../../src/modules/external-agents/http/external-agent-turn-routes';
import { insertTestExternalChat, insertTestMessage, insertTestUser } from '../../support/factories';
import { createAuthenticatedApiTestApp } from '../../support/harness/create-api-test-app';
import { jsonRequest } from '../../support/harness/json-request';
import {
  installRecordingRealtimeBus,
  restoreRealtimeBus,
} from '../../support/mocks/recording-realtime-bus';

let restoreAuth: (() => void) | null = null;
let user = { id: '', name: '', email: '' };
let chatId = '';

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

/** Records what the route delegated, and answers with whatever the test needs. */
function stubController(result: AnswerExternalApprovalResult): {
  readonly controller: ExternalTurnController;
  readonly calls: Parameters<ExternalTurnController['answerApproval']>[0][];
} {
  const calls: Parameters<ExternalTurnController['answerApproval']>[0][] = [];
  return {
    calls,
    controller: {
      start: () => {
        throw new Error('the respond route must never start a turn');
      },
      answerApproval: (input) => {
        calls.push(input);
        return Promise.resolve(result);
      },
      steer: () => {
        throw new Error('the respond route must never steer a turn');
      },
    },
  };
}

/** Records what the steer route delegated, and answers with whatever the test needs. */
function stubSteerController(result: ExternalSteerResponse): {
  readonly controller: ExternalTurnController;
  readonly calls: Parameters<ExternalTurnController['steer']>[0][];
} {
  const calls: Parameters<ExternalTurnController['steer']>[0][] = [];
  return {
    calls,
    controller: {
      start: () => {
        throw new Error('the steer route must never start a turn');
      },
      answerApproval: () => {
        throw new Error('the steer route must never answer an approval');
      },
      steer: (input) => {
        calls.push(input);
        return Promise.resolve(result);
      },
    },
  };
}

async function insertExternalChat(
  workdir: string | null = '/work/repo',
  targetId: 'codex' | 'cursor' = 'codex'
): Promise<string> {
  const id = `chat-${crypto.randomUUID()}`;
  await insertTestExternalChat(user.id, {
    id,
    runnerTargetId: targetId,
    runnerPermissionLevel: 'full-access',
    runnerApprovalRouting: 'user',
    workdir,
  });
  return id;
}

/**
 * A runtime whose only job is to spell a path the way its machine would.
 *
 * `/work/repo` canonicalizes to `/canonical/work/repo` so a test cannot pass by
 * storing whatever the chat happened to carry: the grant has to match what the
 * turn's own canonicalization produces.
 */
function stubRuntimeClient() {
  return Promise.resolve({
    paths: { canonical: (input: string) => `/canonical${input}` },
  } as unknown as Awaited<
    ReturnType<typeof import('../../../src/services/runtime-client').getRuntimeClient>
  >);
}

/** A stub for the turn stream, recording what the review route handed it. */
function stubReviewStream(result: ExternalTurnStreamResult): {
  readonly streamExternalTurn: NonNullable<
    Parameters<typeof createExternalAgentTurnRoutes>[1]
  >['streamExternalTurn'];
  readonly calls: StreamExternalTurnInput[];
} {
  const calls: StreamExternalTurnInput[] = [];
  return {
    calls,
    streamExternalTurn: (input) => {
      calls.push(input);
      return Promise.resolve(result);
    },
  };
}

/** A controller no review route may reach: the stream owns that decision. */
const REVIEW_CONTROLLER: ExternalTurnController = {
  start: () => {
    throw new Error('the review route must never start a turn directly');
  },
  answerApproval: () => {
    throw new Error('the review route must never answer an approval');
  },
  steer: () => {
    throw new Error('the review route must never steer a turn');
  },
};

function mount(
  controller: ExternalTurnController,
  dependencies: Parameters<typeof createExternalAgentTurnRoutes>[1] = {
    resolveRuntimeClient: stubRuntimeClient,
  }
) {
  const { app, restore } = createAuthenticatedApiTestApp(
    user,
    createExternalAgentTurnRoutes(controller, dependencies)
  );
  restoreAuth = restore;
  return app;
}

beforeEach(async () => {
  const created = await insertTestUser();
  user = { id: created.id, name: 'External Turn User', email: `${created.id}@mangostudio.test` };
  chatId = await insertExternalChat();
});

describe('external agent approval route', () => {
  it('delegates the whole decision to the registry', async () => {
    const { controller, calls } = stubController({
      status: 'accepted',
      optionId: 'approve',
      idempotent: false,
    });
    const app = mount(controller);

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/respond`, 'POST', {
        requestId: 'req-1',
        optionId: 'approve',
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'accepted', optionId: 'approve' });
    expect(calls).toEqual([{ userId: user.id, chatId, requestId: 'req-1', optionId: 'approve' }]);
  });

  it('maps an unknown option to 400 and an unknown request to 404', async () => {
    const unknownOption = mount(
      stubController({ status: 'rejected', reason: 'unknown-option' }).controller
    );
    const optionResponse = await unknownOption.handle(
      jsonRequest(`/chats/${chatId}/external-agent/respond`, 'POST', {
        requestId: 'req-1',
        optionId: 'nope',
      })
    );
    expect(optionResponse.status).toBe(400);
    // The wire body is the rejection alone, unchanged by the per-status schemas.
    expect(await optionResponse.json()).toEqual({ status: 'rejected', reason: 'unknown-option' });
    restoreAuth?.();

    const unknownRequest = mount(
      stubController({ status: 'rejected', reason: 'not-found' }).controller
    );
    const requestResponse = await unknownRequest.handle(
      jsonRequest(`/chats/${chatId}/external-agent/respond`, 'POST', {
        requestId: 'gone',
        optionId: 'approve',
      })
    );
    expect(requestResponse.status).toBe(404);
    expect(await requestResponse.json()).toEqual({ status: 'rejected', reason: 'not-found' });
  });

  it('maps an expired or already-resolved approval to 409', async () => {
    const app = mount(stubController({ status: 'rejected', reason: 'expired' }).controller);
    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/respond`, 'POST', {
        requestId: 'req-1',
        optionId: 'approve',
      })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: 'rejected', reason: 'expired' });
  });
});

describe('external agent steer route', () => {
  it('delegates the whole decision to the controller, with the caller as userId', async () => {
    const { controller, calls } = stubSteerController({ accepted: true });
    const app = mount(controller);

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/steer`, 'POST', {
        clientMessageId: 'steer-1',
        text: 'actually use the existing helper',
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
    expect(calls).toEqual([
      {
        userId: user.id,
        chatId,
        clientMessageId: 'steer-1',
        text: 'actually use the existing helper',
      },
    ]);
  });

  it('maps every rejection reason to 409', async () => {
    for (const reasonCode of [
      'turn-already-completed',
      'not-supported',
      'session-lost',
      'turn-not-steerable',
    ] as const) {
      const refused = { accepted: false, reasonCode, recorded: true } as const;
      const app = mount(stubSteerController(refused).controller);
      const response = await app.handle(
        jsonRequest(`/chats/${chatId}/external-agent/steer`, 'POST', {
          clientMessageId: `steer-${reasonCode}`,
          text: 'hello',
        })
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(refused);
      restoreAuth?.();
    }
  });

  it('answers an unknown delivery with 200 and its own body, not a conflict', async () => {
    const app = mount(stubSteerController({ accepted: false, deliveryUnknown: true }).controller);
    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/steer`, 'POST', {
        clientMessageId: 'steer-unknown',
        text: 'hello',
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: false, deliveryUnknown: true });
  });

  it('rejects an empty steer body', async () => {
    const app = mount(stubSteerController({ accepted: true }).controller);
    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/steer`, 'POST', {
        clientMessageId: 'steer-1',
        text: '',
      })
    );
    expect(response.status).toBe(422);
  });
});

describe('fork with runner', () => {
  afterEach(restoreRealtimeBus);

  it('tells every tab the chat list changed', async () => {
    const bus = installRecordingRealtimeBus();
    const app = mount(
      stubController({ status: 'accepted', optionId: 'x', idempotent: false }).controller
    );

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/fork-with-runner`, 'POST', {
        runner: { kind: 'mangostudio', agentId: 'default' },
      })
    );

    expect(response.status).toBe(201);
    expect(bus.chatListFramesFor(user.id)).toHaveLength(1);
  });

  it('carries environment and workdir but no transcript, and leaves the source alone', async () => {
    await insertTestMessage(chatId, {
      id: `message-${crypto.randomUUID()}`,
      text: 'the original conversation',
      interactionMode: 'agent',
    });

    const app = mount(
      stubController({ status: 'accepted', optionId: 'x', idempotent: false }).controller
    );
    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/fork-with-runner`, 'POST', {
        runner: { kind: 'mangostudio', agentId: 'default' },
      })
    );

    expect(response.status).toBe(201);
    const { chat } = (await response.json()) as { chat: Chat };
    expect(chat.id).not.toBe(chatId);
    expect(chat.runner).toEqual({ kind: 'mangostudio', agentId: 'default' });
    expect(chat.workdir).toBe('/work/repo');
    expect(chat.environmentId).toBe('local');
    // A fork makes no permission choice of its own: the source's pair was vetted
    // for a different runner, which may not even support it.
    expect(chat.runnerPermissions).toEqual({});

    const forkedMessages = await getDb()
      .selectFrom('messages')
      .select('id')
      .where('chatId', '=', chat.id)
      .execute();
    expect(forkedMessages).toHaveLength(0);

    const source = await getDb()
      .selectFrom('chats')
      .select(['runnerKind', 'runnerTargetId', 'runnerPermissionLevel'])
      .where('id', '=', chatId)
      .executeTakeFirstOrThrow();
    expect(source).toEqual({
      runnerKind: 'external',
      runnerTargetId: 'codex',
      runnerPermissionLevel: 'full-access',
    });
  });

  it('creates no chat when the fork is refused', async () => {
    const app = mount(
      stubController({ status: 'accepted', optionId: 'x', idempotent: false }).controller
    );
    const before = await getDb().selectFrom('chats').select('id').execute();

    const response = await app.handle(
      // `AgentIdSchema` rejects this, so the request never reaches the insert.
      jsonRequest(`/chats/${chatId}/fork-with-runner`, 'POST', {
        runner: { kind: 'mangostudio', agentId: 'not a valid agent id' },
      })
    );

    expect(response.status).not.toBe(201);
    const after = await getDb().selectFrom('chats').select('id').execute();
    expect(after).toHaveLength(before.length);
  });

  it('refuses to fork a chat the caller does not own', async () => {
    const other = await insertTestUser();
    const foreignChatId = `chat-${crypto.randomUUID()}`;
    await insertTestExternalChat(other.id, {
      id: foreignChatId,
      title: 'someone else',
      workdir: '/elsewhere',
    });

    const app = mount(
      stubController({ status: 'accepted', optionId: 'x', idempotent: false }).controller
    );
    const response = await app.handle(
      jsonRequest(`/chats/${foreignChatId}/fork-with-runner`, 'POST', {
        runner: { kind: 'external', targetId: 'cursor' },
      })
    );
    expect(response.status).toBe(404);
  });
});

describe('trusting a workspace for an external agent', () => {
  const anyController = () =>
    stubController({ status: 'accepted', optionId: 'x', idempotent: false }).controller;

  /**
   * The scope a refusal would have disclosed for these fixtures.
   *
   * Sent on every grant: the endpoint checks the answer against the question,
   * so a request that carries no scope carries no consent to check.
   */
  const trustBody = (targetId: 'cursor' | 'codex' = 'cursor') => ({
    workspacePath: '/canonical/work/repo',
    targetId,
    environmentId: 'local',
  });

  it('records the canonical path the runtime spells, not the one the chat stored', async () => {
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    const app = mount(anyController());

    const response = await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ workspacePath: '/canonical/work/repo' });

    const settings = await getAppSettings(getDb(), user.id);
    expect(settings.externalAgentSettings.workspaceTrust).toEqual([
      {
        targetId: 'cursor',
        environmentId: 'local',
        workspacePath: '/canonical/work/repo',
        version: EXTERNAL_WORKSPACE_TRUST_VERSION,
        acceptedAt: expect.any(Number),
      },
    ]);
  });

  it('returns a settings conflict without silently retrying a workspace grant', async () => {
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    let grants = 0;
    const app = mount(anyController(), {
      resolveRuntimeClient: stubRuntimeClient,
      grantWorkspaceTrust: () => {
        grants += 1;
        return Promise.reject(new AppSettingsConflict());
      },
    });
    const response = await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: ERROR_CODES.CONFLICT });
    expect(grants).toBe(1);
  });

  it('turns the recorded grant into a turn the gate lets through', async () => {
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    const scope = {
      userId: user.id,
      targetId: 'cursor' as const,
      environmentId: 'local',
      workspacePath: '/canonical/work/repo',
    };
    expect(await requiresWorkspaceTrust(scope, getDb())).toBe(true);

    const app = mount(anyController());
    await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );

    expect(await requiresWorkspaceTrust(scope, getDb())).toBe(false);
    // The grant is one directory on one machine, never a blanket.
    expect(
      await requiresWorkspaceTrust({ ...scope, workspacePath: '/canonical/elsewhere' }, getDb())
    ).toBe(true);
  });

  it('never asks about a vendor that has not declared what it loads', async () => {
    // The chat inserted by `beforeEach` is Codex, which is not on the list.
    expect(
      await requiresWorkspaceTrust(
        {
          userId: user.id,
          targetId: 'codex',
          environmentId: 'local',
          workspacePath: '/canonical/work/repo',
        },
        getDb()
      )
    ).toBe(false);
  });

  it('stores nothing for a vendor the gate never consults', async () => {
    // The list is capped, so a row `requiresWorkspaceTrust` will never read is
    // not merely useless: it evicts a grant somebody actually gave, and the
    // user pays for it with a re-prompt on the vendor that does need one.
    const codexChatId = await insertExternalChat('/work/repo', 'codex');
    const app = mount(anyController());

    const response = await app.handle(
      jsonRequest(
        `/chats/${codexChatId}/external-agent/trust-workspace`,
        'POST',
        trustBody('codex')
      )
    );

    expect(response.status).toBe(200);
    const settings = await getAppSettings(getDb(), user.id);
    expect(settings.externalAgentSettings.workspaceTrust).toEqual([]);
  });

  it('refuses a grant for a scope the dialog did not show', async () => {
    // The dialog names one folder, on one machine, for one vendor. If any of
    // the three changed while it was open — the chat edited from another tab —
    // recording the grant would apply the user's consent to a workspace they
    // were never shown, and the retry would start the vendor in it.
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    const app = mount(anyController());

    const stale = [
      { ...trustBody(), workspacePath: '/canonical/somewhere/else' },
      { ...trustBody(), targetId: 'codex' },
      { ...trustBody(), environmentId: 'build-server' },
    ];

    for (const body of stale) {
      const response = await app.handle(
        jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', body)
      );
      expect(response.status).toBe(409);
    }

    const settings = await getAppSettings(getDb(), user.id);
    expect(settings.externalAgentSettings.workspaceTrust).toEqual([]);
  });

  it('refuses a chat with no folder chosen', async () => {
    const cursorChatId = await insertExternalChat(null, 'cursor');
    const app = mount(anyController());

    const response = await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );
    expect(response.status).toBe(400);
  });

  it('refuses a chat the caller does not own', async () => {
    const other = await insertTestUser();
    const foreignChatId = `chat-${crypto.randomUUID()}`;
    await insertTestExternalChat(other.id, {
      id: foreignChatId,
      title: 'someone else',
      runnerTargetId: 'cursor',
      workdir: '/elsewhere',
    });

    const app = mount(anyController());
    const response = await app.handle(
      jsonRequest(`/chats/${foreignChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );
    expect(response.status).toBe(404);
  });

  it('says the machine is unreachable rather than trusting a path it could not spell', async () => {
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    const app = mount(anyController(), {
      resolveRuntimeClient: () => Promise.reject(new Error('runtime is offline')),
    });

    const response = await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );

    expect(response.status).toBe(503);
    // An error the manager did not classify keeps the generic answer.
    expect(await response.json()).toMatchObject({ code: 'PROVIDER_ERROR' });
    const settings = await getAppSettings(getDb(), user.id);
    expect(settings.externalAgentSettings.workspaceTrust).toEqual([]);
  });

  it('answers ENVIRONMENT_UNAVAILABLE with the reason when the manager refused the connect', async () => {
    const cursorChatId = await insertExternalChat('/work/repo', 'cursor');
    const app = mount(anyController(), {
      resolveRuntimeClient: () =>
        Promise.reject(new EnvironmentUnavailableError('stopped-retrying', 'raw /run/x.sock')),
    });

    const response = await app.handle(
      jsonRequest(`/chats/${cursorChatId}/external-agent/trust-workspace`, 'POST', trustBody())
    );
    const text = await response.text();

    expect(
      response.status,
      `(trust-workspace): expected status 503 | received: ${response.status} ${text}`
    ).toBe(503);
    expect(JSON.parse(text)).toMatchObject({
      code: 'ENVIRONMENT_UNAVAILABLE',
      details: { reason: 'stopped-retrying' },
    });
    expect(text).not.toContain('/run/x.sock');
  });
});

describe('external agent review route', () => {
  const REVIEW_BODY = { target: { type: 'uncommittedChanges' as const } };

  function sseResponse(): Response {
    return new Response('data: {"type":"done","done":true}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }

  it("runs the review through the send path, with no prompt of the caller's", async () => {
    const stream = stubReviewStream({ ok: true, response: sseResponse() });
    const app = mount(REVIEW_CONTROLLER, {
      resolveRuntimeClient: stubRuntimeClient,
      streamExternalTurn: stream.streamExternalTurn,
    });

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/review`, 'POST', {
        ...REVIEW_BODY,
        displayPrompt: 'Review my changes',
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') ?? '').toContain('text/event-stream');
    expect(stream.calls[0]).toMatchObject({
      userId: user.id,
      chatId,
      // The caption the action was rendered with, persisted as the user
      // message; it is not input, and the vendor never sees it.
      prompt: 'Review my changes',
      attachmentIds: [],
      review: REVIEW_BODY,
    });
  });

  it('captions the turn itself when the caller supplied no wording', async () => {
    // Reachable outside the browser, where there is no chosen language to
    // honour: a review still has to say what it was.
    const stream = stubReviewStream({ ok: true, response: sseResponse() });
    const app = mount(REVIEW_CONTROLLER, {
      resolveRuntimeClient: stubRuntimeClient,
      streamExternalTurn: stream.streamExternalTurn,
    });

    await app.handle(jsonRequest(`/chats/${chatId}/external-agent/review`, 'POST', REVIEW_BODY));

    expect(stream.calls[0]?.prompt).toBe('Review my uncommitted changes.');
  });

  it('answers a workspace with no repository with its own typed code', async () => {
    const stream = stubReviewStream({
      ok: false,
      failure: {
        kind: 'review-requires-git',
        message: 'This folder is not a Git repository, so there are no changes to review.',
      },
    });
    const app = mount(REVIEW_CONTROLLER, {
      resolveRuntimeClient: stubRuntimeClient,
      streamExternalTurn: stream.streamExternalTurn,
    });

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/review`, 'POST', REVIEW_BODY)
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: ERROR_CODES.EXTERNAL_REVIEW_REQUIRES_GIT,
    });
  });

  it('refuses a target the contract does not define', async () => {
    // A discriminated union with one member: a client asking for a branch or a
    // commit review is refused by the schema rather than reaching a vendor.
    const stream = stubReviewStream({ ok: true, response: sseResponse() });
    const app = mount(REVIEW_CONTROLLER, {
      resolveRuntimeClient: stubRuntimeClient,
      streamExternalTurn: stream.streamExternalTurn,
    });

    const response = await app.handle(
      jsonRequest(`/chats/${chatId}/external-agent/review`, 'POST', {
        target: { type: 'baseBranch', branch: 'main' },
      })
    );

    expect(response.status).toBe(422);
    expect(stream.calls).toHaveLength(0);
  });

  it('answers 404 for a chat this user does not own', async () => {
    const stream = stubReviewStream({ ok: true, response: sseResponse() });
    const app = mount(REVIEW_CONTROLLER, {
      resolveRuntimeClient: stubRuntimeClient,
      streamExternalTurn: stream.streamExternalTurn,
    });

    const response = await app.handle(
      jsonRequest('/chats/chat-that-is-not-theirs/external-agent/review', 'POST', REVIEW_BODY)
    );

    expect(response.status).toBe(404);
    expect(stream.calls).toHaveLength(0);
  });
});
