/**
 * Bun's own error for a socket that dropped, which advises whoever wrote the
 * `fetch()` call. Known by its text: most adapters report a failed turn as text,
 * and its `ECONNRESET` code is gone by then. An unknown host or a refused
 * connection words itself otherwise and keeps its own reason.
 */
const DROPPED_SOCKET_TEXT = /socket connection was closed unexpectedly.*fetch\(\)/s;

/** A vendor SDK wraps the socket's error at most a couple of times. */
const MAX_CAUSE_DEPTH = 4;

/**
 * The text of the dropped socket behind `error`, or `undefined` for any other
 * failure. A vendor SDK passes it on untouched when the reply is already
 * streaming, and wraps it in its own "Connection error." before that.
 *
 * @example const lost = droppedSocketText(error); // undefined for an unknown host
 */
export function droppedSocketText(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if (DROPPED_SOCKET_TEXT.test(current.message)) return current.message;
    current = current.cause;
  }
  return undefined;
}
