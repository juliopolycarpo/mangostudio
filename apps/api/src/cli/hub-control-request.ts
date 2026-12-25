/**
 * Send a control request (`routes/hub-control.ts`) to the hub a state file names, over loopback
 * and with the file's control token (see `lib/hub-control.ts`).
 */

import { HUB_CONTROL_TOKEN_HEADER } from '../lib/hub-control';
import type { ServerState } from '../lib/server-state';
import { resolveLocalTarget } from './health';
import { LOOPBACK_FETCH_OPTIONS } from './loopback-fetch-options';

export interface HubControlRequestOptions {
  readonly method: 'GET' | 'POST';
  /** Sent as JSON. */
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
}

/** `refusal` says why there is no answer, as a clause for the line the CLI prints. */
export type HubControlAnswer = { readonly response: Response } | { readonly refusal: string };

/**
 * Never throws. Refuses without dialling when the state file carries no token (a hub from before
 * this existed) or names a host that is not loopback-reachable. The token is sent to nothing else.
 * // Usage: await requestHubControl(state, HUB_ACCOUNTS_PATH, { method: 'GET', timeoutMs: 5_000 })
 */
export async function requestHubControl(
  state: ServerState,
  path: string,
  options: HubControlRequestOptions
): Promise<HubControlAnswer> {
  if (!state.controlToken) return { refusal: 'this hub did not record a control token' };
  // The host comes from a local file; only dial an address that is this machine.
  const target = resolveLocalTarget(state.host);
  if (target === null) return { refusal: `the hub listens on ${state.host}, not on loopback` };
  // The port comes from the same file; a value that is not a TCP port is never dialled.
  if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65_535) {
    return { refusal: `the state file names an invalid port (${state.port})` };
  }
  try {
    const response = await (options.fetch ?? fetch)(`http://${target}:${state.port}${path}`, {
      ...LOOPBACK_FETCH_OPTIONS,
      method: options.method,
      headers: {
        [HUB_CONTROL_TOKEN_HEADER]: state.controlToken,
        ...(options.body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    return { response };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { refusal: `the hub could not be reached (${detail})` };
  }
}
