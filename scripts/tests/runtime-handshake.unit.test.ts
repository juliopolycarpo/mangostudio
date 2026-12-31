import { afterEach, describe, expect, test } from 'bun:test';

import { findModuleResolutionFailure } from '../lib/module-resolution';
import {
  DEFAULT_HANDSHAKE_BUDGET_MS,
  probeRuntimeHandshake,
  resolveHandshakeBudgetMs,
  type RuntimeHandshakeChild,
  WIN32_HANDSHAKE_BUDGET_MS,
} from '../lib/runtime-handshake';
import { BUN_ORPHAN_POLICY_ENV, fixtureChildEnvironment } from './support/child-supervision';
import { stubProcessPlatform } from './support/process-platform';

/**
 * A generous budget for stand-ins that answer or exit on their own: only the
 * hanging cases should ever reach the deadline, so a slow CI spawn must not
 * turn an expected `eof` into a timeout.
 */
const ANSWERING_TIMEOUT_MS = 10_000;
/**
 * Short, because these stand-ins never answer and the test waits it out. A test
 * that asserts on their output starts it with {@link hangingStandIn}.
 */
const HANGING_TIMEOUT_MS = 1_000;

const HELLO_FRAME = JSON.stringify({
  type: 'hello',
  protocol: { major: 1, minor: 0 },
  peer: { name: 'mangostudio-runtime', version: '0.0.0-test', role: 'runtime' },
  capabilities: { platform: 'linux-x64' },
});

/**
 * A stand-in that hangs after writing, and the gate that starts the probe's deadline once it has:
 * a slow Bun start-up then cannot spend the budget before the output under test exists.
 */
function hangingStandIn(write: string) {
  const ready = Promise.withResolvers<void>();
  return {
    command: standIn(`${write}process.send('ready');${NEVER_RESOLVES}`),
    spawn: (command: readonly string[]) => {
      const child = Bun.spawn({
        cmd: [...command],
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        ipc: () => ready.resolve(),
      });
      // A stand-in that dies first must not leave the probe waiting for its message.
      void child.exited.then(() => ready.resolve());
      return child;
    },
    timeoutStartsWhen: () => ready.promise,
    timeoutMs: HANGING_TIMEOUT_MS,
  };
}

/** Runs `source` as a stand-in runtime binary under the current Bun. */
function standIn(source: string): readonly string[] {
  return [process.execPath, '-e', source];
}

// The timer keeps the child running: Bun exits 13 when a top-level await has nothing left to settle it.
const NEVER_RESOLVES = 'setInterval(() => {}, 60_000); await new Promise(() => {});';

/** Controlled stream/exit ordering, including outcomes native Windows Bun cannot emulate. */
class FakeHandshakeProcess implements RuntimeHandshakeChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly signalCode: string | number | null;
  readonly stdin = {
    end: () => {
      this.stdinEnded = true;
    },
  };
  readonly spawn = (command: readonly string[]) => {
    this.command = [...command];
    return this;
  };
  command: readonly string[] = [];
  exitCode: number | null;
  kills = 0;
  stdinEnded = false;
  private stdoutOpen = false;
  private stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  private resolveExit!: (code: number) => void;

  constructor(
    kind: 'closed' | 'held',
    stderr: string,
    exitCode: number | null = null,
    signalCode: string | number | null = null
  ) {
    this.exitCode = exitCode;
    this.signalCode = signalCode;
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.stdoutController = controller;
        this.stdoutOpen = kind === 'held';
        if (!this.stdoutOpen) controller.close();
      },
      cancel: () => {
        this.stdoutOpen = false;
      },
    });
    this.stderr = new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(stderr));
        controller.close();
      },
    });
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
      if (exitCode !== null || signalCode !== null) resolve(exitCode ?? 1);
    });
  }

  kill(): void {
    this.kills++;
    this.exitCode ??= 137;
    this.resolveExit(this.exitCode);
    if (this.stdoutOpen) this.stdoutController.close();
    this.stdoutOpen = false;
  }
}

