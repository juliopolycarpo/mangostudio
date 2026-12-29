/**
 * Deleting an account next to one that stays, over the real rows, key files and
 * files on disk. The keychain is the in-memory store the hub's own steps are handed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SecretSource } from '@mangostudio/shared/types';
import { hashPassword } from 'better-auth/crypto';
import type { Elysia } from 'elysia';

import { sessionConnections } from '../../../../src/auth';
import { getDb } from '../../../../src/db/database';
import { eraseDeletedText } from '../../../../src/db/erase-deleted-text';
import { databaseCopiesDir, listDatabaseCopies } from '../../../../src/db/pre-migration-copy';
import { SYSTEM_OWNER_USER_ID } from '../../../../src/db/system-owner';
import { hasAccountWork, isAccountClosed } from '../../../../src/lib/account-gate';
import { getConfig, getConfigEnvFilePath, loadConfigForTest } from '../../../../src/lib/config';
import { getInstallLogPath } from '../../../../src/lib/mango-paths';
import { readTomlStringSections } from '../../../../src/lib/toml';
import { finishAccountDeletions } from '../../../../src/modules/accounts/application/account-leftovers';
import {
  AccountKeyNotRemovedError,
  removeAccountSecrets,
} from '../../../../src/modules/accounts/application/account-secrets';
import {
  deleteAccount,
  type DeleteAccountDeps,
  previewAccountDeletion,
} from '../../../../src/modules/accounts/application/delete-account';
import { addConnector } from '../../../../src/modules/connectors/application/add-connector';
import { listConnectors } from '../../../../src/modules/connectors/application/list-connectors';
import type { ChatGptTokenBundle } from '../../../../src/modules/connectors/infrastructure/chatgpt/oauth-client';
import {
  createChatGptTokenService,
  getChatGptTokenService,
  setChatGptTokenServiceForTests,
} from '../../../../src/modules/connectors/infrastructure/chatgpt/token-service';
import {
  checkpointBlobExists,
  storeCheckpointBlob,
} from '../../../../src/modules/file-checkpoints/infrastructure/checkpoint-blob-store';
import { registerActiveTurn } from '../../../../src/modules/generation/application/active-turn-registry';
import {
  buildToolImagePath,
  writeToolImage,
} from '../../../../src/modules/tool-identity/infrastructure/tool-image-storage';
import { apiKeyAsSession, apiKeyConnections } from '../../../../src/plugins/api-key-connections';
import { requireAuth } from '../../../../src/plugins/auth-middleware';
import { runMigrations } from '../../../../src/server/migrations';
import { mcpEnvSecrets } from '../../../../src/services/mcp/mcp-secret-bundle';
import {
  getProviderObservabilityMetrics,
  recordProviderTurn,
} from '../../../../src/services/providers/core/provider-observability';
import { runtimeTokenDescriptor } from '../../../../src/services/runtime-client/runtime-token-secrets';
import type { SecretStore } from '../../../../src/services/secret-store/store';
import { createUsableApiKey } from '../../../support/api-key-fixture';
import { makeOpenAISuccessFetch, withFetch } from '../../../support/connectors';
import {
  insertTestChat,
  insertTestConnector,
  insertTestMessage,
  insertTestUser,
} from '../../../support/factories';
import {
  type GeneratedImageDirectory,
  insertImageMessage,
  useGeneratedImageDirectory,
} from '../../../support/generated-image-fixtures';
import { createAuthenticatedApiTestApp } from '../../../support/harness/create-api-test-app';
import { ObservedFileDatabase } from '../../../support/observed-file-database';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { BASE_TEST_AUTH } from '../../../support/setup/test-environment';
import { waitUntil } from '../../../support/wait-until';

const PASSWORD = 'correct-horse-battery-staple';
const BYTES = new Uint8Array([1, 2, 3]);

/** A keychain in memory that can refuse to delete, or not answer at all. */
class FakeKeychain implements SecretStore {
  readonly values = new Map<string, string>();
  locked = false;
  /** What a locked keychain and a machine without one look like to the hub. */
  silent = false;
  isAvailable = () => Promise.resolve(!this.silent);
  getSecret = ({ name }: { name: string }) => Promise.resolve(this.values.get(name) ?? null);
  setSecret = ({ name }: { name: string }, value: string) => {
    this.values.set(name, value);
    return Promise.resolve();
  };
  deleteSecret = ({ name }: { name: string }) =>
    this.locked || this.silent
      ? Promise.reject(new Error('the keychain is locked'))
      : Promise.resolve(this.values.delete(name));
}

