/**
 * Runs one builtin call under the time limit its settings give it. The main turn
 * and subagents both execute builtins through here.
 */

import { executeTool } from '../../../services/tools';
import { GENERATE_IMAGE_TOOL_NAME } from '../../../services/tools/builtin/generate-image';
import {
  resolveEffectiveToolTimeoutMs,
  startToolTimeout,
  ToolExecutionTimedOutError,
} from '../../../services/tools/execution-timeout';
import type {
  EffectiveToolSettings,
  RegisteredTool,
  ToolContext,
} from '../../../services/tools/types';

/**
 * `context.signal` is the caller's own; the tool gets one that also aborts at the deadline,
 * unless it manages its own.
 *
 * // Usage: await executeBuiltinTool({ tool, effectiveSettings }, args, context)
 */
export async function executeBuiltinTool(
  resolved: { tool: RegisteredTool; effectiveSettings: EffectiveToolSettings },
  args: Record<string, unknown>,
  context: ToolContext
): Promise<unknown> {
  const { tool, effectiveSettings } = resolved;
  const { name } = tool.definition;
  const timeoutMs = resolveEffectiveToolTimeoutMs(tool, effectiveSettings);
  const parentSignal = context.signal;
  const run = (signal: AbortSignal | undefined) =>
    executeTool(name, args, { ...context, signal }, effectiveSettings, resolved);

  // The image tool ends itself at a deadline it can read off its signal, and its
  // result then keeps the images made before it. A second timer would drop them.
  if (name === GENERATE_IMAGE_TOOL_NAME) {
    const guard = startToolTimeout(parentSignal, name, timeoutMs);
    try {
      return await run(guard.signal);
    } finally {
      guard.dispose();
    }
  }

  // Tools that enforce their own timeout (e.g. shells) get no second, equally long
  // timer: it can win the race and reject before the tool has finished killing and
  // reaping its child process.
  if (tool.settings.managesOwnTimeout) return run(parentSignal);

  const deadline = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
  return withToolTimeout(run(signal), name, timeoutMs, deadline);
}

function withToolTimeout<T>(
  promise: Promise<T>,
  name: string,
  timeoutMs: number,
  abortController: AbortController
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      abortController.abort();
      reject(new ToolExecutionTimedOutError(`Tool "${name}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId);
  });
}
