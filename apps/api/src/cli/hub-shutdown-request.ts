/**
 * Ask the running hub to shut down over loopback, presenting the control token from the state
 * file (see `lib/hub-control.ts`). The caller waits for the pid to exit; an accepted request only
 * means the hub has begun its graceful stop.
 */

import { HUB_SHUTDOWN_PATH } from '../lib/hub-control';
import type { ServerState } from '../lib/server-state';
import { requestHubControl } from './hub-control-request';

/**
 * How long the request itself may take. The hub answers 202 before it starts stopping, so a
 * loopback round trip that takes longer than this is not going to be accepted.
 */
export const SHUTDOWN_REQUEST_TIMEOUT_MS = 1_000;

/** `reason` names why the hub was not asked, or why it declined, for the line the CLI prints. */
export type HubShutdownAnswer = { accepted: true } | { accepted: false; reason: string };

/** `timeoutMs` caps the round trip; {@link SHUTDOWN_REQUEST_TIMEOUT_MS} when omitted. */
export type HubShutdownRequester = (
  state: ServerState,
  options?: { readonly timeoutMs?: number }
) => Promise<HubShutdownAnswer>;

export interface HubShutdownRequestDeps {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * POST the shutdown request. Never throws: any failure is a refusal with a reason, so the caller
 * can fall back to ending the process.
 * // Usage: await requestHubShutdown(state) // → { accepted: true }
 */
export async function requestHubShutdown(
  state: ServerState,
  deps: HubShutdownRequestDeps = {}
): Promise<HubShutdownAnswer> {
  const answer = await requestHubControl(state, HUB_SHUTDOWN_PATH, {
    method: 'POST',
    timeoutMs: deps.timeoutMs ?? SHUTDOWN_REQUEST_TIMEOUT_MS,
    ...(deps.fetch && { fetch: deps.fetch }),
  });
  if ('refusal' in answer) return { accepted: false, reason: answer.refusal };
  if (answer.response.status === 202) return { accepted: true };
  return { accepted: false, reason: `the hub answered HTTP ${answer.response.status}` };
}
