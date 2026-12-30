import { describe, expect, it } from 'bun:test';

import { fixtures } from '@mangostudio/shared/test-utils';

import { getDb } from '../../../src/db/database';
import { chatSearchKey } from '../../../src/modules/chats/domain/chat-search-key';
import {
  insertTestChat,
  insertTestConnector,
  insertTestExternalChat,
  insertTestMessage,
  insertTestUser,
  makeTestIdentity,
} from '../../support/factories';

function storedChat(id: string) {
  return getDb().selectFrom('chats').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

describe('test factories', () => {
  it('keeps named identities unique across fixture sequence resets', () => {
    fixtures.seed(42);
    const first = makeTestIdentity('fixture-reset', 'First');
    fixtures.seed(42);
    const second = makeTestIdentity('fixture-reset', 'Second');
    expect(first.id).not.toBe(second.id);
    expect(first.email).toBe(`${first.id}@mangostudio.test`);
    expect(second.email).toBe(`${second.id}@mangostudio.test`);
  });

  it('persists related rows while preserving Unicode and long overrides', async () => {
    const text = '雪 café 🥭\n../folder\\name '.repeat(200);
    const user = await insertTestUser(makeTestIdentity('fixture-persistence', text));
    const chat = await insertTestChat(user.id, { title: text });
    const connector = await insertTestConnector(user.id, {
      name: text,
      enabledModels: ['fixture-model'],
    });
    const storedUser = await getDb()
      .selectFrom('user')
      .selectAll()
      .where('id', '=', user.id)
      .executeTakeFirstOrThrow();
    const storedChat = await getDb()
      .selectFrom('chats')
      .selectAll()
      .where('id', '=', chat.id)
      .executeTakeFirstOrThrow();
    const storedConnector = await getDb()
      .selectFrom('secret_metadata')
      .selectAll()
      .where('id', '=', connector.id)
      .executeTakeFirstOrThrow();
    expect(storedUser.name).toBe(text);
    expect(storedChat).toMatchObject({ userId: user.id, title: text });
    expect(storedChat.updatedAt).toBeGreaterThanOrEqual(storedChat.createdAt);
    expect(storedConnector).toMatchObject({
      userId: user.id,
      name: text,
      enabledModels: '["fixture-model"]',
    });
  });

  it('stores any chat column and computes the search text from the row', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id, {
      title: 'Configuração',
      workdir: '/srv/Relatório',
      updatedAt: 7,
    });

    expect(chat).toEqual({ id: chat.id, title: 'Configuração', userId: user.id });
    expect(await storedChat(chat.id)).toMatchObject({
      workdir: '/srv/Relatório',
      updatedAt: 7,
      runnerKind: 'mangostudio',
      runnerAgentId: 'default',
      searchText: chatSearchKey({
        title: 'Configuração',
        workdir: '/srv/Relatório',
        runnerKind: 'mangostudio',
        runnerTargetId: null,
      }),
    });
  });

  it('stores an external chat without a hub agent, and lets an override win', async () => {
    const user = await insertTestUser();
    const codex = await insertTestExternalChat(user.id, { title: 'one' });
    const cursor = await insertTestExternalChat(user.id, {
      runnerTargetId: 'cursor',
      workdir: '/w',
    });

    expect(await storedChat(codex.id)).toMatchObject({
      runnerKind: 'external',
      runnerAgentId: null,
      runnerTargetId: 'codex',
      runnerPermissionLevel: null,
      workdir: '/work/repo',
      environmentId: 'local',
      searchText: 'one\nrepo\ncodex',
    });
    expect(await storedChat(cursor.id)).toMatchObject({ runnerTargetId: 'cursor', workdir: '/w' });
  });

  it('stores a finished user message by default and returns its id', async () => {
    const user = await insertTestUser();
    const chat = await insertTestChat(user.id);
    const plain = await insertTestMessage(chat.id);
    const reply = await insertTestMessage(chat.id, { id: 'given', role: 'ai', isGenerating: true });

    expect(reply).toBe('given');
    const rows = await getDb()
      .selectFrom('messages')
      .select(['id', 'role', 'text', 'isGenerating', 'interactionMode'])
      .where('chatId', '=', chat.id)
      .execute();
    expect(new Map(rows.map((row) => [row.id, row]))).toEqual(
      new Map([
        [plain, { id: plain, role: 'user', text: '', isGenerating: 0, interactionMode: 'chat' }],
        [reply, { id: reply, role: 'ai', text: '', isGenerating: 1, interactionMode: 'chat' }],
      ])
    );
  });

  it('derives default user emails from generated ids and preserves an explicit email', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    const explicit = await insertTestUser({ email: 'explicit@mangostudio.test' });

    expect(first.email).toBe(`${first.id}@mangostudio.test`);
    expect(second.email).toBe(`${second.id}@mangostudio.test`);
    expect(first.email).not.toBe(second.email);
    expect(explicit.email).toBe('explicit@mangostudio.test');
  });
});
