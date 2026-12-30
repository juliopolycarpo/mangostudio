/**
 * `reset-password` command: sets a new password for an account whose password is lost.
 * Access to the hub's machine and data directory is the credential.
 *
 * A running hub does the write itself, asked over loopback (`routes/hub-control.ts`): it
 * stays the only writer of its database and closes the account's live connections. With
 * no hub running this process writes the database, under the lock a starting hub takes.
 */

import { stat } from 'node:fs/promises';

import {
  type HubAccount,
  HubAccountListSchema,
  type HubPasswordResetBody,
  type HubPasswordResetResponse,
  HubPasswordResetResponseSchema,
  isPasswordLengthValid,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@mangostudio/shared/auth';
import Value from 'typebox/value';

import { acquireCaptureLock, CaptureLockError } from '../../backup/capture-lock';
import { listAccounts } from '../../db/accounts';
import { closeDb, getDb } from '../../db/database';
import { getConfig } from '../../lib/config';
import { HUB_ACCOUNTS_PATH, HUB_PASSWORD_RESET_PATH } from '../../lib/hub-control';
import { classifyStateProcess, readState, type ServerState } from '../../lib/server-state';
import { resetAccountPassword } from '../../modules/accounts/application/reset-password';
import type { ResetPasswordArgs } from '../args';
import { CliError } from '../errors';
import { type HubControlAnswer, requestHubControl } from '../hub-control-request';
import { writeLine } from '../output';
import { createProcessController } from '../process-control';
import { promptNewPassword, readPasswordFromStdin } from '../prompt';

/** Where the accounts are: behind the running hub, or in the database of a stopped one. */
export interface AccountStore {
  readonly list: () => Promise<HubAccount[]>;
  readonly reset: (body: HubPasswordResetBody) => Promise<HubPasswordResetResponse>;
}

export interface ResetPasswordDeps {
  readonly openStore: () => Promise<AccountStore>;
  /** Asks for the new password, or reads it from a pipe. */
  readonly readPassword: () => Promise<string>;
  readonly log: (line: string) => void;
}

/** Hashing the password takes the hub a moment on a slow machine. */
const CONTROL_TIMEOUT_MS = 30_000;

/** Reset one account's password. // Usage: await runResetPassword({ email: 'me@example.com' }) */
export async function runResetPassword(
  args: ResetPasswordArgs,
  deps: Partial<ResetPasswordDeps> = {}
): Promise<void> {
  const log = deps.log ?? writeLine;
  try {
    const store = await (deps.openStore ?? openAccountStore)();
    const account = pickAccount(await store.list(), args.email);
    log(`Setting a new password for ${account.email}.`);
    const password = await (deps.readPassword ?? readNewPassword)();
    if (!isPasswordLengthValid(password)) {
      throw new CliError(
        `The password has ${password.length} characters. Use ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH}.`
      );
    }
    const { endedSessions, apiKeys } = await store.reset({ userId: account.id, password });
    log(
      `Password changed. ${counted(endedSessions, 'session')} ended: sign in again with the new password.`
    );
    if (apiKeys > 0) {
      log(
        `${counted(apiKeys, 'API key')} of this account still ${apiKeys === 1 ? 'works' : 'work'}. Revoke what others may know under Settings > API keys.`
      );
    }
  } finally {
    await closeDb();
  }
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function pickAccount(accounts: readonly HubAccount[], email: string | undefined): HubAccount {
  if (accounts.length === 0) {
    throw new CliError(
      'This hub has no account yet. Open it in a browser to create the first one.'
    );
  }
  const known = accounts.map((account) => `  ${account.email} (${account.name})`).join('\n');
  if (email !== undefined) {
    // Better Auth stores the address in lower case.
    const match = accounts.find((account) => account.email === email.toLowerCase());
    if (match) return match;
    throw new CliError(`No account with email ${email}. Accounts on this hub:\n${known}`);
  }
  const [sole] = accounts;
  if (sole && accounts.length === 1) return sole;
  throw new CliError(
    `This hub has ${accounts.length} accounts:\n${known}\nName one: mangostudio reset-password <email>`
  );
}

function readNewPassword(): Promise<string> {
  return process.stdin.isTTY ? promptNewPassword() : readPasswordFromStdin();
}

async function openAccountStore(): Promise<AccountStore> {
  const state = await readState();
  if (state && (await classifyStateProcess(state, createProcessController())) !== 'stale') {
    return hubAccountStore(state);
  }
  return databaseAccountStore(getConfig().database.path);
}

/** The accounts of the running hub `state` names. Exported for tests. */
export function hubAccountStore(
  state: ServerState,
  request: typeof requestHubControl = requestHubControl
): AccountStore {
  const ask = async (path: string, body?: HubPasswordResetBody): Promise<unknown> => {
    const answer = await request(state, path, {
      method: body ? 'POST' : 'GET',
      ...(body && { body }),
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    return await readAnswer(state, answer);
  };
  return {
    list: async () => {
      const answer = await ask(HUB_ACCOUNTS_PATH);
      if (Value.Check(HubAccountListSchema, answer)) return answer.accounts;
      throw hubCannotReset(state, 'its answer is not an account list');
    },
    reset: async (body) => {
      const answer = await ask(HUB_PASSWORD_RESET_PATH, body);
      if (Value.Check(HubPasswordResetResponseSchema, answer)) return answer;
      throw hubCannotReset(state, 'its answer is not a password reset');
    },
  };
}

async function readAnswer(state: ServerState, answer: HubControlAnswer): Promise<unknown> {
  if ('refusal' in answer) throw hubCannotReset(state, answer.refusal);
  if (!answer.response.ok) {
    throw hubCannotReset(state, `the hub answered HTTP ${answer.response.status}`);
  }
  return await answer.response.json().catch(() => null);
}

/**
 * Writing the database behind a running hub would leave the account's live connections
 * open, so the way out is to stop the hub, not to go around it.
 */
function hubCannotReset(state: ServerState, reason: string): CliError {
  return new CliError(
    `The running hub (PID ${state.pid}) did not confirm the reset: ${reason}. ` +
      "Stop it with 'mangostudio stop', run this command again, then start it."
  );
}

/** The accounts in the database of a hub that is not running. Exported for tests. */
export function databaseAccountStore(databasePath: string): AccountStore {
  return {
    list: async () => {
      // Opening a missing file would create an empty database.
      const exists = await stat(databasePath).then(
        (entry) => entry.isFile(),
        () => false
      );
      if (!exists) {
        throw new CliError(
          `No hub database at ${databasePath}. Run this as the user that runs the hub, with the same settings.`
        );
      }
      return await listAccounts(getDb());
    },
    reset: async (body) => {
      const release = await holdDatabase(databasePath);
      try {
        const reset = await resetAccountPassword(getDb(), body);
        if (!reset) throw new CliError('The account no longer exists.');
        return { endedSessions: reset.endedSessionIds.length, apiKeys: reset.apiKeys };
      } finally {
        await release();
      }
    },
  };
}

async function holdDatabase(databasePath: string): Promise<() => Promise<void>> {
  try {
    return await acquireCaptureLock(databasePath);
  } catch (error) {
    if (!(error instanceof CaptureLockError) || error.kind !== 'busy') throw error;
    throw new CliError(
      'Another MangoStudio process (a hub that is starting, or a backup) is using the database. ' +
        'Stop it, or wait for it, and run this command again.'
    );
  }
}
