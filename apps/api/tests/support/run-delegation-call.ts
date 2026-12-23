import {
  executeStandardToolCallsWithProgress,
  type ToolExecutionProgressItem,
  type ToolStreamEvent,
} from '../../src/modules/generation/application/standard-tool-execution';
import type { SubagentRuntimeInput } from '../../src/modules/generation/application/subagent-runner';
import { DELEGATE_TO_AGENT_TOOL_NAME } from '../../src/services/tools/builtin/delegate-to-agent';

export interface DelegationCallOutcome {
  /** What the parent model and the message parts receive for the call. */
  execution: Extract<ToolExecutionProgressItem, { kind: 'execution' }>['execution'];
  events: ToolStreamEvent[];
  /** Subagent runs the call used up, out of the turn's `maxSubagentCalls`. */
  subagentCallCount: number;
}

/**
 * Runs one `delegate_to_agent` call through the tool executor, as a parent turn
 * does, with nothing between it and the real subagent runner.
 *
 * // Usage: const { execution } = await runDelegationCall(subagentInput);
 */
export async function runDelegationCall(
  input: SubagentRuntimeInput
): Promise<DelegationCallOutcome> {
  const { request, depth: _depth, onEvent: _onEvent, ...turn } = input;
  const state = { subagentCallCount: 0 };
  const events: ToolStreamEvent[] = [];
  let execution: DelegationCallOutcome['execution'] | undefined;

  for await (const item of executeStandardToolCallsWithProgress(
    [
      [
        'call-delegate',
        { name: DELEGATE_TO_AGENT_TOOL_NAME, argsStr: JSON.stringify({ ...request }) },
      ],
    ],
    {
      userId: input.userId,
      chatId: input.chatId,
      environmentId: input.environmentId,
      db: input.db,
      signal: input.signal,
      settingsByToolName: new Map(),
      allowedToolNames: new Set([DELEGATE_TO_AGENT_TOOL_NAME]),
      delegationRuntime: { ...turn, state },
    }
  )) {
    if (item.kind === 'event') events.push(item.event);
    else execution = item.execution;
  }

  if (!execution) {
    throw new Error('(runDelegationCall): expected one finished call | received: none');
  }
  return { execution, events, subagentCallCount: state.subagentCallCount };
}
