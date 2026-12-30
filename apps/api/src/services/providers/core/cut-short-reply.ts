/**
 * What the user is told when a vendor ends a reply early but answers HTTP 200.
 * Every adapter passes its vendor's own reason here, so the words are the same.
 */

const OUTPUT_LIMIT =
  'The reply was cut short at a token limit. Ask for a shorter one, or raise the max output tokens of this provider in Settings if it has that setting.';

const MESSAGE_BY_REASON: ReadonlyMap<unknown, string> = new Map([
  // Chat Completions, Anthropic and Responses, in that order.
  ['length', OUTPUT_LIMIT],
  ['max_tokens', OUTPUT_LIMIT],
  ['max_output_tokens', OUTPUT_LIMIT],
  ['content_filter', "The reply was cut short by the provider's content filter."],
  [
    'model_context_window_exceeded',
    "The reply was cut short because the conversation filled the model's context window. Compact the chat or start a new one.",
  ],
  // A Gemini interaction, or a Responses reply without details: cut short, cause unknown.
  [
    'incomplete',
    'The reply was cut short before it was finished. The provider gave no reason; the output token limit is a common one.',
  ],
]);

/**
 * The message for a reason known to mean a cut-short reply, else `undefined`:
 * compatible servers send reasons of their own for replies that ended well.
 */
// Usage: const cutShort = describeCutShortReply('length'); if (cutShort) throw new Error(cutShort);
export function describeCutShortReply(reason: unknown): string | undefined {
  return MESSAGE_BY_REASON.get(reason);
}

/**
 * A stream that ended cleanly without the provider's closing event: a proxy or
 * gateway closed the response early, and the vendor SDK reports a normal end.
 */
export class ReplyCutOffError extends Error {
  constructor() {
    super('The reply was cut off: it ended before the provider finished it. Try again.');
    this.name = 'ReplyCutOffError';
  }
}

/**
 * Call after a reply stream ran out, with whether its closing event arrived.
 * Skip it when the caller aborted: that stream ends early on purpose.
 */
// Usage: if (!req.signal?.aborted) assertReplyFinished(sawMessageStop);
export function assertReplyFinished(finished: boolean): void {
  if (!finished) throw new ReplyCutOffError();
}
