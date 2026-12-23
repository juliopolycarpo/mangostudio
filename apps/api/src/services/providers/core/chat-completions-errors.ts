import { describeCutShortReply } from './cut-short-reply';

/**
 * Reject finish reasons that report a failed or cut-short Chat Completions
 * generation. Call it after the chunk's delta is out: many servers send the last
 * text and the finish reason together.
 * @example
 * throwOnChatCompletionsFailure(chunk.choices[0]?.finish_reason);
 */
export function throwOnChatCompletionsFailure(reason: unknown): void {
  if (reason === 'insufficient_system_resource' || reason === 'aborted') {
    throw new Error(`Chat Completions generation failed: ${reason}`);
  }
  const cutShort = describeCutShortReply(reason);
  if (cutShort) throw new Error(cutShort);
}
