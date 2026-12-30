import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { childEnd } from '../lib/child-end';
import { removeTreeWithRetry } from '../lib/remove-tree';
import { homeEnv } from '../lib/temp-home';

/**
 * The version a runtime reports, for the receipt; not part of any measured sample. It runs with a
 * home of its own and is killed when `signal` aborts or the time is up.
 *
 * @example await runtimeVersion('/path/to/runtime', cancellation.signal); // '1.4.0'
 */
export async function runtimeVersion(
  binary: string,
  signal: AbortSignal,
  timeoutMs = 15_000
): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'mango-handshake-version-'));
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    limit.throwIfAborted();
    const child = Bun.spawn([binary, '--version'], {
      env: { ...process.env, ...homeEnv(home), MANGO_HOME: home },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
      signal: limit,
      killSignal: 'SIGKILL',
    });
    const [output] = await Promise.all([child.stdout.text(), child.exited]);
    limit.throwIfAborted();
    const version = output.trim();
    if (child.exitCode !== 0 || !version)
      throw new Error(
        `${binary} --version: expected exit 0 and a version | received: ${childEnd(child)}, ${JSON.stringify(version)}`
      );
    return version;
  } finally {
    removeTreeWithRetry(home);
  }
}
