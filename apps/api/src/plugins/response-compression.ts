/**
 * gzip for the few large JSON API responses sent to a peer that is not this machine.
 *
 * Loopback is the default deployment, and there compression only spends CPU:
 * the bytes never leave the host. A hub served with `--host` to a LAN is where
 * it pays, so the peer decides. The rules are narrow on purpose:
 *
 * - An allowlist of route patterns, declared where the plugin is mounted. A new
 *   route is never compressed until someone decides it should be: a body that
 *   echoes a credential next to caller-chosen text is exposed to BREACH-style
 *   length attacks once compressed, and an opt-out list fails open for the next
 *   such route. See `docs/architecture/hub-runtime.md`.
 * - A JSON answer, read after Elysia has checked it against the route's response
 *   schema. Other media types (SSE, files, the Better Auth passthrough) are left
 *   unread, and so is a body that declares more than {@link COMPRESSION_MAX_BYTES}.
 *   The JSON body is read whole, so a route that streams JSON must not be listed.
 * - GET only (HEAD and conditional answers keep their headers), 2xx only,
 *   nothing already carrying a `Content-Encoding`, nothing marked `no-transform`.
 * - Between {@link COMPRESSION_MIN_BYTES} and {@link COMPRESSION_MAX_BYTES}.
 *   `Bun.gzipSync` blocks the event loop (about 4 ms per 0.5 MB), so a body over
 *   the ceiling goes out as identity rather than stalling every other request.
 * - The socket peer, never a forwarded header, decides "remote". A hub behind a
 *   reverse proxy sees the proxy's loopback address and sends identity; the
 *   proxy owns compression there.
 *
 * gzip only: browsers send `Accept-Encoding: gzip, deflate` without `br` or
 * `zstd` to a plain-HTTP address, and Bun has no native Brotli encoder.
 * Level 1 was chosen from `scripts/bench/api-json-compression.ts`: it wins
 * end to end on any link below roughly 450 to 600 Mbit/s for a 500 KB transcript page,
 * where level 6 only breaks even below about 160 Mbit/s.
 */

import { Elysia } from 'elysia';

import { varyOn } from '../lib/http-cache';
import { isLoopback } from '../lib/ip-address';
import { negotiateEncoding } from '../server/accept-encoding';

/** Below this the saving is a few hundred bytes and not worth a `Vary` split. */
export const COMPRESSION_MIN_BYTES = 8 * 1024;

/**
 * Above this the body goes out as identity. Level 1 takes about 4 ms per
 * 0.5 MB, all of it on the event loop; 2 MiB keeps one response under roughly
 * 20 ms. A transcript page holds at most 100 messages (`PAGE_LIMIT_MAX`) and a
 * seeded 100-message page measures about 1 MB, so the ceiling is rarely reached:
 * only a page whose messages average more than about 20 KB, such as one full of
 * large tool results, goes out as identity.
 */
export const COMPRESSION_MAX_BYTES = 2 * 1024 * 1024;

/** Fastest zlib level: the best break-even link speed in the benchmark. */
export const COMPRESSION_GZIP_LEVEL = 1;

export interface ResponseCompressionOptions {
  /**
   * Route patterns (e.g. `/api/chats/:id/messages`, `:name` is one segment)
   * whose responses may be compressed. A trailing slash is ignored.
   */
  readonly routes: readonly string[];
  /**
   * The address of the socket peer, or undefined when unknown. Defaults to
   * Bun's `server.requestIP`. Unknown counts as local: refusing to compress is
   * the safe direction.
   */
  readonly peerAddress?: (request: Request, server: PeerSource | null) => string | undefined;
}

/** The slice of Bun's `Server` this plugin reads. */
export interface PeerSource {
  requestIP(request: Request): { address: string } | null;
}

const defaultPeerAddress: NonNullable<ResponseCompressionOptions['peerAddress']> = (
  request,
  server
) => server?.requestIP(request)?.address;

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * A pattern such as `/api/chats/:id/messages` as an anchored matcher: `:name`
 * stands for one path segment. The request path is matched rather than the
 * router's pattern because Elysia leaves the pattern undefined for routes
 * declared inside a `group`.
 */
