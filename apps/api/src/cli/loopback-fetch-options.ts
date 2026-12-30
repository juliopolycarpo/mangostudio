/**
 * `fetch` options for a request to a hub on this machine. Bun sends every request through
 * `HTTP_PROXY`, loopback ones too unless `NO_PROXY` lists them, so the request would reach
 * the proxy with whatever credential it carries, and never the hub.
 *
 * `proxy: false` is what turns that off per request. Bun's types leave it out;
 * `loopback-proxy.test.ts` fails if a Bun upgrade stops honouring it.
 */
export const LOOPBACK_FETCH_OPTIONS = { proxy: false } as unknown as BunFetchRequestInit;
