/**
 * Every reply this hub is writing, so a stopping hub can end them in order: no
 * new reply starts, the running ones get a short grace in which their tools and
 * runtimes still work, and what is left is aborted with `server_restart`, so it
 * is stored as interrupted instead of staying "generating" until the next boot.
 *
 * Separate from the active-turn registry, which is keyed by message and answers
 * "may this chat start a turn": a `/respond` or `/generate` request holds no such
 * slot, but a stop has to end it all the same.
 */

import type { TurnInterruptionReasonCode } from '@mangostudio/shared/turn-recovery';

import { assertAccountOpen } from '../../../lib/account-gate';
import { whenCallingApiKeyEnds } from '../../../plugins/api-key-connections';

/** How long a running reply may go on after the stop began. */
export const REPLY_SHUTDOWN_GRACE_MS = 5_000;
/**
 * How long the hub then waits for the aborted replies to be stored before it
 * closes their tools. A tool that ignores the abort ends when its runtime closes.
 */
export const REPLY_ABORT_SETTLE_MS = 2_000;

/** A reply asked to start after the hub began to stop. */
export class HubStoppingError extends Error {
  constructor() {
    super('MangoStudio is stopping, so no new reply can start. Try again when it is back.');
    this.name = 'HubStoppingError';
  }
}

type AbortReply = (reasonCode: TurnInterruptionReasonCode) => void;

const runningReplies = new Set<{ readonly userId: string; readonly abort: AbortReply }>();
let stopping = false;
let notifyIdle: (() => void) | undefined;

/**
 * Records a running reply until the returned release is called. Throws
 * {@link HubStoppingError} once the hub is stopping and `AccountClosedError` once the
 * account is being deleted, so call it before the first row of the reply is written.
 *
 * A reply an API key started is aborted when the key ends, as if its owner had
 * pressed stop: they revoked the key, or chose when it expires.
 *
 * @example
 * const release = trackRunningReply(userId, (reasonCode) => controller.abort(reasonCode));
 */
export function trackRunningReply(userId: string, abort: AbortReply): () => void {
  if (stopping) throw new HubStoppingError();
  assertAccountOpen(userId);
  const reply = { userId, abort };
  runningReplies.add(reply);
  const forgetApiKey = whenCallingApiKeyEnds(() => abort('user_cancelled'));
  return () => {
    forgetApiKey();
    runningReplies.delete(reply);
    if (runningReplies.size === 0) notifyIdle?.();
  };
}

/**
 * Runs a reply that answers in one response. Its signal aborts with the caller's
 * own signal or, at the end of the grace, with `server_restart`.
 *
 * @example
 * return runTrackedReply(input.userId, input.signal, (signal) => writeReply({ ...input, signal }, db));
 */
export async function runTrackedReply<Result>(
  userId: string,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<Result>
): Promise<Result> {
  const controller = new AbortController();
  const release = trackRunningReply(userId, (reasonCode) => controller.abort(reasonCode));
  try {
    return await run(
      callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
    );
  } finally {
    release();
  }
}

/**
 * Refuses new replies and ends the running ones. Resolves at once when there are
 * none, and never later than the two limits together.
 *
 * @example
 * await stopRunningReplies();
 */
export async function stopRunningReplies(
  limits: { graceMs?: number; settleMs?: number } = {}
): Promise<void> {
  stopping = true;
  if (await repliesEndWithin(limits.graceMs ?? REPLY_SHUTDOWN_GRACE_MS)) return;
  for (const reply of runningReplies) {
    try {
      reply.abort('server_restart');
    } catch (error) {
      console.warn('[api] A running reply could not be aborted during shutdown:', error);
    }
  }
  await repliesEndWithin(limits.settleMs ?? REPLY_ABORT_SETTLE_MS);
}

async function repliesEndWithin(limitMs: number): Promise<boolean> {
  if (runningReplies.size === 0) return true;
  const idle = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => idle.resolve(false), limitMs);
  notifyIdle = () => idle.resolve(true);
  try {
    return await idle.promise;
  } finally {
    clearTimeout(timer);
    notifyIdle = undefined;
  }
}

/**
 * Aborts every running reply of one account. They end on their own time; ask
 * {@link hasRunningReply} whether they have.
 */
export function abortRepliesOf(userId: string, reasonCode: TurnInterruptionReasonCode): void {
  for (const reply of runningReplies) if (reply.userId === userId) reply.abort(reasonCode);
}

/** Whether a reply of the account is still being written. */
export function hasRunningReply(userId: string): boolean {
  return [...runningReplies].some((reply) => reply.userId === userId);
}

/** Test seam: accept replies again. */
export function resetReplyShutdownForTest(): void {
  stopping = false;
  runningReplies.clear();
}