let images: GeneratedImageDirectory;
let directory: string;
let keychain: FakeKeychain;
let deps: Partial<DeleteAccountDeps>;
const createdUserIds: string[] = [];

beforeEach(async () => {
  await getDb().deleteFrom('account_deletions').execute();
  images = useGeneratedImageDirectory();
  directory = mkdtempSync(join(tmpdir(), 'delete-account-'));
  loadConfigForTest({
    auth: { ...BASE_TEST_AUTH },
    images: { dir: images.dir },
    uploads: { dir: join(directory, 'uploads') },
    checkpoints: { ...getConfig().checkpoints, dir: join(directory, 'checkpoints') },
    configFilePath: join(directory, 'config.toml'),
    database: { ...getConfig().database, path: join(directory, 'database.sqlite') },
    toolImages: { dir: join(directory, 'tool-images') },
  });
  keychain = new FakeKeychain();
  deps = {
    removeSecrets: (db, userId) => removeAccountSecrets(db, userId, keychain),
    // The default asks this machine's own keychain.
    finishLeftovers: (db) => finishAccountDeletions(db, keychain),
  };
});

afterEach(async () => {
  images.cleanup();
  await getDb().deleteFrom('user').where('id', 'in', createdUserIds.splice(0)).execute();
  removeFixtureDirSync({ role: 'delete-account', path: directory });
});

const addKey = (userId: string, name: string, source: SecretSource) =>
  withFetch(makeOpenAISuccessFetch(globalThis.fetch), () =>
    addConnector(userId, { name, apiKey: `sk-live-${name}`, source, provider: 'openai' })
  );

const storedKeys = () =>
  Object.keys(readTomlStringSections(getConfig().configFilePath).openai_api_keys ?? {});

/** The deletions that still name something to remove. */
const unfinished = () =>
  getDb()
    .selectFrom('account_deletions')
    .select('leftoversJson')
    .where('leftoversJson', 'is not', null)
    .execute();

