/**
 * Who may create an account, with the real Better Auth over a database that
 * starts without one, as a new hub's does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ApiErrorResponseSchema, ERROR_CODES } from '@mangostudio/shared/errors';
import Value from 'typebox/value';

import { AUTH_BASE_PATH, createAuthInstance, isSignUpOpen } from '../../../src/auth';
import { SYSTEM_OWNER_USER_ID } from '../../../src/db/system-owner';
import { loadConfigForTest } from '../../../src/lib/config';
import { unclaimedHubWarning } from '../../../src/lib/unclaimed-hub';
import { handleAuthRequest } from '../../../src/routes/auth';
import { MigratedDatabaseTemplate } from '../../support/migrated-database-template';
import { ObservedFileDatabase } from '../../support/observed-file-database';
import { removeFixtureDirSync } from '../../support/remove-fixture-dir';
import { BASE_TEST_AUTH } from '../../support/setup/test-environment';

const PASSWORD = 'correct-horse-battery-staple';

let migrated: MigratedDatabaseTemplate | undefined;
let directory: string;
let file: ObservedFileDatabase;
let auth: ReturnType<typeof createAuthInstance>;

beforeAll(async () => {
  migrated = await MigratedDatabaseTemplate.create('sign-up-gate');
}, 120_000);

afterAll(() => {
  migrated?.dispose();
});

beforeEach(() => {
  configureSignUp(false);
  directory = mkdtempSync(join(tmpdir(), 'sign-up-gate-'));
  if (!migrated) throw new Error('expected the migrated template from beforeAll | received: none');
  migrated.copyInto(directory);
  file = new ObservedFileDatabase(directory);
  auth = createAuthInstance(file.db);
});

afterEach(async () => {
  await file.destroy();
  removeFixtureDirSync({ role: 'sign-up-gate', path: directory });
});

function configureSignUp(allowSignUp: boolean): void {
  loadConfigForTest({
    auth: { ...BASE_TEST_AUTH },
    security: { trustProxy: false, allowDirectLoopback: true, allowSignUp },
  });
}

function post(
  endpoint: string,
  email: string,
  headers: Record<string, string> = {}
): Promise<Response> {
  return handleAuthRequest(
    new Request(`${BASE_TEST_AUTH.url}${AUTH_BASE_PATH}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_TEST_AUTH.url, ...headers },
      body: JSON.stringify({ email, password: PASSWORD, name: email }),
    }),
    { db: file.db, handler: (request) => auth.handler(request) }
  );
}

const signUp = (email: string, headers?: Record<string, string>) =>
  post('/sign-up/email', email, headers);

async function accountEmails(): Promise<string[]> {
  const rows = await file.db
    .selectFrom('user')
    .select('email')
    .where('id', '!=', SYSTEM_OWNER_USER_ID)
    .orderBy('email')
    .execute();
  return rows.map(({ email }) => email);
}

describe('sign-up after the last account was deleted', () => {
  const emptyHub = (config: Parameters<typeof loadConfigForTest>[0]) => {
    loadConfigForTest({ auth: { ...BASE_TEST_AUTH }, ...config });
    return file.db
      .insertInto('account_deletions')
      .values({ id: 'deletion', deletedAt: 1, leftoversJson: null })
      .execute();
  };
  const server = { host: 'localhost', port: 3001, publicUrl: '', allowedOrigins: [] };
  const security = { trustProxy: false, allowDirectLoopback: true, allowSignUp: false };

  it('opens again on a hub only its own machine reaches', async () => {
    await emptyHub({ server, security });

    expect(await isSignUpOpen(file.db)).toBe(true);
    expect((await signUp('owner@example.test')).status).toBe(200);
  });

  it.each([
    ['listens on the network', { server: { ...server, host: '0.0.0.0' }, security }],
    [
      'signs browsers in at a public address',
      { server, security, auth: { ...BASE_TEST_AUTH, url: 'https://hub.example.test' } },
    ],
    ['trusts a proxy', { server, security: { ...security, trustProxy: true } }],
    [
      'has a public URL',
      { server: { ...server, publicUrl: 'https://hub.example.test' }, security },
    ],
    [
      'serves another origin',
      { server: { ...server, allowedOrigins: ['https://hub.example.test'] }, security },
    ],
  ])('stays closed on a hub that %s', async (_name, config) => {
    await emptyHub(config);

    expect(await isSignUpOpen(file.db)).toBe(false);
    expect((await signUp('stranger@example.test')).status).toBe(403);
  });

  it.each([
    ['x-forwarded-for', '203.0.113.9'],
    ['forwarded', 'for=203.0.113.9'],
    ['host', 'hub.example.test'],
  ])('stays closed for a request that brings %s: %s from outside', async (name, value) => {
    await emptyHub({ server, security });

    expect(await isSignUpOpen(file.db, new Headers({ [name]: value }))).toBe(false);
    const refused = await signUp('stranger@example.test', { [name]: value });
    expect(refused.status).toBe(403);
    expect(await accountEmails()).toEqual([]);
  });

  it('opens there once the configuration says so', async () => {
    await emptyHub({
      server: { ...server, host: '0.0.0.0' },
      security: { ...security, allowSignUp: true },
    });

    expect((await signUp('owner@example.test')).status).toBe(200);
  });

  it('tells whoever starts the hub why nobody can sign up', async () => {
    await emptyHub({ server: { ...server, host: '0.0.0.0' }, security });

    expect(await unclaimedHubWarning('0.0.0.0', file.db)).toContain('ALLOW_SIGN_UP=true');
  });

  it('tells it for the host the hub is about to use, which the configuration may not have', async () => {
    await emptyHub({ server, security });

    expect(await unclaimedHubWarning('0.0.0.0', file.db)).toContain('ALLOW_SIGN_UP=true');
    expect(await unclaimedHubWarning('localhost', file.db)).toBeNull();
  });

  it('tells it on loopback too, when a proxy is in front', async () => {
    await emptyHub({ server, security, auth: { ...BASE_TEST_AUTH, url: 'https://hub.test' } });

    expect(await unclaimedHubWarning('localhost', file.db)).toContain('ALLOW_SIGN_UP=true');
  });
});

describe('sign-up on a hub whose configuration does not open it', () => {
  it('admits the first account and refuses the second with SIGN_UP_CLOSED', async () => {
    expect(await isSignUpOpen(file.db)).toBe(true);
    expect((await signUp('owner@example.test')).status).toBe(200);
    expect(await isSignUpOpen(file.db)).toBe(false);

    const refused = await signUp('stranger@example.test');
    const body: unknown = await refused.json();

    expect(refused.status).toBe(403);
    expect(Value.Check(ApiErrorResponseSchema, body)).toBe(true);
    expect(body).toMatchObject({ code: ERROR_CODES.SIGN_UP_CLOSED });
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(await accountEmails()).toEqual(['owner@example.test']);
  });

  it('admits one of several first sign-ups sent at once', async () => {
    const responses = await Promise.all(
      ['a', 'b', 'c', 'd'].map((name) => signUp(`${name}@example.test`))
    );

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 403, 403, 403]);
    expect(await accountEmails()).toHaveLength(1);
  });

  it('answers the same for an email that has an account as for one that does not', async () => {
    await signUp('owner@example.test');

    const known = await signUp('owner@example.test');
    const unknown = await signUp('stranger@example.test');

    expect([known.status, await known.json()]).toEqual([unknown.status, await unknown.json()]);
  });

  it.each(['//sign-up//email', '/sign-up/email/', '/Sign-Up/email', '/sign%2Dup/email'])(
    'creates no second account through %s',
    async (endpoint) => {
      await signUp('owner@example.test');

      const response = await post(endpoint, 'stranger@example.test');

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await accountEmails()).toEqual(['owner@example.test']);
    }
  );

  it('still signs in the accounts that exist', async () => {
    configureSignUp(true);
    await signUp('owner@example.test');
    await signUp('second@example.test');
    configureSignUp(false);

    expect((await post('/sign-in/email', 'owner@example.test')).status).toBe(200);
    expect((await post('/sign-in/email', 'second@example.test')).status).toBe(200);
  });

  it('admits another first sign-up after one that failed', async () => {
    expect((await signUp('not an email')).status).toBe(400);
    expect((await signUp('owner@example.test')).status).toBe(200);
  });
});

describe('sign-up on a hub whose configuration opens it', () => {
  it('admits more accounts', async () => {
    configureSignUp(true);

    expect((await signUp('owner@example.test')).status).toBe(200);
    expect((await signUp('second@example.test')).status).toBe(200);
    expect(await isSignUpOpen(file.db)).toBe(true);
  });
});

describe('unclaimedHubWarning', () => {
  it.each(['0.0.0.0', '::', '192.168.1.5', 'studio.lan'])(
    'warns about %s until the hub has an account',
    async (host) => {
      expect(await unclaimedHubWarning(host, file.db)).toContain(`listens on ${host}`);

      await signUp('owner@example.test');

      expect(await unclaimedHubWarning(host, file.db)).toBeNull();
    }
  );

  it.each(['localhost', '127.0.0.1', '::1'])('says nothing about %s', async (host) => {
    expect(await unclaimedHubWarning(host, file.db)).toBeNull();
  });
});