function patternMatcher(pattern: string): RegExp {
  const source = stripTrailingSlash(pattern)
    .split('/')
    .map((segment) =>
      segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('/');
  return new RegExp(`^${source}$`);
}

/** Weaken a strong validator: the gzip bytes are not the identity bytes it named. */
function weakenEtag(etag: string): string {
  return etag.startsWith('W/') ? etag : `W/${etag}`;
}

/** A finished JSON `Response`'s declared length, or undefined when absent or not a count. */
function declaredLength(response: Response): number | undefined {
  const text = response.headers.get('content-length');
  if (text === null || !/^\d+$/.test(text)) return undefined;
  return Number(text);
}

/** Whether a finished answer is one this plugin may encode, before its size is known. */
function isCompressible(response: Response): boolean {
  const { headers } = response;
  return (
    response.ok &&
    response.body !== null &&
    /^application\/json\b/i.test(headers.get('content-type') ?? '') &&
    !headers.has('content-encoding') &&
    !/\bno-transform\b/i.test(headers.get('cache-control') ?? '') &&
    (declaredLength(response) ?? 0) <= COMPRESSION_MAX_BYTES
  );
}

/** Adds `Accept-Encoding` to the answer's `Vary`, next to what is there. */
function varyOnEncoding(headers: Headers): void {
  const field = { vary: headers.get('vary') ?? undefined };
  varyOn(field, 'Accept-Encoding');
  if (field.vary) headers.set('vary', field.vary);
}

async function compress(request: Request, response: Response): Promise<Response> {
  if (!isCompressible(response)) return response;

  // Whether this response may be encoded depends on the request's header from here on, so every
  // cache must key on it, whichever way this request goes.
  const { headers, status, statusText } = response;
  varyOnEncoding(headers);
  if (negotiateEncoding(request.headers.get('accept-encoding'), ['gzip']) !== 'gzip') {
    return response;
  }

  const raw = new Uint8Array(await response.arrayBuffer());
  headers.set('content-length', String(raw.byteLength));
  if (raw.byteLength < COMPRESSION_MIN_BYTES || raw.byteLength > COMPRESSION_MAX_BYTES) {
    return new Response(raw, { status, statusText, headers });
  }

  const etag = headers.get('etag');
  if (etag !== null) headers.set('etag', weakenEtag(etag));
  headers.set('content-encoding', 'gzip');
  const packed = Bun.gzipSync(raw, { level: COMPRESSION_GZIP_LEVEL });
  headers.set('content-length', String(packed.byteLength));
  return new Response(packed, { status, statusText, headers });
}

/** Elysia's fetch handler; Bun passes its server, `app.handle()` passes nothing. */
type FetchHandler = (request: Request, server?: PeerSource) => Response | Promise<Response>;

export function responseCompression(options: ResponseCompressionOptions) {
  const peerAddress = options.peerAddress ?? defaultPeerAddress;
  const matchers = options.routes.map(patternMatcher);

  const applies = (request: Request, server: PeerSource | undefined): boolean => {
    if (request.method !== 'GET') return false;
    // Before the path: the default deployment is loopback and stops here.
    const peer = peerAddress(request, server ?? null);
    if (peer === undefined || isLoopback(peer)) return false;
    const path = stripTrailingSlash(new URL(request.url).pathname);
    return matchers.some((matcher) => matcher.test(path));
  };

  // `wrap`, not a `mapResponse` hook: Elysia runs that hook before it checks a handler's value
  // against the response schema, and skips the check for a `Response`, so a body compressed there
  // would go out unchecked. Unnamed on purpose: each mount injects its own allowlist, and Elysia
  // deduplicates named plugins.
  return new Elysia().wrap<FetchHandler>((fetch) => (request, server) => {
    const answer = fetch(request, server);
    if (!applies(request, server)) return answer;
    return Promise.resolve(answer).then((response) => compress(request, response));
  });
}