async function createPlainAccount() {
  const now = new Date().toISOString();
  const { id: userId } = await insertTestUser();
  createdUserIds.push(userId);
  await getDb()
    .insertInto('account')
    .values({
      id: crypto.randomUUID(),
      accountId: userId,
      providerId: 'credential',
      userId,
      password: await hashPassword(PASSWORD),
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  return { userId, owner: { userId, sessionId: crypto.randomUUID() } };
}

async function addMcpServer(userId: string, environmentId: string): Promise<string> {
  const id = `mcp-${userId}`;
  await getDb()
    .insertInto('mcp_servers')
    .values({
      id,
      userId,
      name: 'tools',
      slug: 'tools',
      transport: 'stdio',
      environmentId,
      command: 'tools',
      argsJson: '[]',
      envJson: '{}',
      url: null,
      enabled: 0,
      timeoutMs: null,
      createdAt: 1,
      updatedAt: 1,
    })
    .execute();
  return id;
}

async function addDirectUrlMachine(userId: string, name: string): Promise<string> {
  const id = `env-${userId}`;
  await getDb()
    .insertInto('environments')
    .values({
      id,
      userId,
      name,
      transportKind: 'http',
      configJson: '{}',
      enabled: 0,
      allowInstalls: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .execute();
  return id;
}

/** An account with one of everything that is not a plain cascading row. */
async function createAccount(label: string) {
  const db = getDb();
  const { userId } = await createPlainAccount();
  const user = { id: userId };
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const sessions = [crypto.randomUUID(), crypto.randomUUID()] as const;
  for (const id of sessions) {
    await db
      .insertInto('session')
      .values({
        id,
        token: id,
        userId: user.id,
        createdAt: iso,
        updatedAt: iso,
        expiresAt: new Date(now + 86_400_000).toISOString(),
      })
      .execute();
  }

  const chat = await insertTestChat(user.id);
  const messageId = await insertTestMessage(chat.id);
  const imageUrl = await images.save();
  await insertImageMessage({ chatId: chat.id, userId: user.id, artifactImageUrl: imageUrl });

  const attachment = `${user.id}/${label}.txt`;
  const attachmentPath = join(getConfig().uploads.dir, attachment);
  mkdirSync(dirname(attachmentPath), { recursive: true });
  writeFileSync(attachmentPath, label);
  await db
    .insertInto('chat_attachments')
    .values({
      id: crypto.randomUUID(),
      userId: user.id,
      chatId: chat.id,
      messageId,
      originalName: 'a.txt',
      storedName: 'a.txt',
      relativePath: attachment,
      url: `/uploads/${attachment}`,
      mimeType: 'text/plain',
      sizeBytes: 1,
      kind: 'text',
      createdAt: now,
      updatedAt: now,
    })
    .execute();

  // Both accounts changed a file with the same content, so they share that blob.
  const sharedBlob = await storeCheckpointBlob(new TextEncoder().encode('same content'));
  const ownBlob = await storeCheckpointBlob(new TextEncoder().encode(label));
  for (const blobKey of [sharedBlob, ownBlob]) {
    await db
      .insertInto('file_checkpoints')
      .values({
        chatId: chat.id,
        messageId,
        environmentId: 'local',
        path: `/work/${label}`,
        op: 'update',
        beforeHash: blobKey,
        afterHash: null,
        movedTo: null,
        blobKey,
        createdAt: now,
      } as never)
      .execute();
  }

  const toolImage = buildToolImagePath(user.id, 'png');
  await writeToolImage(toolImage, BYTES);
  await db
    .insertInto('user_tool_identities')
    .values({
      id: crypto.randomUUID(),
      userId: user.id,
      profileId: 'default',
      subjectKey: 'agent:codex',
      displayName: null,
      monogram: null,
      imageSource: 'upload',
      imageUrl: null,
      imagePath: toolImage,
      createdAt: now,
      updatedAt: now,
    } as never)
    .execute();

  const environmentId = await addDirectUrlMachine(user.id, `${label} server`);
  await db
    .insertInto('runtime_pairing_tokens')
    .values({
      id: `pair-${user.id}`,
      userId: user.id,
      environmentId,
      tokenHash: 'hash',
      createdAt: now,
      lastSeenAt: null,
      revokedAt: null,
    })
    .execute();
  await keychain.setSecret(runtimeTokenDescriptor(user.id, environmentId), 'token');

  const serverId = await addMcpServer(user.id, environmentId);
  await mcpEnvSecrets.persist({ id: serverId, secretSlot: 'primary' }, { TOKEN: label }, keychain);

  const connector = await insertTestConnector(user.id, {
    source: 'bun-secrets',
    provider: 'openai',
  });
  await keychain.setSecret({ name: `openai-api-key:${connector.id}` }, 'sk-keychain');
  await addKey(user.id, `${label}-key`, 'config-file');

  const installRun = crypto.randomUUID();
  await db
    .insertInto('environment_install_runs')
    .values({
      id: installRun,
      userId: user.id,
      profileId: 'default',
      recipeId: 'bun',
      argvJson: '[]',
      startedAt: now,
      finishedAt: now,
      exitCode: 0,
      status: 'succeeded',
      truncated: 0,
    })
    .execute();
  mkdirSync(dirname(getInstallLogPath(installRun)), { recursive: true });
  writeFileSync(getInstallLogPath(installRun), label);

  return {
    userId: user.id,
    owner: { userId: user.id, sessionId: sessions[0] },
    otherSession: sessions[1],
    chatId: chat.id,
    sharedBlob,
    /** Which of the account's own things still exist, by name. */
    async left(): Promise<string[]> {
      const present: Record<string, boolean> = {
        attachment: existsSync(attachmentPath),
        image: images.exists(imageUrl),
        checkpoint: await checkpointBlobExists(ownBlob),
        toolImage: existsSync(join(getConfig().toolImages.dir, toolImage)),
        installLog: existsSync(getInstallLogPath(installRun)),
        keychain: [...keychain.values.keys()].some((name) =>
          [environmentId, serverId, connector.id].some((id) => name.endsWith(id))
        ),
        configKey: storedKeys().includes(`${label}-key`),
      };
      for (const table of [
        'account',
        'session',
        'chats',
        'environments',
        'runtime_pairing_tokens',
        'mcp_servers',
        'secret_metadata',
        'user_tool_identities',
      ] as const) {
        const row = await db
          .selectFrom(table as 'chats')
          .select('userId')
          .where('userId', '=', user.id)
          .executeTakeFirst();
        present[table] = row !== undefined;
      }
      return Object.keys(present).filter((name) => present[name]);
    },
  };
}

const EVERYTHING = [
  'attachment',
  'image',
  'checkpoint',
  'toolImage',
  'installLog',
  'keychain',
  'configKey',
  'account',
  'session',
  'chats',
  'environments',
  'runtime_pairing_tokens',
  'mcp_servers',
  'secret_metadata',
  'user_tool_identities',
];

describe('deleting an account', () => {
  it('removes everything it owns and nothing of the account next to it', async () => {
    const leaving = await createAccount('leaving');
    const staying = await createAccount('staying');
    expect([await leaving.left(), await staying.left()]).toEqual([EVERYTHING, EVERYTHING]);

    expect(await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps)).toBe(
      'deleted'
    );

    expect(await leaving.left()).toEqual([]);
    expect(await staying.left()).toEqual(EVERYTHING);
    expect(await checkpointBlobExists(staying.sharedBlob)).toBe(true);
    const files = await getDb().selectFrom('account_deletions').select('leftoversJson').execute();
    expect(files).toEqual([{ leftoversJson: null }]);
  });

  it('forgets how much it used each provider', async () => {
    const leaving = await createAccount('leaving');
    recordProviderTurn({ userId: leaving.userId, provider: 'openai', kind: 'text' });

    await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    const { providers } = getProviderObservabilityMetrics(leaving.userId);
    expect(providers.find(({ provider }) => provider === 'openai')?.usage).toBeUndefined();
  });

  // Without its row, a key in config.toml that carries no mark of its owner is offered
  // to every account the next time somebody lists connectors.
  it('never turns a key in config.toml into one that everybody shares', async () => {
    const leaving = await createAccount('leaving');
    writeFileSync(getConfig().configFilePath, '[openai_api_keys]\nleaving-key = "sk-unmarked"\n');

    await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    const next = await insertTestUser();
    createdUserIds.push(next.id);
    const { connectors } = await listConnectors(next.id);
    expect(connectors.map(({ name }) => name)).not.toContain('leaving-key');
  });

  it('takes its keys out of .env and leaves the other lines', async () => {
    const leaving = await createAccount('leaving');
    const envPath = getConfigEnvFilePath(getConfig().configFilePath);
    writeFileSync(envPath, 'UNRELATED=stays\n');
    await addKey(leaving.userId, 'env-key', 'environment');
    expect(readFileSync(envPath, 'utf8')).toContain('sk-live-env-key');

    await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    expect(readFileSync(envPath, 'utf8').trim()).toBe('UNRELATED=stays');
  });

  it('stops a running reply and closes the connections of every session and key', async () => {
    const leaving = await createAccount('leaving');
    const stopped: string[] = [];
    const release = registerActiveTurn('leaving-reply', {
      userId: leaving.userId,
      chatId: leaving.chatId,
      abort: (reason) => {
        stopped.push(`reply: ${reason}`);
        release();
      },
    });
    for (const [name, id] of [
      ['own', leaving.owner.sessionId],
      ['other', leaving.otherSession],
    ] as const) {
      sessionConnections.track(
        { id, userId: leaving.userId, expiresAt: new Date(Date.now() + 86_400_000) },
        () => stopped.push(`session: ${name}`)
      );
    }
    const { id: keyId } = await createUsableApiKey(leaving.userId, 'full');
    apiKeyConnections.track(apiKeyAsSession({ id: keyId, userId: leaving.userId }), () =>
      stopped.push('key')
    );

    await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    // The browser that asked is last: until then it can still be told of a failure.
    expect(stopped).toEqual(['session: other', 'key', 'reply: user_cancelled', 'session: own']);
  });

  it('does nothing without the right password', async () => {
    const leaving = await createAccount('leaving');

    expect(
      await deleteAccount(getDb(), leaving.owner, { password: 'not the password' }, deps)
    ).toBe('wrong-password');

    expect(await leaving.left()).toEqual(EVERYTHING);
  });

  it('runs once at a time and turns requests of the account away meanwhile', async () => {
    const leaving = await createAccount('leaving');
    const stopping = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const first = deleteAccount(
      getDb(),
      leaving.owner,
      { password: PASSWORD },
      {
        ...deps,
        stopWork: () => {
          reached.resolve();
          return stopping.promise;
        },
      }
    );
    await reached.promise;

    expect(isAccountClosed(leaving.userId)).toBe(true);
    expect(await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps)).toBe('busy');

    stopping.resolve();
    expect(await first).toBe('deleted');
    // Something can still hold the id of an account that is gone.
    expect(isAccountClosed(leaving.userId)).toBe(true);
  });
});

describe('a deletion that does not get through', () => {
  it('keeps the account when the keychain refuses, and finishes the second time', async () => {
    const leaving = await createAccount('leaving');
    keychain.locked = true;

    const refused = deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);
    await expect(refused).rejects.toBeInstanceOf(AccountKeyNotRemovedError);
    expect(await leaving.left()).toContain('account');
    expect(isAccountClosed(leaving.userId)).toBe(false);

    keychain.locked = false;
    expect(await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps)).toBe(
      'deleted'
    );
    expect(await leaving.left()).toEqual([]);
  });

  it('keeps the account when the keychain does not answer and a row says a key is in it', async () => {
    const leaving = await createAccount('leaving');
    keychain.silent = true;

    const refused = deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    await expect(refused).rejects.toBeInstanceOf(AccountKeyNotRemovedError);
    expect(await leaving.left()).toEqual(expect.arrayContaining(['account', 'keychain']));
  });

  it('deletes on a hub without a keychain, and removes possible secrets once one answers', async () => {
    const user = await createPlainAccount();
    const serverId = await addMcpServer(user.userId, 'local');
    await mcpEnvSecrets.persist(
      { id: serverId, secretSlot: 'primary' },
      { TOKEN: 'mcp-secret' },
      keychain
    );
    const machineId = await addDirectUrlMachine(user.userId, 'server');
    await keychain.setSecret(runtimeTokenDescriptor(user.userId, machineId), 'token');
    keychain.silent = true;

    expect(await deleteAccount(getDb(), user.owner, { password: PASSWORD }, deps)).toBe('deleted');
    expect(keychain.values.size).toBe(2);
    await finishAccountDeletions(getDb(), keychain);
    expect(keychain.values.size).toBe(2);

    keychain.silent = false;
    await finishAccountDeletions(getDb(), keychain);
    expect(keychain.values.size).toBe(0);
    expect(await unfinished()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the names of tool images it could not remove, for the next start',
    async () => {
      const leaving = await createAccount('leaving');
      const folder = join(getConfig().toolImages.dir, leaving.userId);
      chmodSync(folder, 0o500);

      try {
        await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);
        expect(await leaving.left()).toEqual(['toolImage']);
        expect(await unfinished()).toHaveLength(1);
      } finally {
        chmodSync(folder, 0o700);
      }

      await finishAccountDeletions(getDb(), keychain);
      expect(await leaving.left()).toEqual([]);
      expect(existsSync(folder)).toBe(false);
      expect(await unfinished()).toEqual([]);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the names of generated images it could not remove, for the next start',
    async () => {
      const leaving = await createAccount('leaving');
      chmodSync(images.dir, 0o500);

      try {
        await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);
        expect(await leaving.left()).toEqual(['image']);
        expect(await unfinished()).toHaveLength(1);
      } finally {
        chmodSync(images.dir, 0o700);
      }

      await finishAccountDeletions(getDb(), keychain);
      expect(await leaving.left()).toEqual([]);
      expect(await unfinished()).toEqual([]);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps the account while config.toml cannot be written',
    async () => {
      const leaving = await createAccount('leaving');
      chmodSync(getConfig().configFilePath, 0o400);

      const refused = deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);
      await expect(refused).rejects.toThrow(
        'The key of connector "leaving-key" could not be removed, so the account was not deleted.'
      );
      // Its row still marks the key as private.
      expect(await leaving.left()).toEqual(
        expect.arrayContaining(['configKey', 'secret_metadata'])
      );
    }
  );

  it('removes the files at the next start when the hub stopped before it could', async () => {
    const leaving = await createAccount('leaving');
    await deleteAccount(
      getDb(),
      leaving.owner,
      { password: PASSWORD },
      {
        ...deps,
        finishLeftovers: () => Promise.resolve(),
      }
    );
    const files = ['attachment', 'image', 'checkpoint', 'toolImage', 'installLog'];
    expect(await leaving.left()).toEqual(files);

    await finishAccountDeletions(getDb(), keychain);

    expect(await leaving.left()).toEqual([]);
  });
});

describe('the text of a deleted account', () => {
  it('cannot be read from the database file or its log afterwards', async () => {
    const files = mkdtempSync(join(tmpdir(), 'deleted-account-text-'));
    const { db } = new ObservedFileDatabase(files);
    const now = new Date().toISOString();
    const leaving = { id: crypto.randomUUID(), email: 'walker-leaving@mangostudio.test' };
    const staying = { id: crypto.randomUUID(), email: 'walker-staying@mangostudio.test' };
    try {
      await runMigrations(db, ':memory:');
      for (const { id, email } of [leaving, staying]) {
        const stamps = { createdAt: now, updatedAt: now };
        await db
          .insertInto('user')
          .values({ id, email, name: email, emailVerified: 0, ...stamps } as never)
          .execute();
        await db
          .insertInto('account')
          .values({
            id: crypto.randomUUID(),
            accountId: id,
            providerId: 'credential',
            userId: id,
            password: await hashPassword(PASSWORD),
            ...stamps,
          })
          .execute();
        await db
          .insertInto('chats')
          .values({
            id: `chat-${id}`,
            userId: id,
            title: email,
            createdAt: 1,
            updatedAt: 1,
          } as never)
          .execute();
        for (let index = 0; index < 20; index += 1) {
          await db
            .insertInto('messages')
            .values({
              id: crypto.randomUUID(),
              chatId: `chat-${id}`,
              role: 'user',
              text: `${email} said `.repeat(300),
              timestamp: index,
            } as never)
            .execute();
        }
      }
      const isReadable = (text: string) =>
        ['database.sqlite', 'database.sqlite-wal'].some((name) =>
          readFileSync(join(files, name)).includes(text)
        );
      expect(isReadable(leaving.email)).toBe(true);
      let erased: Promise<void> | undefined;

      const result = await deleteAccount(
        db,
        { userId: leaving.id, sessionId: 'none' },
        { password: PASSWORD },
        {
          stopWork: () => Promise.resolve(),
          removeSecrets: () => Promise.resolve([]),
          eraseText: (conn) => (erased = eraseDeletedText(conn)),
        }
      );
      await erased;

      expect(result).toBe('deleted');
      expect(isReadable(leaving.email)).toBe(false);
      expect(isReadable(staying.email)).toBe(true);
    } finally {
      await db.destroy();
      removeFixtureDirSync({ role: 'deleted-account-text', path: files });
    }
  });
});

describe('what is under way when the deletion begins', () => {
  /** A route of the hub whose handler waits for the test before it does `work`. */
  function slowRoute(userId: string, work: () => Promise<unknown>) {
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const { app, restore } = createAuthenticatedApiTestApp(
      { id: userId, name: 'Leaving', email: 'leaving@mangostudio.test' },
      (root: Elysia) =>
        root.use(requireAuth).post('/slow', async () => {
          entered.resolve();
          await proceed.promise;
          await work();
          return 'done';
        })
    );
    const answer = app.handle(new Request('http://localhost/slow', { method: 'POST' }));
    return { entered: entered.promise, proceed: proceed.resolve, answer, restore };
  }

  it('waits for a connector that is being added, and removes its key with the others', async () => {
    const leaving = await createAccount('leaving');
    const adding = slowRoute(leaving.userId, () =>
      addKey(leaving.userId, 'late-key', 'config-file')
    );
    try {
      await adding.entered;
      let settled = false;
      const deletion = deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps).finally(
        () => {
          settled = true;
        }
      );
      await waitUntil(() => isAccountClosed(leaving.userId), 'the account to be closed');
      await Bun.sleep(100);
      expect(settled, 'deletion finished while a connector was being added').toBe(false);

      adding.proceed();
      expect((await adding.answer).status).toBe(200);
      expect(await deletion).toBe('deleted');
      expect(storedKeys()).toEqual([]);
      expect(await leaving.left()).toEqual([]);
    } finally {
      adding.restore();
    }
  });

  it('keeps the account when a request does not finish', async () => {
    const leaving = await createAccount('leaving');
    const stuck = slowRoute(leaving.userId, () => Promise.resolve());
    try {
      await stuck.entered;

      expect(
        await deleteAccount(
          getDb(),
          leaving.owner,
          { password: PASSWORD },
          { ...deps, workLimitMs: 50 }
        )
      ).toBe('busy');

      expect(await leaving.left()).toEqual(EVERYTHING);
      expect(isAccountClosed(leaving.userId)).toBe(false);
      stuck.proceed();
      await stuck.answer;
      expect(hasAccountWork(leaving.userId), 'work counted after the answer').toBe(false);
    } finally {
      stuck.restore();
    }
  });

  it('stops what those requests started', async () => {
    const leaving = await createAccount('leaving');
    const starting = slowRoute(leaving.userId, () => Promise.resolve());
    const stops: string[] = [];
    try {
      await starting.entered;
      const deletion = deleteAccount(
        getDb(),
        leaving.owner,
        { password: PASSWORD },
        {
          ...deps,
          stopWork: () => {
            stops.push('stop');
            starting.proceed();
            return Promise.resolve();
          },
        }
      );
      expect(await deletion).toBe('deleted');
      expect(stops).toEqual(['stop', 'stop']);
    } finally {
      starting.restore();
    }
  });
});

