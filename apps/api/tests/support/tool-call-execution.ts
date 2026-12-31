import type { MessagePart } from '@mangostudio/shared/types';

/** The execution record of the first tool call among a message's parts. */
export function firstToolCallExecution(parts: MessagePart[]) {
  const call = parts.find((part) => part.type === 'tool_call');
  return call?.type === 'tool_call' ? call.execution : undefined;
}
