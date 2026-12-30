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
