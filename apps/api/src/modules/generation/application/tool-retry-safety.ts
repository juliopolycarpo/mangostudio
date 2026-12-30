import { isMcpToolName } from '@mangostudio/shared/mcp/tool-naming';
import type { ToolRetrySafety } from '@mangostudio/shared/tool-executions';

import { getTool } from '../../../services/tools';
import { DELEGATE_TO_AGENT_TOOL_NAME } from '../../../services/tools/builtin/delegate-to-agent';

/**
 * Whether running a call to `name` again is safe, in the one vocabulary turn
 * recovery and the tool card share.
 *
 * - Builtins answer from the `retrySafety` their own registration declares. A
 *   tool that declares nothing, or is not registered, is `confirmation_required`.
 * - A builtin that writes outside a checkpointed path is never `safe_read`, and
 *   neither is subagent delegation, whatever its metadata says.
 * - MCP tools are `unknown`. The hints a server sends about its own tools
 *   (`readOnlyHint`, `idempotentHint`) are not used, because the server is
 *   untrusted.
 *
 * // Usage: classifyToolRetrySafety('read_file') // 'safe_read'
 */
export function classifyToolRetrySafety(name: string): ToolRetrySafety {
  if (isMcpToolName(name)) return 'unknown';
  if (name === DELEGATE_TO_AGENT_TOOL_NAME) return capDelegationRetrySafety(getTool(name));

  const tool = getTool(name);
  const declared = tool?.settings.retrySafety ?? 'confirmation_required';
  // A write nothing can undo is not a read, however the tool describes itself.
  if (declared === 'safe_read' && tool?.settings.uncheckpointedWriteSource !== undefined) {
    return 'confirmation_required';
  }
  return declared;
}

/** Delegation runs another agent with its own tools: at best the hub cannot vouch for it. */
function capDelegationRetrySafety(tool: ReturnType<typeof getTool>): ToolRetrySafety {
  const declared = tool?.settings.retrySafety;
  return declared === 'confirmation_required' ? declared : 'unknown';
}
