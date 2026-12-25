/** The account routes, over the real Better Auth. */
import { describe, expect, it } from 'bun:test';

import { API_KEY_HEADER } from '@mangostudio/shared/api-keys';
import { type AccountSessionList, AccountSessionListSchema } from '@mangostudio/shared/auth';
import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { Elysia } from 'elysia';
import Value from 'typebox/value';

import { getApiKeyApi, sessionConnections } from '../../../src/auth';
import { getDb } from '../../../src/db/database';
import { closeAccount } from '../../../src/lib/account-gate';
import { accountRoutes } from '../../../src/modules/accounts/http/account-routes';
import { authRoutes } from '../../../src/routes/auth';
import { createApiTestApp } from '../../support/harness/create-api-test-app';

const app = createApiTestApp((root: Elysia) =>
  root.group('/api', (group) => group.use(authRoutes).use(accountRoutes))
);
const PASSWORD = 'correct-horse-battery-staple';
const DAY_MS = 86_400_000;

interface Browser {
  readonly userId: string;
  readonly email: string;
  readonly cookie: string;
  readonly sessionId: string;
}

async function signIn(endpoint: string, email: string, userAgent: string): Promise<Browser> {
  const response = await app.handle(
    new Request(`http://localhost/api/auth/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
      body: JSON.stringify({ email, password: PASSWORD, name: 'Session Tester' }),
    })
  );
  const { token, user } = (await response.json()) as { token: string; user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  const { id } = await getDb()
    .selectFrom('session')
    .select('id')
    .where('token', '=', token)
    .executeTakeFirstOrThrow();
  return { userId: user.id, email, cookie, sessionId: id };
}

const signUp = (userAgent = 'laptop') =>
  signIn('sign-up/email', `sessions-${crypto.randomUUID()}@mangostudio.test`, userAgent);
const signInAgain = ({ email }: Browser, userAgent: string) =>
  signIn('sign-in/email', email, userAgent);

const request = (method: string, path: string, headers: Record<string, string>, body?: string) =>
  app.handle(new Request(`http://localhost/api/account${path}`, { method, headers, body }));

async function list({ cookie }: Browser): Promise<AccountSessionList['sessions']> {
  const response = await request('GET', '/sessions', { Cookie: cookie });
  const body: unknown = await response.json();
  if (!Value.Check(AccountSessionListSchema, body)) {
    throw new Error(`expected AccountSessionList | received: ${JSON.stringify(body)}`);
  }
  return body.sessions;
}

/** Counts the live connections of a session that the hub closed. */
function watchConnection({ sessionId, userId }: Browser): { closed: boolean } {
  const connection = { closed: false };
  sessionConnections.track(
    { id: sessionId, userId, expiresAt: new Date(Date.now() + DAY_MS) },
    () => {
      connection.closed = true;
    }
  );
  return connection;
}

async function setSession(sessionId: string, values: Record<string, string>): Promise<void> {
  await getDb().updateTable('session').set(values).where('id', '=', sessionId).execute();
}

describe('GET /account/sessions', () => {
  it('lists the working sessions of this account, the asking one first, without a token', async () => {
    const laptop = await signUp('laptop');
    const phone = await signInAgain(laptop, 'phone');
    const expired = await signInAgain(laptop, 'expired');
    await signUp('stranger');
    await setSession(expired.sessionId, { expiresAt: new Date(Date.now() - 1_000).toISOString() });

    const sessions = await list(laptop);

    expect(sessions.map(({ userAgent, current }) => [userAgent, current])).toEqual([
      ['laptop', true],
      ['phone', false],
    ]);
    expect(sessions.map(({ id }) => id)).toEqual([laptop.sessionId, phone.sessionId]);
  });

  // Better Auth's own list refuses a session older than a day.
  it('answers a session that signed in days ago', async () => {
    const laptop = await signUp();
    const signedInAt = new Date(Date.now() - 3 * DAY_MS).toISOString();
    await setSession(laptop.sessionId, { createdAt: signedInAt });

    expect(await list(laptop)).toEqual([
      expect.objectContaining({ current: true, createdAt: signedInAt }),
    ]);
  });
});

describe('DELETE /account/sessions', () => {
  it('ends every other session of the account, however many, with its connections', async () => {
    const laptop = await signUp();
    const phone = await signInAgain(laptop, 'phone');
    const stranger = await signUp();
    const now = new Date().toISOString();
    await getDb()
      .insertInto('session')
      .values(
        Array.from({ length: 120 }, () => ({
          id: crypto.randomUUID(),
          token: crypto.randomUUID(),
          userId: laptop.userId,
          createdAt: now,
          updatedAt: now,
          expiresAt: new Date(Date.now() + DAY_MS).toISOString(),
        }))
      )
      .execute();
    const connections = { own: watchConnection(laptop), phone: watchConnection(phone) };

    const response = await request('DELETE', '/sessions', { Cookie: laptop.cookie });

    expect(await response.json()).toEqual({ ended: 121 });
    expect(await list(laptop)).toHaveLength(1);
    expect(await list(stranger)).toHaveLength(1);
    expect(connections).toEqual({ own: { closed: false }, phone: { closed: true } });
  });
});

describe('DELETE /account/sessions/:id', () => {
  it('ends one session and closes its connections', async () => {
    const laptop = await signUp();
    const phone = await signInAgain(laptop, 'phone');
    const connection = watchConnection(phone);

    const response = await request('DELETE', `/sessions/${phone.sessionId}`, {
      Cookie: laptop.cookie,
    });

    expect(response.status).toBe(204);
    expect(connection.closed).toBe(true);
    expect((await request('GET', '/sessions', { Cookie: phone.cookie })).status).toBe(401);
  });

  it('refuses the session in use, and does not find one of another account', async () => {
    const laptop = await signUp();
    const stranger = await signUp();

    const own = await request('DELETE', `/sessions/${laptop.sessionId}`, { Cookie: laptop.cookie });
    const foreign = await request('DELETE', `/sessions/${stranger.sessionId}`, {
      Cookie: laptop.cookie,
    });

    expect([own.status, foreign.status]).toEqual([409, 404]);
    expect(await list(stranger)).toHaveLength(1);
  });
});

describe('DELETE /account', () => {
  const remove = ({ cookie }: Browser, password: string) =>
    app.handle(
      new Request('http://localhost/api/account', {
        method: 'DELETE',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    );

  it('needs the password, then ends the session it was asked with', async () => {
    const laptop = await signUp();

    const refused = await remove(laptop, 'not the password');
    expect([refused.status, await refused.json()]).toEqual([
      400,
      expect.objectContaining({ code: ERROR_CODES.WRONG_PASSWORD }),
    ]);
    expect(await list(laptop)).toHaveLength(1);

    expect((await remove(laptop, PASSWORD)).status).toBe(204);
    expect((await request('GET', '/sessions', { Cookie: laptop.cookie })).status).toBe(401);
  });

  it('turns every request of an account away while it is being deleted', async () => {
    const laptop = await signUp();
    const release = closeAccount(laptop.userId);

    expect((await request('GET', '/sessions', { Cookie: laptop.cookie })).status).toBe(409);
    release?.();
    expect(await list(laptop)).toHaveLength(1);
  });
});

it('refuses an API key on every account route', async () => {
  const laptop = await signUp();
  const { key } = await getApiKeyApi().createApiKey({
    body: { userId: laptop.userId, name: 'script', metadata: { scope: 'full' } },
  });

  for (const [method, path] of [
    ['GET', '/sessions'],
    ['DELETE', '/sessions'],
    ['DELETE', `/sessions/${laptop.sessionId}`],
    ['GET', '/deletion'],
    ['DELETE', ''],
  ] as const) {
    const response = await request(
      method,
      path,
      { [API_KEY_HEADER]: key, 'Content-Type': 'application/json' },
      path === '' ? JSON.stringify({ password: PASSWORD }) : undefined
    );
    expect([method, path, response.status, await response.json()]).toEqual([
      method,
      path,
      403,
      expect.objectContaining({ code: ERROR_CODES.API_KEY_SCOPE_FORBIDDEN }),
    ]);
  }
});
