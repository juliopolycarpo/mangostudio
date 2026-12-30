/**
 * The address of the caller. The rate limits (requests, sign-in, runtime upgrades) count by it, and
 * the local-surface guard judges it: whether the browser is at this machine's keyboard and may
 * install a runtime, restart this hub, or read its raw log.
 *
 * The socket peer cannot be forged, but behind a reverse proxy it is always the
 * proxy — a deployment that terminates TLS in nginx hands every request the
 * same loopback peer. `trustProxy` is the operator saying a proxy is there, and
 * it is the only thing that lets a header outrank the peer.
 *
 * Then the answer is the **last** `X-Forwarded-For` hop, the only one the proxy itself
 * writes. nginx's `$proxy_add_x_forwarded_for` appends the address it saw to whatever the
 * caller sent, and so does Caddy's `reverse_proxy` for a peer in its `trusted_proxies`. A
 * caller that could pick its address would escape every limit, use up somebody else's, or
 * pass for a browser on this machine. The other headers are no safer: a client-sent
 * `CF-Connecting-IP` passes through both proxies untouched, and `X-Real-IP` through Caddy.
 */

import { isIPv4, isIPv6 } from 'node:net';

/** Upper bound on a plausible IP token (IPv6 + zone id ≈ 50 chars); reject longer. */
const MAX_CLIENT_IP_LENGTH = 64;

/**
 * `value` without the port, or the brackets, that some proxies write around the address (Azure's
 * do). A port changes with every connection, so a limit would count each one apart, and Better
 * Auth reads no address at all and counts every caller together. An IPv6 address without
 * brackets has no port that could be told from its last group, so it stays as it is.
 * // Usage: withoutPort('203.0.113.5:4711') // → "203.0.113.5"
 */
function withoutPort(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value)?.[1];
  if (bracketed !== undefined && isIPv6(bracketed)) return bracketed;
  const ipv4 = /^([\d.]+):\d+$/.exec(value)?.[1];
  return ipv4 !== undefined && isIPv4(ipv4) ? ipv4 : value;
}

/**
 * Trimmed IP candidate, or null when it is empty or implausibly long. Bounds the
 * store-key size so a hostile forwarded header cannot push megabyte-long keys
 * into memory. // Usage: sanitizeClientIp(' 1.2.3.4 ') // → "1.2.3.4"
 */
function sanitizeClientIp(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CLIENT_IP_LENGTH) return null;
  return withoutPort(trimmed);
}

/** The two `[security]` settings that say which evidence of an address counts. */
export interface ClientIpPolicy {
  /** `security.trustProxy` — whether a forwarded header may outrank the peer. */
  readonly trustProxy: boolean;
  /** `security.allowDirectLoopback` — whether an unforwarded peer still counts. */
  readonly allowDirectLoopback: boolean;
}

/**
 * The address a caller gets when a trusted proxy appended no hop and the direct
 * fallback is off. Not a loopback address, so every guard refuses it; distinct
 * from `'unknown'` so the refusal can say the address was never established
 * rather than that it was established and found remote.
 */
export const UNVERIFIED_CLIENT_IP = 'unverified';

/**
 * Resolve the caller's address, as described at the top of this file.
 *
 * A trusted proxy that appends no hop leaves the peer as the only candidate, and that peer is
 * the proxy, on loopback: taking it places every remote browser at this machine's keyboard.
 * `security.allowDirectLoopback` decides: on (the default) the peer stands, so a
 * browser talking to the hub directly keeps its machine page; off, the caller is
 * `UNVERIFIED_CLIENT_IP` and the guard refuses in a way that names the setting
 * rather than claiming the caller is somewhere else.
 *
 * Returns `'unknown'` when no source yields a usable address. That is not a loopback address,
 * so a caller the hub cannot identify is not one the guard places at its own keyboard.
 *
 * Takes `headers` and `peerIp` as discrete arguments rather than the request or the
 * whole Elysia context on purpose. Elysia statically analyzes hook source to
 * decide what to materialize: handing a hook the full context (or the bare
 * `request`) makes it treat the body as "maybe used" and eagerly parse it,
 * which consumes the stream before the Better Auth passthrough can read it
 * (`ERR_BODY_ALREADY_USED`) — and also drops the `set` mutations made later in
 * the request. Referencing only the `headers` sub-object sidesteps both.
 *
 * // Usage: resolveClientIp(headers, server?.requestIP(request)?.address, getConfig().security)
 */
export function resolveClientIp(
  headers: Headers,
  peerIp: string | undefined,
  policy: ClientIpPolicy
): string {
  if (!policy.trustProxy) return sanitizeClientIp(peerIp) ?? 'unknown';

  const appended = sanitizeClientIp(headers.get('x-forwarded-for')?.split(',').at(-1));
  if (appended) return appended;
  if (!policy.allowDirectLoopback) return UNVERIFIED_CLIENT_IP;
  return sanitizeClientIp(peerIp) ?? 'unknown';
}

/**
 * What a rate limit counts an address as: an IPv6 address by its /64 network, everything else by
 * itself. A provider hands out at least a /64, so a client there has 2^64 addresses and would
 * never reach a limit on one of them. Better Auth counts sign-ins the same way.
 *
 * An IPv4-mapped address is the IPv4 one, and a value that is no address stays as it is. The
 * local-surface guard judges the exact address and never this.
 *
 * // Usage: countedAddress('2001:db8::1') // → "2001:db8:0:0::/64"
 */
export function countedAddress(clientIp: string): string {
  const [address = ''] = clientIp.split('%'); // Without the zone id.
  if (!isIPv6(address)) return clientIp;
  // The URL parser spells every form of one address the same way: lower case, no leading
  // zeros, no dotted tail.
  const spelled = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head = [], tail = []] = spelled.split('::').map((side) => side.split(':').filter(Boolean));
  const omitted = Array<string>(8 - head.length - tail.length).fill('0');
  const groups = [...head, ...omitted, ...tail];
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return groups
      .slice(6)
      .map((group) => Number.parseInt(group, 16))
      .flatMap((value) => [value >> 8, value & 0xff])
      .join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}