describe('the usage history of a ChatGPT account', () => {
  const samples = async () =>
    (await getDb().selectFrom('connector_usage_samples').select('accountId').execute()).map(
      ({ accountId }) => accountId
    );
  const bundle = (accountId: string): ChatGptTokenBundle => ({
    version: 1,
    accessToken: 'access',
    refreshToken: 'refresh',
    idToken: '',
    expiresAt: Date.now() + 86_400_000,
    accountId,
    planType: null,
    email: null,
  });

  beforeEach(async () => {
    setChatGptTokenServiceForTests(createChatGptTokenService({ secretStore: keychain }));
    // One another file left behind would read as an account that cannot be told.
    await getDb().deleteFrom('secret_metadata').where('provider', '=', 'chatgpt').execute();
    await getDb().deleteFrom('connector_usage_samples').execute();
    await getDb()
      .insertInto('connector_usage_samples')
      .values({
        id: 'sample',
        accountId: 'chatgpt-account',
        window: 'primary',
        usedPercent: 10,
        windowMinutes: null,
        resetsAt: null,
        sampledAt: Date.now(),
      })
      .execute();
  });
  afterEach(async () => {
    setChatGptTokenServiceForTests(null);
    await getDb().deleteFrom('connector_usage_samples').execute();
  });

  async function connect(userId: string, accountId: string | null) {
    const { id } = await insertTestConnector(userId, {
      source: 'bun-secrets',
      provider: 'chatgpt',
    });
    if (accountId) await getChatGptTokenService().persistBundle(id, bundle(accountId));
  }

  it.each([
    ['goes when nobody else uses it', 'another-account', []],
    ['stays when another account uses it', 'chatgpt-account', ['chatgpt-account']],
    ['stays when it cannot be told whether another one does', null, ['chatgpt-account']],
  ])('%s', async (_name, othersAccount, expected) => {
    const leaving = await createPlainAccount();
    const other = await createPlainAccount();
    await connect(leaving.userId, 'chatgpt-account');
    await connect(other.userId, othersAccount);

    await deleteAccount(getDb(), leaving.owner, { password: PASSWORD }, deps);

    expect(await samples()).toEqual(expected);
  });
});

