import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HubAccount, HubPasswordResetBody } from '@mangostudio/shared/auth';

import { acquireCaptureLock } from '../../../../src/backup/capture-lock';
import {
  type AccountStore,
  databaseAccountStore,
  hubAccountStore,
  runResetPassword,
} from '../../../../src/cli/commands/reset-password';
import type { HubControlAnswer } from '../../../../src/cli/hub-control-request';
import type { ServerState } from '../../../../src/lib/server-state';
import { removeFixtureDirSync } from '../../../support/remove-fixture-dir';

const ADA: HubAccount = { id: 'ada', name: 'Ada', email: 'ada@example.test' };
const BEA: HubAccount = { id: 'bea', name: 'Bea', email: 'bea@example.test' };
const PASSWORD = 'a-new-password';

class FakeAccountStore implements AccountStore {
  readonly resets: HubPasswordResetBody[] = [];

  constructor(
    private readonly accounts: HubAccount[],
    private readonly apiKeys = 0
  ) {}

  readonly list = () => Promise.resolve(this.accounts);
  readonly reset = (body: HubPasswordResetBody) => {
    this.resets.push(body);
    return Promise.resolve({ endedSessions: 1, apiKeys: this.apiKeys });
  };
}

async function reset(store: AccountStore, email?: string, password = PASSWORD): Promise<string[]> {
  const lines: string[] = [];
  await runResetPassword(email === undefined ? {} : { email }, {
    openStore: () => Promise.resolve(store),
    readPassword: () => Promise.resolve(password),
    log: (line) => lines.push(line),
  });
  return lines;
}

describe('reset-password', () => {
  it('changes the only account without being told which', async () => {
    const store = new FakeAccountStore([ADA]);

    const lines = await reset(store);

    expect(store.resets).toEqual([{ userId: 'ada', password: PASSWORD }]);
    expect(lines).toEqual([
      'Setting a new password for ada@example.test.',
      'Password changed. 1 session ended: sign in again with the new password.',
    ]);
  });

  it('lists the accounts when there are several and none was named', async () => {
    const store = new FakeAccountStore([ADA, BEA]);

    await expect(reset(store)).rejects.toThrow(
      'This hub has 2 accounts:\n  ada@example.test (Ada)\n  bea@example.test (Bea)\n' +
        'Name one: mangostudio reset-password <email>'
    );
    expect(store.resets).toEqual([]);
  });

  it('finds the named account in any letter case, and lists the others for a wrong name', async () => {
    const store = new FakeAccountStore([ADA, BEA]);

    await reset(store, 'Bea@Example.test');

    expect(store.resets.map(({ userId }) => userId)).toEqual(['bea']);
    await expect(reset(store, 'cid@example.test')).rejects.toThrow(
      'No account with email cid@example.test. Accounts on this hub:\n  ada@example.test (Ada)'
    );
  });

  it('says that API keys still work', async () => {
    expect(await reset(new FakeAccountStore([ADA], 2))).toContain(
      '2 API keys of this account still work. Revoke what others may know under Settings > API keys.'
    );
  });

  it.each([
    ['short', 7],
    ['long', 129],
  ])('refuses a password that is too %s and names only its length', async (_name, length) => {
    const store = new FakeAccountStore([ADA]);

    await expect(reset(store, undefined, 'p'.repeat(length))).rejects.toThrow(
      `The password has ${length} characters. Use 8 to 128.`
    );
    expect(store.resets).toEqual([]);
  });

  it('sends a hub without accounts to the browser', async () => {
    await expect(reset(new FakeAccountStore([]))).rejects.toThrow('This hub has no account yet.');
  });
});

describe('the accounts of a running hub', () => {
  const STATE = { pid: 42, port: 3001, host: '192.168.1.20' } as ServerState;
  const answering = (answer: HubControlAnswer) => () => Promise.resolve(answer);

  it.each<[string, HubControlAnswer, string]>([
    ['refuses to be asked', { refusal: 'the hub listens on 192.168.1.20' }, 'listens on 192.168'],
    ['has no such route', { response: new Response('{}', { status: 404 }) }, 'HTTP 404'],
    ['answers something else', { response: new Response('<html>') }, 'not an account list'],
  ])('asks to stop a hub that %s', async (_name, answer, reason) => {
    const failure = await hubAccountStore(STATE, answering(answer))
      .list()
      .catch((error: unknown) => String(error));

    expect(failure).toContain(reason);
    expect(failure).toContain("Stop it with 'mangostudio stop'");
  });
});

describe('the database of a stopped hub', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'reset-password-command-'));
  });
  afterEach(() => removeFixtureDirSync({ role: 'reset-password-command', path: directory }));

  it('is not created when it does not exist', async () => {
    const path = join(directory, 'database.sqlite');

    await expect(databaseAccountStore(path).list()).rejects.toThrow(`No hub database at ${path}.`);
    expect(existsSync(path)).toBe(false);
  });

  it('is not written while a hub or a backup holds it', async () => {
    const path = join(directory, 'database.sqlite');
    const release = await acquireCaptureLock(path);
    try {
      await expect(
        databaseAccountStore(path).reset({ userId: 'ada', password: PASSWORD })
      ).rejects.toThrow('Another MangoStudio process');
    } finally {
      await release();
    }
  });
});
