// Shared readiness probe for the binary and Docker smoke scripts.
//
// Polls an HTTP endpoint until it reports 2xx or the configured budget is
// exhausted, then throws. Centralised here so the binary smoke
// (scripts/test-build.ts) can share one source of truth with the bash helper
// scripts/release/wait-for-health.sh. Keep the default budget in lockstep with
// that shell helper's 30 × 1s = 30s default so all readiness probes stay
// consistent; bump the Windows budget because process spawn + first-request
// JIT/disk warmup on Windows GitHub runners routinely blows past 7-8s
// (see issue #377: the previous 15 × 500ms = 7.5s budget was tight enough to
// flake the `Binary windows-x64` job on otherwise healthy cold starts).

import { pickPlatformBudgetMs } from './platform-budget';

/** Default readiness budget in milliseconds; matches wait-for-health.sh (30 × 1s). */
export const DEFAULT_READY_BUDGET_MS = 30_000;

/**
 * Windows-specific readiness budget. GitHub `windows-*` runners need noticeably
 * more headroom for process spawn + first-request warmup than Linux/macOS.
 */
export const WIN32_READY_BUDGET_MS = 60_000;

/** Delay between probes in milliseconds. */
export const POLL_INTERVAL_MS = 500;

/** The part of `fetch` a probe uses, so a test can hand in a fake without the rest of its surface. */
type HealthRequest = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export interface WaitForServerReadyOptions {
  /** Total time to wait before throwing. Overrides the platform default. */
  budgetMs?: number;
  /** Delay between probes. Overrides `POLL_INTERVAL_MS`. */
  intervalMs?: number;
  /** The request function. Defaults to the global `fetch`, read on every probe. */
  fetch?: HealthRequest;
  /**
   * Ends the wait early, rejecting with the signal's reason (or an abort error). For a caller that
   * knows something the poll cannot, such as the server process having already exited.
   */
  signal?: AbortSignal;
}

/**
 * Resolve the platform-default readiness budget. Windows gets the longer
 * budget; everything else gets the shared default that matches the bash helper.
 * Exported separately from `waitForServerReady` so unit tests can pin the value
 * without spinning up an HTTP loop.
 * @example const budgetMs = resolveReadyBudgetMs();
 */
export function resolveReadyBudgetMs(): number {
  return pickPlatformBudgetMs(DEFAULT_READY_BUDGET_MS, WIN32_READY_BUDGET_MS);
}

/**
 * Poll `url` until it responds with any 2xx status or the configured budget
 * is exhausted. Connection-level failures (refused,
 * reset) are treated as "not ready yet" and retried; the timeout path throws
 * with the URL and elapsed budget so the caller can surface a useful message.
 * Requests, response bodies and poll intervals share the same deadline.
 * @example await waitForServerReady('http://127.0.0.1:3001/api/health', { budgetMs: 30_000 });
 */
export async function waitForServerReady(
  url: string,
  options: WaitForServerReadyOptions = {}
): Promise<void> {
  const budgetMs = options.budgetMs ?? resolveReadyBudgetMs();
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), budgetMs);
  const cancelled = options.signal;
  const forwardCancel = () => controller.abort();
  cancelled?.addEventListener('abort', forwardCancel, { once: true });

  try {
    while (performance.now() < deadline) {
      cancelled?.throwIfAborted();
      if (await probeServerReady(url, controller.signal, options.fetch ?? fetch)) return;
      cancelled?.throwIfAborted();
      const remainingMs = Math.max(0, deadline - performance.now());
      await Bun.sleep(Math.min(intervalMs, remainingMs));
    }
  } finally {
    clearTimeout(timeout);
    cancelled?.removeEventListener('abort', forwardCancel);
    controller.abort();
  }

  throw new Error(`Server never became ready at ${url} within ${budgetMs}ms`);
}

/** Check status without retaining a response body or an unbounded request. */
async function probeServerReady(
  url: string,
  signal: AbortSignal,
  request: HealthRequest
): Promise<boolean> {
  let response: Response;
  try {
    response = await request(url, { signal });
  } catch {
    // Connection refused / reset / EAI_AGAIN — server is not ready yet.
    return false;
  }

  try {
    await response.body?.cancel();
  } catch {
    // An already-errored body must not override readiness from the headers.
  }
  return response.ok;
}
