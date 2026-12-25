/**
 * One address answers for every limit and for the local-surface guard, so it may never come
 * from evidence a caller could have written.
 *
 * Every case is run in both deployments — no proxy, and a trusted proxy —
 * because the two disagree about what the socket peer is worth, and a bug that
 * only shows up in one of them has twice been shipped from a suite that only
 * covered the other.
 */

import { describe, expect, it } from 'bun:test';

import {
  type ClientIpPolicy,
  resolveClientIp,
  UNVERIFIED_CLIENT_IP,
} from '../../../src/lib/client-ip';

function headers(entries: Record<string, string> = {}): Headers {
  return new Headers(entries);
}

/** No proxy in front: the socket peer is the only thing worth reading. */
const DIRECT: ClientIpPolicy = { trustProxy: false, allowDirectLoopback: true };
/** A trusted proxy, shipping default: an unforwarded peer still counts. */
const PROXIED: ClientIpPolicy = { trustProxy: true, allowDirectLoopback: true };
/** A trusted proxy the operator has told us not to trust the peer behind. */
const PROXIED_STRICT: ClientIpPolicy = { trustProxy: true, allowDirectLoopback: false };

describe('resolveClientIp without a trusted proxy', () => {
  it('keeps the socket peer', () => {
    expect(
      resolveClientIp(headers({ 'x-forwarded-for': '127.0.0.1' }), '203.0.113.5', DIRECT)
    ).toBe('203.0.113.5');
  });

  // The setting only ever decides what an *unforwarded* request is worth behind
  // a proxy. Reading it here would let a config change move a guard on a machine
  // that has no proxy at all.
  it('ignores allowDirectLoopback, which is not its question', () => {
    const strictDirect: ClientIpPolicy = { trustProxy: false, allowDirectLoopback: false };
    expect(resolveClientIp(headers(), '127.0.0.1', strictDirect)).toBe('127.0.0.1');
    expect(resolveClientIp(headers(), '127.0.0.1', DIRECT)).toBe('127.0.0.1');
  });

  it('answers unknown when there is no peer to read', () => {
    expect(resolveClientIp(headers(), undefined, DIRECT)).toBe('unknown');
  });
});

describe('resolveClientIp behind a trusted proxy', () => {
  it('reads the hop the proxy appended, not the one the caller claimed', () => {
    expect(
      resolveClientIp(headers({ 'x-forwarded-for': '127.0.0.1, 203.0.113.5' }), '127.0.0.1', {
        ...PROXIED,
      })
    ).toBe('203.0.113.5');
  });

  // Both pass through at least one of the documented proxies as the caller wrote them.
  it.each(['cf-connecting-ip', 'x-real-ip'])('never reads %s', (name) => {
    expect(resolveClientIp(headers({ [name]: '198.51.100.9' }), '127.0.0.1', PROXIED)).toBe(
      '127.0.0.1'
    );
  });

  it('refuses a hop too long to be an address', () => {
    expect(
      resolveClientIp(headers({ 'x-forwarded-for': '9'.repeat(500) }), '203.0.113.5', PROXIED)
    ).toBe('203.0.113.5');
  });

  // The appended hop is evidence either way, so the setting cannot reach it.
  it('reads the appended hop whatever allowDirectLoopback says', () => {
    const forwarded = headers({ 'x-forwarded-for': '127.0.0.1, 203.0.113.5' });
    expect(resolveClientIp(forwarded, '127.0.0.1', PROXIED_STRICT)).toBe('203.0.113.5');
  });

  it('takes the loopback peer when the proxy appended nothing', () => {
    expect(resolveClientIp(headers(), '127.0.0.1', PROXIED)).toBe('127.0.0.1');
  });

  it('takes the peer when the appended hop is blank', () => {
    expect(
      resolveClientIp(headers({ 'x-forwarded-for': '127.0.0.1, ' }), '127.0.0.1', PROXIED)
    ).toBe('127.0.0.1');
  });

  // Falling back does not promote anyone: a peer that is not loopback still
  // fails the guard, it just fails it for the reason that names the address.
  it('does not turn a remote peer into a local caller', () => {
    expect(resolveClientIp(headers(), '203.0.113.5', PROXIED)).toBe('203.0.113.5');
  });

  it('refuses the proxy’s own address when the fallback is off', () => {
    expect(resolveClientIp(headers(), '127.0.0.1', PROXIED_STRICT)).toBe(UNVERIFIED_CLIENT_IP);
  });

  it('refuses a blank appended hop when the fallback is off', () => {
    expect(
      resolveClientIp(headers({ 'x-forwarded-for': '127.0.0.1, ' }), '127.0.0.1', {
        ...PROXIED_STRICT,
      })
    ).toBe(UNVERIFIED_CLIENT_IP);
  });

  // `unknown` and `unverified` both refuse, but they refuse differently: one
  // says nothing answered, the other says the operator asked us not to accept
  // what did. Keeping them apart is what lets the page name the setting.
  it('separates an unestablished address from a missing one', () => {
    expect(resolveClientIp(headers(), undefined, PROXIED)).toBe('unknown');
    expect(resolveClientIp(headers(), undefined, PROXIED_STRICT)).toBe(UNVERIFIED_CLIENT_IP);
  });
});
