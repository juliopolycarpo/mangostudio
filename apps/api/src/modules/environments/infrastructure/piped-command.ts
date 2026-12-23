/**
 * Drives one piped child for the SSH and WSL command runners: bounded output,
 * a deadline, cancellation, and a payload written to stdin with back-pressure.
 *
 * The result always comes from the child's `close`. A target that exits early
 * breaks the stdin pipe, and that error only stops the writer: the exit code and
 * stderr say why the target gave up, which "broken pipe" does not.
 */

import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import type { RuntimeCommandOptions, RuntimeCommandResult } from '../domain/runtime-push';

const MAX_OUTPUT_BYTES = 64 * 1024;
const STDIN_CHUNK_BYTES = 64 * 1024;
/** What a killed command reports, which has a signal instead of an exit code. */
const KILLED_EXIT_CODE = 1;

/** Stdin to feed, stdout and stderr to collect. */
export type PipedChild = ChildProcessByStdio<Writable, Readable, Readable>;

/**
 * Starts a child and resolves with what it printed and how it ended, whatever
 * the exit code. Rejects only when the child could not be started or the
 * progress callback threw. A run that is already cancelled starts nothing.
 *
 * @example
 * const { exitCode, stderr } = await runPipedCommand(
 *   () => spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] }),
 *   { stdin: bytes, defaultTimeoutMs: 120_000 }
 * );
 */
export async function runPipedCommand(
  start: () => PipedChild,
  options: RuntimeCommandOptions & { readonly defaultTimeoutMs: number }
): Promise<RuntimeCommandResult> {
  const { signal } = options;
  if (signal?.aborted) {
    return { stdout: '', stderr: '', exitCode: KILLED_EXIT_CODE, signal: 'SIGKILL' };
  }

  const child = start();
  const stdout = collectBounded(child.stdout);
  const stderr = collectBounded(child.stderr);
  const kill = () => child.kill('SIGKILL');
  const deadline = setTimeout(kill, options.timeoutMs ?? options.defaultTimeoutMs);
  signal?.addEventListener('abort', kill, { once: true });

  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, killedBy) => {
        resolve({
          stdout: stdout(),
          stderr: stderr(),
          exitCode: code ?? KILLED_EXIT_CODE,
          ...(killedBy ? { signal: killedBy } : {}),
        });
      });
      writeStdin(child.stdin, options).catch((error: unknown) => {
        // Only the progress callback gets here. The target must not mistake the
        // part of the payload it received for all of it.
        kill();
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', kill);
  }
}

/** Keeps the first {@link MAX_OUTPUT_BYTES}; the returned function decodes them. */
function collectBounded(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    if (size >= MAX_OUTPUT_BYTES) return;
    const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - size);
    size += kept.length;
    chunks.push(kept);
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

/**
 * Writes the payload in chunks that honour back-pressure, then closes stdin. One
 * ~95 MB write would stall the event loop and have no progress to report.
 */
async function writeStdin(stdin: Writable, options: RuntimeCommandOptions): Promise<void> {
  let closed = false;
  // One listener pair for the whole write. A target that dies mid-transfer never
  // emits `drain` again, so a wait for `drain` alone would hold the payload
  // forever. The `error` listener is never removed: a broken pipe can be reported
  // after the last write, and an unhandled `error` event is an uncaught exception.
  const pipeClosed = new Promise<void>((resolve) => {
    const onClosed = () => {
      closed = true;
      resolve();
    };
    stdin.on('error', onClosed);
    stdin.on('close', onClosed);
  });

  const bytes = options.stdin ?? new Uint8Array();
  let offset = 0;
  while (offset < bytes.byteLength && !closed && !options.signal?.aborted) {
    const end = Math.min(offset + STDIN_CHUNK_BYTES, bytes.byteLength);
    const canContinue = stdin.write(bytes.subarray(offset, end));
    offset = end;
    options.onStdinProgress?.(offset);
    if (!canContinue) {
      await Promise.race([
        new Promise<void>((resolve) => stdin.once('drain', resolve)),
        pipeClosed,
      ]);
    }
  }
  stdin.end();
}
