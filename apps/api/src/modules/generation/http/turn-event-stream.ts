/**
 * The SSE response of a route that streams a turn.
 *
 * Not `lib/sse-stream.ts`: that one returns the source's iterator when the
 * browser leaves. A turn has to be aborted and then drained, because the end of
 * its generator is what writes the final state of the message.
 */

import type { SSEErrorEvent } from '@mangostudio/shared/streaming';

import { DISK_FULL_MESSAGE, isDiskFull } from '../../../lib/disk-full';
import { environmentUnavailableBody } from '../../../lib/environment-unavailable';
import { getErrorCode } from '../../../lib/error-code';
import { SSE_KEEPALIVE_FRAME, SSE_KEEPALIVE_INTERVAL_MS } from '../../../lib/hub-connection-limits';
import { SSE_RESPONSE_HEADERS, sseEvent } from '../../../lib/sse-stream';
import type { StreamEvent } from '../application/stream-text-turn';
import { toSsePayload } from './turn-sse-events';

export interface TurnEventStreamOptions {
  events: AsyncIterable<StreamEvent>;
  /** Aborted with `client_disconnect` when the browser leaves. */
  abortController: AbortController;
  /** Runs once the turn has ended, on every path, before the stream closes. */
  onSettled: () => void;
  /** Error text for a thrown value that is not an `Error`. */
  fallbackError: string;
}

/**
 * Streams a turn's events until it ends, with a keepalive while it is quiet.
 *
 * // Usage: return turnEventStreamResponse({ events, abortController, onSettled, fallbackError });
 */
export function turnEventStreamResponse(options: TurnEventStreamOptions): Response {
  const { events, abortController, onSettled, fallbackError } = options;

  // `abortController.signal.aborted` also goes true for an in-place Stop
  // (`cancelActiveTurn` aborts the same signal from a separate request),
  // which leaves this connection open and its controller writable. Only
  // the ReadableStream's own `cancel()` means the browser is gone and
  // `controller.enqueue` would throw, so trailing events a cancelled
  // turn still yields — like `image_generation_failed` for the images it
  // never reached — must gate on this instead of the abort signal.
  let clientDisconnected = false;

  const stream = new ReadableStream({
    async start(controller) {
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(SSE_KEEPALIVE_FRAME);
        } catch {
          // Controller may already be closed
        }
      }, SSE_KEEPALIVE_INTERVAL_MS);

      try {
        for await (const event of events) {
          if (!clientDisconnected) controller.enqueue(sseEvent(toSsePayload(event)));
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          // A connect failure carries the same fixed text and code the JSON routes
          // answer 503 with, not the manager's diagnostic (paths, usernames).
          const unavailable = environmentUnavailableBody(err);
          const code = unavailable?.code ?? getErrorCode(err);
          const message = isDiskFull(err)
            ? DISK_FULL_MESSAGE
            : err instanceof Error
              ? err.message
              : fallbackError;
          const errorEvent: SSEErrorEvent = {
            type: 'error',
            error: unavailable?.error ?? message,
            ...(code ? { code } : {}),
            done: true,
          };
          controller.enqueue(sseEvent(errorEvent));
        }
      } finally {
        clearInterval(heartbeat);
        onSettled();
        try {
          controller.close();
        } catch {
          // The browser may already have cancelled the stream.
        }
      }
    },
    cancel() {
      clientDisconnected = true;
      abortController.abort('client_disconnect');
    },
  });

  return new Response(stream, { headers: SSE_RESPONSE_HEADERS });
}
