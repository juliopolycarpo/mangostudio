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

/** Upper bound on a plausible IP token (IPv6 + zone id ≈ 50 chars); reject longer. */
const MAX_CLIENT_IP_LENGTH = 64;

/**
 * Trimmed IP candidate, or null when it is empty or implausibly long. Bounds the
 * store-key size so a hostile forwarded header cannot push megabyte-long keys
 * into memory. // Usage: sanitizeClientIp(' 1.2.3.4 ') // → "1.2.3.4"
 */
function sanitizeClientIp(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CLIENT_IP_LENGTH) return null;
  return trimmed;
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
