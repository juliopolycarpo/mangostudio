/**
 * Runs the protocol check lanes: most of them at once, and those that must have
 * the checkout to themselves afterwards, one at a time.
 *
 * @example
 * exitWithResults(await runProtocolTasks(protocolCheckTasks(args), runTask));
 */

import type { RunResult } from '../lib/exec';
import { error } from '../lib/log';
import type { ProtocolTask } from './tasks';

/** Runs one task and resolves with how it ended; rejects when it could not be started. */
export type ProtocolTaskRunner = (task: ProtocolTask) => Promise<RunResult>;

/**
 * Run every task and collect one result per task, in the order they were given
 * within each half. A task that fails or cannot start never stops the others,
 * so the diagnostics of every lane are still printed.
 *
 * @example
 * const results = await runProtocolTasks(tasks, (task) => runCommand(task.label, task.cmd));
 */
export async function runProtocolTasks(
  tasks: readonly ProtocolTask[],
  run: ProtocolTaskRunner,
  report: (message: string) => void = error
): Promise<RunResult[]> {
  const settle = async (task: ProtocolTask): Promise<RunResult> => {
    try {
      return await run(task);
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught);
      report(`expected ${task.label} to start | received: ${reason}`);
      return { label: task.label, exitCode: 1, duration: 0 };
    }
  };

  const results = await Promise.all(tasks.filter((task) => !task.runsAlone).map(settle));
  for (const task of tasks.filter((entry) => entry.runsAlone)) results.push(await settle(task));
  return results;
}
