/**
 * Thin wrapper for plain-text CLI output, so user-facing printing flows through
 * one place: stdout for normal output, stderr for errors. Keeps the rest of the
 * CLI free of scattered console calls (per the project's wrap-globals rule).
 */

/**
 * Lets a command finish its work when nobody reads its output any more, as in
 * `mangostudio status | head -1`. Without a listener, the first write after the reader left throws
 * wherever the command happens to be. Any other failed write still ends the process.
 *
 * // Usage: once, before the command runs: finishWithoutReader()
 */
export function finishWithoutReader(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
  }
}

/** Print a line to stdout. // Usage: writeLine('MangoStudio is running.') */
export function writeLine(message: string): void {
  process.stdout.write(`${message}\n`);
}

/** Print a line to stderr. // Usage: writeError('Another instance is already running.') */
export function writeError(message: string): void {
  process.stderr.write(`${message}\n`);
}
