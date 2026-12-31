import { fixtures } from '@mangostudio/shared/test-utils';
import type { SecretSource } from '@mangostudio/shared/types';
import type { Insertable } from 'kysely';

import { getDb } from '../../../src/db/database';
import type { Database } from '../../../src/db/types';
import { chatSearchKey } from '../../../src/modules/chats/domain/chat-search-key';
import {
  type CreateMessageData,
  insertMessage,
} from '../../../src/modules/messages/infrastructure/message-repository';

export interface UserFixture {
  id: string;
  name: string;
  email: string;
}

export interface ChatFixture {
  id: string;
  title: string;
  userId: string;
}

export interface ConnectorFixture {
  id: string;
  name: string;
  provider: string;
  enabledModels: string[];
  userId: string;
  source: SecretSource;
}

let identitySeq = 0;

/**
 * Mint a fresh identity *without* inserting it, for suites whose rows are keyed
 * by user id and whose tables nothing truncates between tests. A test that
 * writes `user_app_settings` under a fixed id is read back by the next test in
 * the same file; a per-test id namespaces those rows instead of enumerating the
 * tables to truncate, so a test that starts writing a new one cannot reopen the
 * hole.
 *
 * The counter is module-level, so ids stay unique across the files that share
 * one module graph in the unisolated `api-integration` lane. Prefer
 * `insertTestUser` when the suite also needs the `user` row itself.
 * // Usage: const user = makeTestIdentity('app-settings-user', 'App Settings User');
 */
export function makeTestIdentity(prefix: string, name: string): UserFixture {
  identitySeq += 1;
  return {
    id: `${prefix}-${identitySeq}`,
    name,
    email: `${prefix}-${identitySeq}@mangostudio.test`,
  };
}

/**
 * Creates a user row in the test database with a generated name and an email
 * tied uniquely to its id. Returns the inserted user so it can be passed to
 * createAuthenticatedApiTestApp.
 * // Usage: const user = await insertTestUser({ name: 'Test User' });
 */
export async function insertTestUser(overrides: Partial<UserFixture> = {}): Promise<UserFixture> {
  const id = overrides.id ?? fixtures.uuid();
  const user: UserFixture = {
    id,
    name: fixtures.name(),
    email: `${id}@mangostudio.test`,
    ...overrides,
  };

  await getDb()
    .insertInto('user')
    .values({
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: 0,
      image: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .execute();

  return user;
}

/**
 * Idempotently give already-named identities a `user` row, so a route that
 * persists something owned by one of them clears the foreign keys pointing at
 * `user.id` (`secret_metadata`'s among them).
 *
 * `insertTestUser` mints its own id and throws on a second call; this takes the
 * caller's fixed identities and is a no-op the second time, so two `describe`
 * blocks that legitimately share one can both ask for it.
 * // Usage: beforeAll(() => ensureTestUsers(OPENAI_PROJ_USER));
 */
export async function ensureTestUsers(...users: readonly UserFixture[]): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();
  for (const user of users) {
    await db
      .insertInto('user')
      .values({
        id: user.id,
        name: user.name,
        email: user.email,
        emailVerified: 0,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }
}

/** Any chat column a test may set; `searchText` always follows from the others. */
type TestChatColumns = Omit<Partial<Insertable<Database['chats']>>, 'searchText' | 'userId'>;

/**
 * Creates a chat row in the test database with generated fixture data. The
 * overrides may set any column, and `searchText` is computed from the row that
 * results. Returns the inserted chat so tests can reference its id in request
 * bodies.
 * // Usage: const chat = await insertTestChat(user.id, { workdir });
 */
export async function insertTestChat(
  userId: string,
  overrides: TestChatColumns = {}
): Promise<ChatFixture> {
  const {
    id = fixtures.uuid(),
    title = fixtures.words(3),
    workdir = null,
    runnerKind = 'mangostudio',
    runnerAgentId = 'default',
    runnerTargetId = null,
    ...columns
  } = overrides;

  await getDb()
    .insertInto('chats')
    .values({
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      model: null,
      ...columns,
      id,
      title,
      userId,
      workdir,
      runnerKind,
      runnerAgentId,
      runnerTargetId,
      searchText: chatSearchKey({ title, workdir, runnerKind, runnerTargetId }),
    })
    .execute();

  return { id, title, userId };
}

/**
 * Creates a chat a vendor's agent runs: Codex on the Local environment in
 * `/work/repo`, with no permissions chosen, unless the overrides say otherwise.
 * // Usage: const chat = await insertTestExternalChat(user.id, { runnerTargetId: 'cursor' });
 */
export function insertTestExternalChat(
  userId: string,
  overrides: TestChatColumns = {}
): Promise<ChatFixture> {
  return insertTestChat(userId, {
    runnerKind: 'external',
    runnerAgentId: null,
    runnerTargetId: 'codex',
    workdir: '/work/repo',
    environmentId: 'local',
    ...overrides,
  });
}

/**
 * Creates a message row through the production insert and returns its id. The
 * default is a finished, empty user message in chat mode.
 * // Usage: const messageId = await insertTestMessage(chat.id, { role: 'ai', text: 'Hi' });
 */
export async function insertTestMessage(
  chatId: string,
  overrides: Partial<Omit<CreateMessageData, 'chatId'>> = {}
): Promise<string> {
  const id = overrides.id ?? fixtures.uuid();
  await insertMessage(
    {
      role: 'user',
      text: '',
      timestamp: Date.now(),
      isGenerating: false,
      interactionMode: 'chat',
      ...overrides,
      id,
      chatId,
    },
    getDb(),
    // Seeded as given: tests build ties and older rows on purpose.
    { keepTimestamp: true }
  );
  return id;
}

/**
 * Creates a configured connector row so provider routing resolves the given
 * models for the user. Tests that register a fake provider need this row;
 * without it the streaming routes reject the model as unavailable.
 * // Usage: await insertTestConnector(user.id, { enabledModels: ['test-model'] });
 */
export async function insertTestConnector(
  userId: string,
  overrides: Partial<ConnectorFixture> = {}
): Promise<ConnectorFixture> {
  const connector: ConnectorFixture = {
    id: fixtures.uuid(),
    name: fixtures.companyName(),
    provider: 'openai-compatible',
    enabledModels: [],
    userId,
    source: 'config-file',
    ...overrides,
  };
  const now = Date.now();

  await getDb()
    .insertInto('secret_metadata')
    .values({
      id: connector.id,
      name: connector.name,
      provider: connector.provider,
      configured: 1,
      source: connector.source,
      maskedSuffix: null,
      updatedAt: now,
      lastValidatedAt: now,
      lastValidationError: null,
      enabledModels: JSON.stringify(connector.enabledModels),
      userId: connector.userId,
      baseUrl: null,
      organizationId: null,
      projectId: null,
    })
    .execute();

  return connector;
}

/** Turns the external API on for `userId` by writing app settings directly. */
export async function enableExternalApi(userId: string): Promise<void> {
  const now = Date.now();
  await getDb()
    .insertInto('user_app_settings')
    .values({
      id: `external-api-settings-${userId}`,
      userId,
      settingsJson: JSON.stringify({ externalApiSettings: { enabled: true } }),
      createdAt: now,
      updatedAt: now,
    })
    .execute();
}

/** Like `insertTestChat`, for a caller that only needs the new chat's id. */
export async function insertTestChatId(
  userId: string,
  overrides: TestChatColumns = {}
): Promise<string> {
  const chat = await insertTestChat(userId, overrides);
  return chat.id;
}
