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
 * `context.signal` is the caller's own; the tool gets one that also aborts at the deadline.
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
  const run = (signal: AbortSignal) =>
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

  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) timeoutController.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const toolPromise = run(timeoutController.signal);

    // Tools that enforce their own timeout (e.g. shells) are not wrapped,
    // because a second, equally-long timer can win the race and reject
    // before the tool has finished killing and reaping its child process.
    return tool.settings.managesOwnTimeout
      ? await toolPromise
      : await withToolTimeout(toolPromise, name, timeoutMs, timeoutController);
  } finally {
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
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
