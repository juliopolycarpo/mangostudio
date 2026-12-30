/** Headers a reverse proxy adds. Any of them means the socket peer is not the real caller. */
const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
] as const;

/**
 * Whether a proxy says it passed the request on. A proxy can also say nothing, so
 * false does not prove that the caller is on this machine.
 */
export function hasProxyHeader(headers: Headers): boolean {
  return PROXY_HEADERS.some((name) => headers.has(name));
}
