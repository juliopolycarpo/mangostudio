/**
 * An Anthropic-shaped client that records the request and ends the reply at once.
 *
 * @example
 * streamAnthropicAgentTurn(createFakeAnthropicClient((sent) => requests.push(sent)) as never, req);
 */
export function createFakeAnthropicClient(capture: (sent: Record<string, unknown>) => void) {
  return {
    messages: {
      stream: (params: Record<string, unknown>) => {
        capture(params);
        return {
          [Symbol.asyncIterator]: async function* () {
            await Promise.resolve();
            yield { type: 'message_stop' };
          },
          finalMessage: () =>
            Promise.resolve({ content: [], usage: { input_tokens: 1, output_tokens: 0 } }),
        };
      },
    },
  };
}
