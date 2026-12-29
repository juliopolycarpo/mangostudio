/**
 * Who shares the sign-in attempts of whom, on a hub started as a real process:
 * Better Auth counts nothing under the `NODE_ENV=test` of `bun test`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

import { fixtureHomeEnv } from '../../../../../scripts/lib/temp-home';
import {
  createManagedProcessFixture,
  type ManagedProcessFixture,
} from '../../support/fixtures/managed-process';

const ENTRY = join(import.meta.dir, '../../../src/index.ts');
const START_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 45_000;
const EMAIL = 'owner@mangostudio.test';
const PASSWORD = 'correct-horse-battery-staple';

interface Caller {
  readonly headers?: Record<string, string>;
  /** The loopback address the socket is bound to; only Linux has all of 127.0.0.0/8. */
  readonly localAddress?: string;
}

let hub: ManagedProcessFixture;

beforeEach(async () => {
  hub = await createManagedProcessFixture({ tempPrefix: 'mango-sign-in-limit-' });
});

afterEach(async () => {
  await hub.cleanup();
  await hub.assertReleased();
});

async function startHub(trustProxy: boolean): Promise<void> {
  hub.spawn((port) => ({
    cmd: [process.execPath, ENTRY, '__serve', String(port)],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ...fixtureHomeEnv(hub.tempDir),
      API_PORT: String(port),
      API_HOST: '127.0.0.1',
      BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long',
      DATABASE_PATH: ':memory:',
      MANGOSTUDIO_DIAGNOSTIC_LOGS: '0',
      TRUST_PROXY: String(trustProxy),
      // The child loads no preload: without this its secrets go to the OS keychain.
      MANGO_SECRET_STORE_UNSAFE_FILE_FALLBACK_DIR: join(hub.tempDir, 'secret-store'),
    },
  }));
  await hub.waitUntilReady(
    () =>
      fetch(`http://127.0.0.1:${hub.port}/api/health`).then(
        ({ ok }) => ok,
        () => false
      ),
    { label: 'hub health', timeoutMs: START_TIMEOUT_MS }
  );
  expect(await post('sign-up', { password: PASSWORD, name: 'Owner' })).toBe(200);
}

function post(
  action: 'sign-in' | 'sign-up',
  body: Record<string, string>,
  { headers, localAddress }: Caller = {}
): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port: hub.port,
        path: `/api/auth/${action}/email`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        localAddress,
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      }
    );
    outgoing.on('error', reject);
    outgoing.end(JSON.stringify({ email: EMAIL, ...body }));
  });
}

/** Four wrong passwords, one more than an address has in ten seconds. */
async function guess(caller: (attempt: number) => Caller): Promise<number[]> {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    statuses.push(await post('sign-in', { password: 'wrong-password' }, caller(attempt)));
  }
  return statuses;
}

const signIn = (caller: Caller) => post('sign-in', { password: PASSWORD }, caller);
const forwarded = (hops: string): Caller => ({ headers: { 'X-Forwarded-For': hops } });

describe('sign-in attempts', () => {
  it.skipIf(process.platform !== 'linux')(
    'of one address leave the others alone',
    async () => {
      await startHub(false);

      expect(await guess(() => ({ localAddress: '127.0.0.2' }))).toEqual([401, 401, 401, 429]);
      expect(await signIn({ localAddress: '127.0.0.3' })).toBe(200);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'count for the socket address, whatever address the client claims',
    async () => {
      await startHub(false);

      const guesses = await guess((attempt) => ({
        headers: {
          'X-Forwarded-For': `203.0.113.${attempt}`,
          'X-MangoStudio-Client-IP': `203.0.113.${attempt}`,
        },
      }));

      expect(guesses).toEqual([401, 401, 401, 429]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'count for the address the trusted proxy wrote, not for one the client wrote before it',
    async () => {
      await startHub(true);

      expect(await guess((attempt) => forwarded(`192.0.2.${attempt}, 203.0.113.5`))).toEqual([
        401, 401, 401, 429,
      ]);
      expect(await signIn(forwarded('192.0.2.1, 203.0.113.6'))).toBe(200);

      // One IPv6 client owns a whole /64, so its addresses count together.
      const ipv6 = (address: string) => forwarded(`192.0.2.1, ${address}`);
      expect(await guess((attempt) => ipv6(`2001:db8:0:1::${attempt + 1}`))).toEqual([
        401, 401, 401, 429,
      ]);
      expect(await signIn(ipv6('2001:db8:0:2::1'))).toBe(200);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'count per address behind a proxy that writes the port too',
    async () => {
      await startHub(true);

      expect(await guess((attempt) => forwarded(`203.0.113.5:${50_000 + attempt}`))).toEqual([
        401, 401, 401, 429,
      ]);
      expect(await signIn(forwarded('203.0.113.6:50000'))).toBe(200);
      expect(await signIn(forwarded('[2001:db8::1]:50000'))).toBe(200);
    },
    TEST_TIMEOUT_MS
  );
});