describe('scripts/lib/runtime-handshake', () => {
  describe('budget constants', () => {
    test('Windows gets more headroom than everything else', () => {
      // A cold `windows-*` runner pays process spawn plus first-run JIT and
      // disk warmup on `--stdio`; `--version` short-circuits and answers in
      // milliseconds, which is why a green `--version` says nothing about this.
      expect(WIN32_HANDSHAKE_BUDGET_MS).toBeGreaterThan(DEFAULT_HANDSHAKE_BUDGET_MS);
    });

    test('the Windows budget stays within a smoke job people will wait for', () => {
      // Generous on purpose — the cost of being wrong upwards is a slower red,
      // not a missed one — but a runtime that never greets still has to fail
      // inside a job somebody is watching.
      expect(WIN32_HANDSHAKE_BUDGET_MS).toBeLessThanOrEqual(2 * 60_000);
    });
  });

  describe('resolveHandshakeBudgetMs', () => {
    let restorePlatform: (() => void) | undefined;

    afterEach(() => {
      restorePlatform?.();
      restorePlatform = undefined;
    });

    test('returns the Windows budget on win32', () => {
      restorePlatform = stubProcessPlatform('win32');
      expect(resolveHandshakeBudgetMs()).toBe(WIN32_HANDSHAKE_BUDGET_MS);
    });

    test.each(['linux', 'darwin'] as const)('returns the default budget on %s', (platform) => {
      restorePlatform = stubProcessPlatform(platform);
      expect(resolveHandshakeBudgetMs()).toBe(DEFAULT_HANDSHAKE_BUDGET_MS);
    });

    // The smoke passes no `timeoutMs`, so a probe that stopped reading the
    // resolver would silently put every platform back on one budget. Asserted
    // through `budgetMs` against a child that exits at once rather than by
    // waiting a budget out: the `win32` branch is the one that discriminates —
    // a hardcoded `10_000` default reports 10000 here — and waiting it out
    // would cost the lane a minute to learn the same thing.
    test.each([
      ['win32', WIN32_HANDSHAKE_BUDGET_MS],
      ['linux', DEFAULT_HANDSHAKE_BUDGET_MS],
    ] as const)(
      'is the budget a probe with no budget of its own uses on %s',
      async (platform, expected) => {
        restorePlatform = stubProcessPlatform(platform);

        const probe = await probeRuntimeHandshake({
          command: standIn('process.exit(0);'),
          exitGraceMs: 200,
        });

        expect(probe.budgetMs).toBe(expected);
      }
    );
  });

  describe('probeRuntimeHandshake', () => {
    test.each(['closed', 'held'] as const)(
      'settles injected %s stdout with bounded cleanup',
      async (kind) => {
        const child = new FakeHandshakeProcess(kind, 'diagnostic\n', kind === 'held' ? 7 : null);
        const startedAt = performance.now();
        const command = ['fixture-runtime', '--stdio'];
        const probe = await probeRuntimeHandshake({
          command,
          spawn: child.spawn,
          timeoutMs: 100,
          exitGraceMs: 50,
        });
        expect(child.command).toEqual(command);
        expect(child.stdinEnded).toBe(true);
        expect(child.kills).toBe(1);
        expect(probe.hello).toBeNull();
        expect(probe.stderr).toBe('diagnostic\n');
        expect(probe.exitCode).toBe(kind === 'held' ? 7 : null);
        expect(probe.failure).toContain(
          kind === 'held' ? 'left stdout open' : 'did not exit within 50ms'
        );
        expect(performance.now() - startedAt).toBeLessThan(1_000);
      }
    );
    test('passes an explicit environment only to the probe child', async () => {
      const parentPolicy = process.env[BUN_ORPHAN_POLICY_ENV];
      const probe = await probeRuntimeHandshake({
        command: standIn('console.log(process.env.MANGOSTUDIO_FAKE_HANDSHAKE_ENV)'),
        env: { ...fixtureChildEnvironment(), MANGOSTUDIO_FAKE_HANDSHAKE_ENV: 'probe-child' },
      });

      expect(probe.hello).toBe('probe-child');
      expect(probe.failure).toBeNull();
      expect(process.env.MANGOSTUDIO_FAKE_HANDSHAKE_ENV).toBeUndefined();
      expect(process.env[BUN_ORPHAN_POLICY_ENV]).toBe(parentPolicy);
    });

    test('returns the handshake line and still drains stderr', async () => {
      const probe = await probeRuntimeHandshake({
        command: standIn(
          `await Bun.write(Bun.stderr, 'warming up\\n');` +
            `await Bun.write(Bun.stdout, ${JSON.stringify(`${HELLO_FRAME}\n`)});${NEVER_RESOLVES}`
        ),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });

      expect(probe.hello).toBe(HELLO_FRAME);
      expect(probe.failure).toBeNull();
      expect(probe.stderr).toContain('warming up');
    });

    test.skipIf(process.platform === 'win32')(
      'times how long the child took to speak, not how long cleanup took',
      async () => {
        // This child greets at once and then refuses to die on SIGTERM, so the
        // probe pays the whole exit grace *after* it already has its answer. A
        // number taken at the return would fold that wait into what is meant to
        // be evidence about how long the runtime took to start talking.
        // Skipped on Windows, where `kill()` is `TerminateProcess` and no
        // handler can decline it, so there is no cleanup wait to exclude.
        const startedAt = performance.now();
        const probe = await probeRuntimeHandshake({
          command: standIn(
            `process.on('SIGTERM', () => {});` +
              `await Bun.write(Bun.stdout, ${JSON.stringify(`${HELLO_FRAME}\n`)});` +
              `setTimeout(() => process.exit(0), 1_200);${NEVER_RESOLVES}`
          ),
          timeoutMs: ANSWERING_TIMEOUT_MS,
          exitGraceMs: 800,
        });
        const callMs = performance.now() - startedAt;

        expect(probe.hello).toBe(HELLO_FRAME);
        expect(callMs - probe.elapsedMs).toBeGreaterThanOrEqual(500);
      }
    );

    test('names the child exit and carries its code and stderr', async () => {
      const probe = await probeRuntimeHandshake({
        command: standIn(`await Bun.write(Bun.stderr, 'boom\\n'); process.exit(3);`),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });

      expect(probe.hello).toBeNull();
      expect(probe.failure).toContain('closed stdout without a handshake frame');
      expect(probe.failure).toContain('exited with code 3');
      expect(probe.exitCode).toBe(3);
      expect(probe.stderr).toContain('boom');
    });

    test('names the timeout when the child writes stderr and then hangs', async () => {
      const probe = await probeRuntimeHandshake(
        hangingStandIn(`await Bun.write(Bun.stderr, 'stuck\\n');`)
      );

      expect(probe.hello).toBeNull();
      expect(probe.failure).toBe(
        `wrote no handshake frame within ${HANGING_TIMEOUT_MS}ms and was killed`
      );
      expect(probe.stderr).toContain('stuck');
      // An explicit budget still wins over the platform default, and is what
      // the elapsed on the report is measured against.
      expect(probe.budgetMs).toBe(HANGING_TIMEOUT_MS);
      // The kill is ours, so its status is not the failure cause (issue #957).
      expect(probe.exitCode).toBeNull();
      expect(probe.signal).toBeNull();
    });

    test('carries an unterminated partial line verbatim on timeout', async () => {
      const probe = await probeRuntimeHandshake(
        hangingStandIn(`await Bun.write(Bun.stdout, '{"type":"hel');`)
      );

      expect(probe.hello).toBeNull();
      expect(probe.partial).toBe('{"type":"hel');
      expect(probe.failure).toContain('within');
    });

    test('carries an unterminated partial line when the child exits instead', async () => {
      const probe = await probeRuntimeHandshake({
        command: standIn(`await Bun.write(Bun.stdout, '{"type":"hel'); process.exit(0);`),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });

      expect(probe.partial).toBe('{"type":"hel');
      expect(probe.exitCode).toBe(0);
      expect(probe.failure).toContain('exited with code 0');
    });

    // The two failures the old single-line report collapsed together.
    test('reports a distinct cause for a crash and for a hang', async () => {
      const crashed = await probeRuntimeHandshake({
        command: standIn('process.exit(1);'),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });
      const hung = await probeRuntimeHandshake({
        command: standIn(NEVER_RESOLVES),
        timeoutMs: HANGING_TIMEOUT_MS,
      });

      expect(crashed.failure).not.toBe(hung.failure);
      expect(crashed.failure).toContain('exited with code 1');
      expect(hung.failure).toContain('within');
    });

    test('reports the resolution error a greeting child left on stderr', async () => {
      const probe = await probeRuntimeHandshake({
        command: standIn(
          `await Bun.write(Bun.stderr, 'error: Cannot find module "./642.js"\\n');` +
            `await Bun.write(Bun.stdout, ${JSON.stringify(`${HELLO_FRAME}\n`)});${NEVER_RESOLVES}`
        ),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });

      // The success path is guarded too: the smoke greps this stderr.
      expect(probe.hello).toBe(HELLO_FRAME);
      expect(findModuleResolutionFailure(probe.stderr)).toBe('Cannot find module');
    });

    // A real-time signal has no name, so the host reports its number.
    test('names a signal the host reports as a number', async () => {
      const child = new FakeHandshakeProcess('closed', '', null, 34);
      const probe = await probeRuntimeHandshake({
        command: ['fixture-runtime', '--stdio'],
        spawn: child.spawn,
        timeoutMs: 100,
        exitGraceMs: 50,
      });

      expect(probe.failure).toBe('closed stdout without a handshake frame; killed by 34');
      expect(probe.signal).toBe(34);
      expect(probe.exitCode).toBeNull();
      expect(child.kills).toBe(0);
    });

    test('kills a child that closed stdout but never exits, without claiming its status', async () => {
      const child = new FakeHandshakeProcess('closed', 'orphaned\n');
      const startedAt = performance.now();
      const probe = await probeRuntimeHandshake({
        command: standIn(
          `(await import('node:fs')).closeSync(1);` +
            `await Bun.write(Bun.stderr, 'orphaned\\n');${NEVER_RESOLVES}`
        ),
        timeoutMs: ANSWERING_TIMEOUT_MS,
        exitGraceMs: 200,
        spawn: process.platform === 'win32' ? child.spawn : undefined,
      });

      expect(probe.hello).toBeNull();
      expect(probe.failure).toContain('did not exit within 200ms');
      expect(probe.exitCode).toBeNull();
      expect(probe.stderr).toContain('orphaned');
      // Cleanup is bounded: the handshake budget is 10s and must not be spent.
      expect(performance.now() - startedAt).toBeLessThan(5_000);
    });

    // The Windows shape this probe exists to name: the runtime died, but a
    // grandchild inherited stdout, so the pipe never reaches EOF and the read
    // times out. The dead child's own status is the diagnostic, so our kill
    // must not overwrite it with nothing.
    test('keeps the exit status of a child that died holding stdout open', async () => {
      const child = new FakeHandshakeProcess('held', 'dying\n', 7);
      const probe = await probeRuntimeHandshake({
        // A shell, because its child holds stdout from the fork on. Two Bun start-ups in a row
        // could outlast the handshake budget on a loaded machine, before the parent had exited.
        command: ['sh', '-c', 'sleep 3 2>/dev/null & echo dying >&2; exit 7'],
        timeoutMs: HANGING_TIMEOUT_MS,
        exitGraceMs: 200,
        spawn: process.platform === 'win32' ? child.spawn : undefined,
      });

      expect(probe.hello).toBeNull();
      expect(probe.exitCode).toBe(7);
      expect(probe.failure).toContain('left stdout open');
      expect(probe.failure).toContain('exited with code 7');
      expect(probe.stderr).toContain('dying');
    });

    // A bare newline is a line, not a missing frame: the caller's guard has to
    // be `hello === null`, so the probe must not blur the two.
    test('reports an empty first line as a handshake line, not a failure', async () => {
      const probe = await probeRuntimeHandshake({
        command: standIn(`await Bun.write(Bun.stdout, '\\n');${NEVER_RESOLVES}`),
        timeoutMs: ANSWERING_TIMEOUT_MS,
      });

      expect(probe.hello).toBe('');
      expect(probe.failure).toBeNull();
    });
  });
});

describe('scripts/lib/module-resolution', () => {
  test.each([
    ['error: Cannot find module "./chunk.js"', 'Cannot find module'],
    ['ResolveMessage: could not resolve', 'ResolveMessage'],
    ['failed loading ./642.js', './642.js'],
  ])('flags %j', (text, expected) => {
    expect(findModuleResolutionFailure(text)).toBe(expected);
  });

  test('returns null for benign logging', () => {
    expect(findModuleResolutionFailure('runtime ready; loaded 12 modules')).toBeNull();
  });

  test('returns null for empty stderr', () => {
    expect(findModuleResolutionFailure('')).toBeNull();
  });
});
