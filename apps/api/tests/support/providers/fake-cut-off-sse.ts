/**
 * Named fake for a provider endpoint whose SSE body carries `frames` and nothing
 * after them: no closing event and no `[DONE]`.
 *
 * The body then ends cleanly, as a proxy that closes the response early does.
 * With `holdOpen` it stays open until the request is aborted, as a live reply does.
 *
 * @example
 * new OpenAI({ apiKey: 'fixture-key', fetch: createFakeCutOffSseFetch([chunk]) });
 */
export function createFakeCutOffSseFetch(
  frames: readonly Record<string, unknown>[],
  { holdOpen = false }: { readonly holdOpen?: boolean } = {}
): typeof fetch {
  const body = frames
    .map((frame) => {
      // Anthropic names each event; the other protocols send data lines only.
      const name = typeof frame.type === 'string' ? `event: ${frame.type}\n` : '';
      return `${name}data: ${JSON.stringify(frame)}\n\n`;
    })
    .join('');

  return ((_input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            if (!holdOpen) return controller.close();
            init?.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('The operation was aborted.', 'AbortError'))
            );
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      )
    )) as typeof fetch;
}
