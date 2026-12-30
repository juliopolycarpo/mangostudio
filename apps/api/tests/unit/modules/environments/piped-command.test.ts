import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import {
  type PipedChild,
  runPipedCommand,
} from '../../../../src/modules/environments/infrastructure/piped-command';

/** Far more than a pipe holds, so a child that stops reading leaves bytes behind. */
const LARGE_PAYLOAD = new Uint8Array(20 * 1024 * 1024);

/** Starts a real child that runs `script` with this test's own Bun. */
function script(source: string): () => PipedChild {
  return () =>
    spawn(process.execPath, ['-e', source], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
}

const COUNT_STDIN =
  'let n = 0; for await (const chunk of process.stdin) n += chunk.length; process.stdout.write(String(n));';
const NEVER_EXIT = 'setInterval(() => {}, 1000);';

describe('runPipedCommand', () => {
  it('delivers the whole payload and reports progress up to its size', async () => {
    const progress: number[] = [];

    const result = await runPipedCommand(script(COUNT_STDIN), {
      stdin: LARGE_PAYLOAD,
      onStdinProgress: (written) => progress.push(written),
      defaultTimeoutMs: 30_000,
    });

    expect(result).toEqual({
      stdout: String(LARGE_PAYLOAD.byteLength),
      stderr: '',
      exitCode: 0,
    });
    expect(progress.length).toBeGreaterThan(1);
    expect(progress.at(-1)).toBe(LARGE_PAYLOAD.byteLength);
  });

  it('closes stdin when there is no payload', async () => {
    const result = await runPipedCommand(script(COUNT_STDIN), { defaultTimeoutMs: 30_000 });

    expect(result).toEqual({ stdout: '0', stderr: '', exitCode: 0 });
  });

  it('keeps the first 64 KiB of output', async () => {
    const result = await runPipedCommand(script("process.stdout.write('x'.repeat(200_000));"), {
      defaultTimeoutMs: 30_000,
    });

    expect(result.stdout).toHaveLength(64 * 1024);
  });

  it('kills a child that outlives its timeout and names the signal', async () => {
    const result = await runPipedCommand(script(NEVER_EXIT), {
      stdin: LARGE_PAYLOAD,
      timeoutMs: 200,
      defaultTimeoutMs: 30_000,
    });

    expect(result).toMatchObject({ exitCode: 1, signal: 'SIGKILL' });
  });

  it('kills the child when the run is cancelled mid-write', async () => {
    const controller = new AbortController();

    const result = await runPipedCommand(script(NEVER_EXIT), {
      stdin: LARGE_PAYLOAD,
      onStdinProgress: () => controller.abort(),
      signal: controller.signal,
      defaultTimeoutMs: 30_000,
    });

    expect(result).toMatchObject({ exitCode: 1, signal: 'SIGKILL' });
  });

  it('starts nothing for a run that is already cancelled', async () => {
    const result = await runPipedCommand(
      () => {
        throw new Error('expected no child for a cancelled run');
      },
      { signal: AbortSignal.abort(), defaultTimeoutMs: 30_000 }
    );

    expect(result).toEqual({ stdout: '', stderr: '', exitCode: 1, signal: 'SIGKILL' });
  });

  it('rejects when the child cannot be started', async () => {
    const pending = runPipedCommand(
      () =>
        spawn(join(import.meta.dir, 'no-such-command'), [], { stdio: ['pipe', 'pipe', 'pipe'] }),
      { stdin: LARGE_PAYLOAD, defaultTimeoutMs: 30_000 }
    );

    await expect(pending).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('kills the child and rejects when the progress callback throws', async () => {
    let child: PipedChild | undefined;
    const pending = runPipedCommand(() => (child = script(COUNT_STDIN)()), {
      stdin: LARGE_PAYLOAD,
      onStdinProgress: () => {
        throw new Error('progress failed');
      },
      defaultTimeoutMs: 30_000,
    });

    await expect(pending).rejects.toThrow('progress failed');
    // A target that saw a clean end of input would keep the partial payload.
    expect(child?.killed).toBe(true);
  });
});
