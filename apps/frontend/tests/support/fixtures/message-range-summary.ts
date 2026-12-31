import type { Message } from '@mangostudio/shared/chat';

/** `msg-071 .. msg-120 (50)`: the first and last text and the count, for a one-line failure. */
export function summarizeMessageRange(messages: readonly Message[]): string {
  const first = messages[0]?.text ?? 'none';
  const last = messages.at(-1)?.text ?? 'none';
  return `${first} .. ${last} (${messages.length})`;
}
