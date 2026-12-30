/**
 * The offline password reset, over the real Better Auth and a file database: what the
 * hub accepts afterwards is asked of the library, not read from the rows.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AUTH_BASE_PATH, createAuthInstance } from '../../../../src/auth';
import { listAccounts } from '../../../../src/db/accounts';
import { relaxDurability } from '../../../../src/db/durability';
import { SYSTEM_OWNER_USER_ID } from '../../../../src/db/system-owner';
import { loadConfigForTest } from '../../../../src/lib/config';
import { resetAccountPassword } from '../../../../src/modules/accounts/application/reset-password';
import { MigratedDatabaseTemplate } from '../../../support/migrated-database-template';
import { ObservedFileDatabase, SYNCHRONOUS_FULL } from '../../../support/observed-file-database';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';
import { BASE_TEST_AUTH } from '../../../support/setup/test-environment';

const OLD_PASSWORD = 'the-forgotten-password';
const NEW_PASSWORD = 'the-replacement-password';

let migrated: MigratedDatabaseTemplate | undefined;
let directory: string;
let file: ObservedFileDatabase;
let auth: ReturnType<typeof createAuthInstance>;

beforeAll(async () => {
  migrated = await MigratedDatabaseTemplate.create('reset-password');
}, 120_000);

afterAll(() => {
  migrated?.dispose();
});

beforeEach(async () => {
  loadConfigForTest({
    auth: { ...BASE_TEST_AUTH },
    security: { trustProxy: false, allowDirectLoopback: true, allowSignUp: true },
  });
  directory = mkdtempSync(join(tmpdir(), 'reset-password-'));
  if (!migrated) throw new Error('expected the migrated template from beforeAll | received: none');
  migrated.copyInto(directory);
  file = new ObservedFileDatabase(directory);
  await relaxDurability(file.db);
  auth = createAuthInstance(file.db);
});

afterEach(async () => {
  await file.destroy();
  removeFixtureDirSync({ role: 'reset-password', path: directory });
});

function post(endpoint: string, body: Record<string, string>): Promise<Response> {
  return auth.handler(
    new Request(`${BASE_TEST_AUTH.url}${AUTH_BASE_PATH}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_TEST_AUTH.url },
      body: JSON.stringify(body),
    })
  );
}

async function signUp(email: string): Promise<{ userId: string; cookie: string }> {
  const response = await post('/sign-up/email', { email, password: OLD_PASSWORD, name: email });
  const body = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  return { userId: body.user.id, cookie };
}

const signInStatus = async (email: string, password: string) =>
  (await post('/sign-in/email', { email, password })).status;

const isSignedIn = async (cookie: string) =>
  (await auth.api.getSession({ headers: new Headers({ cookie }) })) !== null;

describe('resetAccountPassword', () => {
  it('replaces the password and ends every session, for that account only', async () => {
    const owner = await signUp('owner@example.test');
    const other = await signUp('other@example.test');
    await post('/sign-in/email', { email: 'owner@example.test', password: OLD_PASSWORD });

    const reset = await resetAccountPassword(file.db, {
      userId: owner.userId,
      password: NEW_PASSWORD,
    });

    expect(reset?.endedSessionIds).toHaveLength(2);
    expect({
      ownerSession: await isSignedIn(owner.cookie),
      ownerOldPassword: await signInStatus('owner@example.test', OLD_PASSWORD),
      ownerNewPassword: await signInStatus('owner@example.test', NEW_PASSWORD),
      otherSession: await isSignedIn(other.cookie),
      otherOldPassword: await signInStatus('other@example.test', OLD_PASSWORD),
    }).toEqual({
      ownerSession: false,
      ownerOldPassword: 401,
      ownerNewPassword: 200,
      otherSession: true,
      otherOldPassword: 200,
    });
  });

  it('ends more sessions than one page of the auth library holds', async () => {
    const { userId, cookie } = await signUp('owner@example.test');
    const now = new Date().toISOString();
    await file.db
      .insertInto('session')
      .values(
        Array.from({ length: 150 }, (_unused, index) => ({
          id: `old-${index}`,
          token: `old-token-${index}`,
          userId,
          createdAt: now,
          updatedAt: now,
          expiresAt: now,
        }))
      )
      .execute();

    const reset = await resetAccountPassword(file.db, { userId, password: NEW_PASSWORD });

    expect(reset?.endedSessionIds).toHaveLength(151);
    expect(await isSignedIn(cookie)).toBe(false);
  });

  // A hub restored from a backup, or a sign-up that died halfway, has the user row alone.
  it('gives an account without a password record a password', async () => {
    const { userId } = await signUp('owner@example.test');
    await file.db.deleteFrom('account').where('userId', '=', userId).execute();
    expect(await signInStatus('owner@example.test', OLD_PASSWORD)).toBe(401);

    await resetAccountPassword(file.db, { userId, password: NEW_PASSWORD });

    expect(await signInStatus('owner@example.test', NEW_PASSWORD)).toBe(200);
  });

  it('counts the API keys it leaves working', async () => {
    const { userId } = await signUp('owner@example.test');
    const { key } = await auth.api.createApiKey({ body: { userId, name: 'script' } });

    const reset = await resetAccountPassword(file.db, { userId, password: NEW_PASSWORD });

    expect(reset?.apiKeys).toBe(1);
    expect((await auth.api.verifyApiKey({ body: { key } })).valid).toBe(true);
  });

  it('commits at FULL, so a power loss does not bring the old password back', async () => {
    const { userId } = await signUp('owner@example.test');
    file.forget();

    await resetAccountPassword(file.db, { userId, password: NEW_PASSWORD });

    expect(file.levelOf(/update "account"/i)).toBe(SYNCHRONOUS_FULL);
    expect(file.levelOf(/delete from "session"/i)).toBe(SYNCHRONOUS_FULL);
  });

  it('refuses the reserved system owner and an unknown id, which are no accounts', async () => {
    expect(await listAccounts(file.db)).toEqual([]);
    for (const userId of [SYSTEM_OWNER_USER_ID, 'nobody']) {
      expect(await resetAccountPassword(file.db, { userId, password: NEW_PASSWORD })).toBeNull();
    }
    expect(await file.db.selectFrom('account').selectAll().execute()).toEqual([]);
  });
});
