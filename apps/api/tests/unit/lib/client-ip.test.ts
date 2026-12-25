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
  countedAddress,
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

  it.each([
    ['203.0.113.5:4711', '203.0.113.5'],
    ['[2001:db8::1]:4711', '2001:db8::1'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['[fe80::1%eth0]:4711', 'fe80::1%eth0'],
    ['[::ffff:192.0.2.1]:4711', '::ffff:192.0.2.1'],
    ['127.0.0.1:4711', '127.0.0.1'],
    // Nothing to take off: the last group of a bare IPv6 address is not a port.
    ['2001:db8::1:4711', '2001:db8::1:4711'],
    ['::1', '::1'],
    // No address with a port: left as it is.
    ['203.0.113.5:', '203.0.113.5:'],
    ['203.0.113.500:4711', '203.0.113.500:4711'],
    ['[203.0.113.5]:4711', '[203.0.113.5]:4711'],
    ['example.test:4711', 'example.test:4711'],
  ])('reads the hop %p as %p', (hop, address) => {
    const received = resolveClientIp(
      headers({ 'x-forwarded-for': `192.0.2.9:1, ${hop}` }),
      '127.0.0.1',
      PROXIED
    );
    expect(received).toBe(address);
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

describe('countedAddress', () => {
  it.each([
    ['203.0.113.5', '203.0.113.5'],
    // IPv6: one counter per /64, however the address is spelled.
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:ffff::', '2001:db8:1:2::/64'],
    ['2001:db8:1:3::1', '2001:db8:1:3::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['1::3:4:5:6:7', '1:0:0:3::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
    // The zone id names an interface of this machine, not another network.
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['fe80::2%eth1', 'fe80:0:0:0::/64'],
    // IPv4-mapped: the IPv4 address, never the /64 that all of them share.
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:c000:0201', '192.0.2.1'],
    ['0:0:0:0:0:ffff:192.0.2.2', '192.0.2.2'],
    // No address: left as it is, and nothing throws.
    ['', ''],
    ['unverified', 'unverified'],
    ['1.2.3.4%eth0', '1.2.3.4%eth0'],
    ['[2001:db8::1]', '[2001:db8::1]'],
    ['2001:db8:::1', '2001:db8:::1'],
    ['12345::1', '12345::1'],
    ['%', '%'],
  ])('counts %p as %p', (address, counted) => {
    expect(countedAddress(address)).toBe(counted);
  });
});
