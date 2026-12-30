/**
 * The hub's deadline for one MCP tool call. A protocol request deadline is a
 * single timer, and this one has to stop while the server waits for a person to
 * fill in a form, so the hub keeps it here.
 */

import { ToolExecutionTimedOutError } from '../tools/execution-timeout';

export interface McpCallDeadline {
  /** Aborts when the deadline passes; hand it to the request so the call is cancelled. */
  readonly signal: AbortSignal;
  /** Stops the call's clock and runs the form clock while at least one form is open. */
  formOpened(): void;
  /** Once no form is open, gives the call its full limit again. */
  formClosed(): void;
  /** Settles with `work`, or rejects when the deadline passes first. */
  bound<T>(work: Promise<T>): Promise<T>;
  dispose(): void;
}

export interface McpCallDeadlineLimits {
  /** Time the call may run with no form open. */
  readonly callMs: number;
  /** Time all its forms together may stay open. */
  readonly formMs: number;
  /** Names the call in the timeout message. */
  readonly label: string;
}

/**
 * Starts the deadline of one call.
 * // Usage: const deadline = startMcpCallDeadline({ callMs, formMs, label: 'docs/search' });
 */
export function startMcpCallDeadline(limits: McpCallDeadlineLimits): McpCallDeadline {
  const controller = new AbortController();
  const expired = Promise.withResolvers<never>();
  // Nobody may be listening yet, or any more, when the timer fires.
  expired.promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let openForms = 0;
  let formLeftMs = limits.formMs;
  let formsSince = 0;

  const arm = (ms: number, what: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new ToolExecutionTimedOutError(
        `MCP tool call "${limits.label}" timed out: ${what}`
      );
      controller.abort(error);
      expired.reject(error);
    }, ms);
  };
  const armCall = () => arm(limits.callMs, `no result within ${limits.callMs}ms`);
  armCall();

  return {
    signal: controller.signal,
    formOpened() {
      openForms += 1;
      if (openForms > 1) return;
      formsSince = Date.now();
      arm(formLeftMs, `its forms had no answer within ${limits.formMs}ms`);
    },
    formClosed() {
      openForms -= 1;
      if (openForms > 0) return;
      formLeftMs = Math.max(0, formLeftMs - (Date.now() - formsSince));
      armCall();
    },
    bound: (work) => Promise.race([work, expired.promise]),
    dispose: () => clearTimeout(timer),
  };
}