describe('what a deletion leaves', () => {
  it('names the machines that keep the runtime', async () => {
    const leaving = await createAccount('leaving');
    await createAccount('staying');

    expect(await previewAccountDeletion(getDb(), leaving.userId, new Headers())).toEqual({
      machines: ['leaving server'],
      signUpAfter: 'unchanged',
      databaseCopies: 'none',
    });
  });

  it('deletes the database copies with the last account and keeps them for others', async () => {
    // Other files can have left accounts in the shared test database.
    await getDb().deleteFrom('user').where('id', '!=', SYSTEM_OWNER_USER_ID).execute();
    const { path } = getConfig().database;
    mkdirSync(databaseCopiesDir(path));
    const copy = join(
      databaseCopiesDir(path),
      'database.sqlite.before-1.0.0-20260101T000000Z.sqlite'
    );
    writeFileSync(copy, 'chats of every account');
    const first = await createPlainAccount();
    const last = await createPlainAccount();
    const copiesAfter = async (userId: string) =>
      (await previewAccountDeletion(getDb(), userId, new Headers())).databaseCopies;

    expect(await copiesAfter(first.userId)).toBe('kept');
    await deleteAccount(getDb(), first.owner, { password: PASSWORD }, deps);
    expect(await listDatabaseCopies(path)).toEqual([copy]);

    expect(await copiesAfter(last.userId)).toBe('deleted');
    await deleteAccount(getDb(), last.owner, { password: PASSWORD }, deps);
    expect(await listDatabaseCopies(path)).toEqual([]);
    expect(await unfinished()).toEqual([]);
  });
});
