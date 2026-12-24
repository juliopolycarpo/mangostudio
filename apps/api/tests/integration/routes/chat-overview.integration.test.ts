import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  type ChatOverview,
  ChatOverviewSchema,
  type ChatRunnerConfiguration,
  PAGE_LIMIT_DEFAULT,
} from '@mangostudio/shared/chat';
import Value from 'typebox/value';

import { chatRoutes } from '../../../src/modules/chats/http/chat-routes';
import {
  insertTestChat,
  insertTestExternalChat,
  insertTestUser,
  type UserFixture,
} from '../../support/factories';
import {
  createApiTestApp,
  createAuthenticatedApiTestApp,
} from '../../support/harness/create-api-test-app';

const DAY_MS = 86_400_000;
const CODEX: ChatRunnerConfiguration = { kind: 'external', targetId: 'codex' };
const MANGO: ChatRunnerConfiguration = { kind: 'mangostudio', agentId: 'default' };

let user: UserFixture;
let restoreAuth: (() => void) | null = null;

beforeEach(async () => {
  user = await insertTestUser();
});

afterEach(() => {
  restoreAuth?.();
  restoreAuth = null;
});

async function readOverview(): Promise<ChatOverview> {
  const { app, restore } = createAuthenticatedApiTestApp(user, chatRoutes);
  restoreAuth = restore;
  const response = await app.handle(new Request('http://localhost/chats/overview'));
  const body: unknown = await response.json();
  expect(response.status, `expected 200 | received: ${JSON.stringify(body)}`).toBe(200);
  expect(Value.Check(ChatOverviewSchema, body)).toBe(true);
  return body as ChatOverview;
}

/** Inserts a chat last active `daysAgo` days ago, run by MangoStudio unless Codex is named. */
function chatActive(
  daysAgo: number,
  overrides: Parameters<typeof insertTestChat>[1],
  runner: ChatRunnerConfiguration = MANGO
) {
  const insert = runner === CODEX ? insertTestExternalChat : insertTestChat;
  return insert(user.id, { updatedAt: Date.now() - daysAgo * DAY_MS, ...overrides });
}

describe('GET /chats/overview', () => {
  it('counts every chat, past the first page of the chat list', async () => {
    const total = PAGE_LIMIT_DEFAULT + 3;
    for (let index = 0; index < total; index += 1) {
      await chatActive(1, { workdir: '/srv/mango' });
    }

    const { folders, weeklySessions } = await readOverview();

    expect(folders.map((folder) => folder.sessionCount)).toEqual([total]);
    expect(weeklySessions).toEqual({ mangostudio: total });
  });

  it('lists folders by last activity, each with its latest chat and its harnesses', async () => {
    await chatActive(5, { title: 'Old', workdir: '/srv/mango' });
    await chatActive(3, { title: 'Other', workdir: '/srv/lsp' });
    const latest = await chatActive(1, { title: 'New', workdir: '/srv/mango' }, CODEX);
    await chatActive(4, { title: 'Older codex', workdir: '/srv/mango' }, CODEX);
    await chatActive(0, { title: 'No folder', workdir: null });

    const { folders } = await readOverview();

    expect(folders).toEqual([
      {
        environmentId: 'local',
        workdir: '/srv/mango',
        sessionCount: 3,
        latestChat: { id: latest.id, title: 'New' },
        runners: [CODEX, MANGO],
      },
      expect.objectContaining({ workdir: '/srv/lsp', sessionCount: 1, runners: [MANGO] }),
    ]);
  });

  it('keeps the same path on two machines apart', async () => {
    await chatActive(1, { workdir: '/srv/mango' });
    await chatActive(2, { workdir: '/srv/mango', environmentId: 'env-remote' });

    const { folders } = await readOverview();

    expect(folders.map((folder) => folder.environmentId)).toEqual(['local', 'env-remote']);
  });

  it('counts only the last seven days per harness, chats without a folder included', async () => {
    await chatActive(1, { workdir: null }, CODEX);
    await chatActive(6, { workdir: '/srv/mango' }, CODEX);
    await chatActive(8, { workdir: '/srv/mango' }, CODEX);
    await chatActive(8, { workdir: '/srv/mango' });

    expect((await readOverview()).weeklySessions).toEqual({ codex: 2 });
  });

  it('leaves out the chats of another account', async () => {
    const other = await insertTestUser();
    await insertTestChat(other.id, { workdir: '/srv/theirs' });

    expect(await readOverview()).toEqual({ folders: [], weeklySessions: {} });
  });

  it('requires authentication', async () => {
    const response = await createApiTestApp(chatRoutes).handle(
      new Request('http://localhost/chats/overview')
    );
    expect(response.status).toBe(401);
  });
});
