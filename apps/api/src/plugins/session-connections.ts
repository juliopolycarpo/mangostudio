/**
 * The sockets and event streams each browser session holds open.
 *
 * A request is authenticated once, when it arrives. A socket or an event stream
 * outlives that check, so something has to end it when the session does. Better
 * Auth reports every session row it deletes (sign-out, a revoke, a password
 * change, deleting the user) through the hook in `auth.ts`, which calls `end`.
 * An expiry deletes nothing by itself, so each connection also has a timer.
 *
 * API keys have their own instance (`api-key-connections.ts`). Runtime credentials are
 * not tracked.
 */

import { ERROR_CODES } from '@mangostudio/shared/errors';
import type { SSEErrorEvent } from '@mangostudio/shared/streaming';

import { SSE_RESPONSE_HEADERS, sseEvent } from '../lib/sse-stream';

/** What a connection has to know about the session that opened it. */
export interface BrowserSession {
  readonly id: string;
  readonly userId: string;
  readonly expiresAt: Date;
}

/** `setTimeout` fires at once for a longer delay than this. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
/**
 * How many ended sessions are remembered. Each only has to outlast the requests
 * that were already authenticated when it ended.
 */
const MAX_REMEMBERED_ENDED_SESSIONS = 10_000;

export class SessionConnections {
  readonly #open = new Map<string, Set<() => void>>();
  readonly #ended = new Set<string>();

  /** `readExpiry` answers the stored expiry of a session, or null when it is gone. */
  constructor(private readonly readExpiry: (sessionId: string) => Promise<Date | null>) {}

  /**
   * Calls `onEnd` once when `session` is revoked or expires, at once if it was
   * revoked after the request was authenticated. The returned function forgets
   * the connection; call it when the connection closes for its own reasons.
   *
   * @example
   * const release = sessionConnections.track(session, () => socket.close(4401));
   */
  track(session: BrowserSession, onEnd: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let released = false;

    const release = (): void => {
      released = true;
      clearTimeout(timer);
      const connections = this.#open.get(session.id);
      connections?.delete(finish);
      if (connections?.size === 0) this.#open.delete(session.id);
    };
    const finish = (): void => {
      if (released) return;
      release();
      onEnd();
    };
    const checkAt = (expiresAt: Date): void => {
      const delay = Math.min(Math.max(expiresAt.getTime() - Date.now(), 0), MAX_TIMER_DELAY_MS);
      timer = setTimeout(() => void checkExpiry(), delay);
      timer.unref();
    };
    // Requests extend a session while the connection is open, so the expiry seen
    // at the start is only the earliest moment to look at the stored one.
    const checkExpiry = async (): Promise<void> => {
      let expiresAt: Date | null;
      try {
        expiresAt = await this.readExpiry(session.id);
      } catch {
        // Ends this connection only: the client reconnects and is checked again.
        finish();
        return;
      }
      if (released) return;
      // The session is over for its other connections too, so they end together.
      if (!expiresAt || expiresAt.getTime() <= Date.now()) this.close(session.id);
      else checkAt(expiresAt);
    };

    if (this.#ended.has(session.id)) {
      finish();
      return release;
    }
    const connections = this.#open.get(session.id) ?? new Set();
    connections.add(finish);
    this.#open.set(session.id, connections);
    checkAt(session.expiresAt);
    return release;
  }

  /** Ends every connection of a session that no longer exists. */
  end(sessionId: string): void {
    this.#ended.add(sessionId);
    if (this.#ended.size > MAX_REMEMBERED_ENDED_SESSIONS) {
      const [oldest] = this.#ended;
      if (oldest !== undefined) this.#ended.delete(oldest);
    }
    this.close(sessionId);
  }

  /** Ends the open connections of something that may become valid again. */
  close(sessionId: string): void {
    for (const finish of [...(this.#open.get(sessionId) ?? [])]) finish();
  }
}

/** True for a response this process keeps writing to after the handler returned. */
export function isEventStream(value: unknown): value is Response & { body: ReadableStream } {
  return (
    value instanceof Response &&
    value.body !== null &&
    value.headers.get('Content-Type') === SSE_RESPONSE_HEADERS['Content-Type']
  );
}

/**
 * The same event stream, ended with an `UNAUTHORIZED` error event that says
 * `message` when the session, or the API key, ends. The source is cancelled as it is when the browser leaves, so a
 * running turn stops or carries on by the rule it already has for that.
 */
export function endStreamWithSession(
  response: Response & { body: ReadableStream<Uint8Array> },
  session: BrowserSession,
  connections: SessionConnections,
  message = 'The session has ended.'
): Response {
  const reader = response.body.getReader();
  let release: () => void = () => undefined;
  let ended = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      release = connections.track(session, () => {
        ended = true;
        const event: SSEErrorEvent = {
          type: 'error',
          error: message,
          code: ERROR_CODES.UNAUTHORIZED,
          done: true,
        };
        controller.enqueue(sseEvent(event));
        controller.close();
        // After whatever else ends now: a reply that is stopped on purpose must not
        // record first that its reader went away.
        queueMicrotask(() => void reader.cancel('session_ended').catch(() => undefined));
      });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (!done) {
          controller.enqueue(value);
          return;
        }
        release();
        controller.close();
      } catch (error) {
        if (ended) return;
        release();
        controller.error(error);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}
