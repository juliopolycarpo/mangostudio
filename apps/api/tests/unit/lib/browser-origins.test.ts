import { afterEach, describe, expect, it } from 'bun:test';

import { allowedBrowserOrigins } from '../../../src/lib/browser-origins';
import { loadConfigForTest } from '../../../src/lib/config';
import { createBrowserSocketHandshake } from '../../../src/plugins/browser-socket-handshake';
import { fixtureBrowserSession } from '../../support/browser-session-fixture';

function listenOn(host: string): void {
  loadConfigForTest({
    server: { host, port: 3001, publicUrl: '', allowedOrigins: ['http://studio.local:3001'] },
  });
}

/** What a browser sends from a page at `origin` to the hub at `host`. */
const pageRequest = (origin: string, host: string) => new Headers({ origin, host });
const isAllowed = (origin: string, host: string) =>
  allowedBrowserOrigins(pageRequest(origin, host)).includes(origin);

afterEach(() => {
  loadConfigForTest();
});

describe('allowedBrowserOrigins on a hub that listens on every address', () => {
  it.each([
    ['an address of this machine', 'http://192.168.1.20:3001', '192.168.1.20:3001'],
    ['a port a container publishes elsewhere', 'http://192.168.1.20:8080', '192.168.1.20:8080'],
    ['localhost on a published port', 'http://localhost:8080', 'localhost:8080'],
    ['the default port', 'http://10.0.0.5', '10.0.0.5'],
    ['an IPv6 address', 'http://[fd00::5]:3001', '[fd00::5]:3001'],
    ['a configured name', 'http://studio.local:3001', 'studio.local:3001'],
  ])('answers a page at %s', (_case, origin, host) => {
    listenOn('0.0.0.0');
    expect(isAllowed(origin, host)).toBe(true);
  });

  it.each([
    // DNS rebinding: the attacker's own domain, pointed at this hub.
    ['a domain that points here', 'http://attacker.example:3001', 'attacker.example:3001'],
    ['a name that looks like an address', 'http://10.0.0.5.nip.io:3001', '10.0.0.5.nip.io:3001'],
    ['a name that ends in localhost', 'http://x.localhost:3001', 'x.localhost:3001'],
    ['another site', 'http://192.168.1.66:3001', '192.168.1.20:3001'],
    ['another port of this machine', 'http://192.168.1.20:9000', '192.168.1.20:3001'],
    ['an https page the hub did not serve', 'https://192.168.1.20:3001', '192.168.1.20:3001'],
    ['no origin', 'null', '192.168.1.20:3001'],
  ])('refuses %s', (_case, origin, host) => {
    listenOn('0.0.0.0');
    expect(isAllowed(origin, host)).toBe(false);
  });
});

it.each(['::', '[::]'])('treats %s like 0.0.0.0', (bound) => {
  listenOn(bound);
  expect(isAllowed('http://[fd00::5]:3001', '[fd00::5]:3001')).toBe(true);
  expect(isAllowed('http://192.168.1.20:3001', '192.168.1.20:3001')).toBe(true);
  expect(isAllowed('http://attacker.example:3001', 'attacker.example:3001')).toBe(false);
});

it('keeps to the configured origins on a hub that listens on one address', () => {
  listenOn('127.0.0.1');
  expect(isAllowed('http://192.168.1.20:3001', '192.168.1.20:3001')).toBe(false);
  expect(allowedBrowserOrigins()).toContain('http://127.0.0.1:3001');
});

it('opens a socket for a page served at an address', async () => {
  listenOn('0.0.0.0');
  const session = fixtureBrowserSession('lan-user');
  const handshake = createBrowserSocketHandshake({
    resolveSession: () => Promise.resolve(session),
  });

  expect(await handshake(pageRequest('http://192.168.1.20:3001', '192.168.1.20:3001'))).toEqual({
    session,
    rejection: null,
  });
  expect(
    (await handshake(pageRequest('http://attacker.example:3001', 'attacker.example:3001')))
      .rejection
  ).toBe('forbidden');
});
