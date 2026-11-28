// Removing a directory that another process may still hold something in.
//
// Bun's `rmSync` and `fs/promises` `rm` ignore `maxRetries` and `retryDelay`: on
// Windows, with a file under the tree held open, both throw EBUSY within 2 ms
// whatever the options say (measured on Bun 1.4.6). Node retries for seconds with
// the same options. Windows keeps an executable locked for a moment after the
// process that ran it exits, so a test or bench that removes the directory of a
// binary it just ran fails there unless something retries. This is that something;
// `scripts/tests/remove-tree.unit.test.ts` fails on an `rm` call that passes
// `maxRetries` instead.

import { rmSync } from 'node:fs';

/** What Windows reports while another process still holds a file under the tree. */
const TRANSIENT_REMOVAL_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

export interface RemoveTreeOptions {
  /** Removes the directory once. Defaults to a recursive, forced `rmSync`. */
  readonly remove?: (directory: string) => void;
  /** How long to keep retrying a transient failure before rethrowing it. */
  readonly deadlineMs?: number;
  /** Pause between attempts. */
  readonly retryDelayMs?: number;
}

/**
 * Removes a directory and its contents, retrying EBUSY, EPERM and ENOTEMPTY for up
 * to `deadlineMs` (10 s by default). Any other error, and the last transient one
 * once the deadline passes, is rethrown as it was. A directory that is already gone
 * is not an error. Blocks the thread between attempts.
 *
 * @example
 * try { run(directory); } finally { removeTreeWithRetry(directory); }
 */
export function removeTreeWithRetry(directory: string, options: RemoveTreeOptions = {}): void {
  const remove =
    options.remove ?? ((target: string) => rmSync(target, { recursive: true, force: true }));
  const deadline = Date.now() + (options.deadlineMs ?? 10_000);
  const retryDelayMs = options.retryDelayMs ?? 100;
  for (;;) {
    try {
      remove(directory);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = code !== undefined && TRANSIENT_REMOVAL_CODES.has(code);
      if (!transient || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs);
    }
  }
}
