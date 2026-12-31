/**
 * The hub half of an install: it asks a machine to run an argv it built and
 * relays that machine's output frames back onto the stream a browser reads.
 * Execution itself lives in `crates/mangostudio-runtime`; what is tested here is the seam.
 */

import { describe, expect, it } from 'bun:test';

import type { EventFrame } from '@mangostudio/protocol';
import {
  RUNTIME_INSTALL_OUTPUT_TOPIC,
  type RuntimeInstallRunResult,
} from '@mangostudio/shared/runtime-contract';

import { EnvironmentUnavailableError } from '../../../../src/lib/environment-unavailable';
import {
  createInstallRunner,
  INSTALL_ANSWER_SLACK_MS,
  type InstallLogLine,
  ORDERED_ANSWER_MINOR,
} from '../../../../src/modules/environments/infrastructure/install-runner';
import type { RuntimeClient } from '../../../../src/services/runtime-client/runtime-client';
import { DiagnosticWarnCapture, expectHubLogEntry } from '../../../support/diagnostic-warn-capture';

const COMMAND = {
  runId: 'run-1',
  userId: 'ada',
  environmentId: 'ubuntu',
  argv: ['echo', 'hello'],
  timeoutMs: 1_000,
} as const;

const SUCCESS: RuntimeInstallRunResult = {
  exitCode: 0,
  status: 'succeeded',
  truncated: false,
  finishedAt: 1_700_000_001_000,
  durationMs: 1_000,
};

interface FakeClientOptions {
  /** Whether the peer's manifest advertises `features.toolchain`; older peers do not. */
  readonly toolchainSupported?: boolean;
  /** Whether the peer's manifest advertises `installScript`; older peers do not. */
  readonly installScript?: boolean;
  readonly result?: RuntimeInstallRunResult | (() => Promise<RuntimeInstallRunResult>);
  /** Frames the runtime publishes once `install.run` has been called. */
  readonly frames?: readonly Partial<EventFrame>[];
  /** Frames the runtime publishes on the next tick after it answered. */
  readonly framesAfterAnswer?: readonly Partial<EventFrame>[];
  /** The negotiated wire minor; the current one unless a test says otherwise. */
  readonly effectiveMinor?: number;
}

function fakeClient(options: FakeClientOptions = {}) {
  const listeners = new Set<(event: EventFrame) => void>();
  const cancelled: string[] = [];
  const runParams: unknown[] = [];
  const runTimeouts: (number | undefined)[] = [];

  const publish = (frames: readonly Partial<EventFrame>[]) => {
    for (const frame of frames) {
      for (const listener of [...listeners]) {
        listener({ type: 'evt', seq: 0, topic: '', payload: {}, ...frame } as EventFrame);
      }
    }
  };

  const client = {
    manifest: {
      features: { toolchain: options.toolchainSupported ?? true },
      ...(options.installScript !== undefined && { installScript: options.installScript }),
    },
    effectiveMinor: options.effectiveMinor ?? ORDERED_ANSWER_MINOR,
    onEvent: (listener: (event: EventFrame) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    install: {
      run: (params: unknown, callOptions?: { timeoutMs?: number }) => {
        runParams.push(params);
        runTimeouts.push(callOptions?.timeoutMs);
        publish(options.frames ?? []);
        const late = options.framesAfterAnswer;
        if (late) setTimeout(() => publish(late), 0);
        const result = options.result ?? SUCCESS;
        return typeof result === 'function' ? result() : Promise.resolve(result);
      },
      cancel: ({ runId }: { runId: string }) => {
        cancelled.push(runId);
        return Promise.resolve({ ok: true as const });
      },
    },
  } as unknown as RuntimeClient;

  return { client, cancelled, runParams, runTimeouts, listenerCount: () => listeners.size };
}

function runnerFor(client: RuntimeClient, unorderedOutputGraceMs = 50) {
  return createInstallRunner({
    resolveClient: () => Promise.resolve(client),
    logPathFor: (runId) => `/logs/${runId}.log`,
    now: () => 1_700_000_000_000,
    unorderedOutputGraceMs,
  });
}

const LATE_LINE: Partial<EventFrame> = {
  topic: RUNTIME_INSTALL_OUTPUT_TOPIC,
  streamId: 'run-1',
  payload: { stream: 'stdout', line: 'written before the answer, delivered after it' },
};

describe('install relay', () => {
  it('turns the runtime output frames for this run into log lines', async () => {
    const fake = fakeClient({
      frames: [
        {
          topic: RUNTIME_INSTALL_OUTPUT_TOPIC,
          streamId: 'run-1',
          payload: { stream: 'stdout', line: 'hello' },
        },
        {
          topic: RUNTIME_INSTALL_OUTPUT_TOPIC,
          streamId: 'run-1',
          payload: { stream: 'stderr', line: 'warning' },
        },
        // The terminal marker closes the stream; it is not a line to show.
        {
          topic: RUNTIME_INSTALL_OUTPUT_TOPIC,
          streamId: 'run-1',
          payload: { stream: 'system', line: '', end: true },
        },
      ],
    });
    const events: InstallLogLine[] = [];

    const result = await runnerFor(fake.client).run(COMMAND, {
      onLog: (event) => events.push(event),
    });

    expect(result).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(events).toEqual([
      { stream: 'stdout', line: 'hello' },
      { stream: 'stderr', line: 'warning' },
    ]);
  });

  it("forwards the recipe's accepted exit codes to the runtime", async () => {
    const fake = fakeClient();

    await runnerFor(fake.client).run({ ...COMMAND, acceptedExitCodes: [-1978335189] });

    expect(fake.runParams).toEqual([expect.objectContaining({ acceptedExitCodes: [-1978335189] })]);
  });

  it('outlasts the 60 s a run may wait for a process slot before its own clock starts', async () => {
    const fake = fakeClient();

    await runnerFor(fake.client).run(COMMAND);

    expect(fake.runTimeouts).toEqual([COMMAND.timeoutMs + INSTALL_ANSWER_SLACK_MS]);
    expect(INSTALL_ANSWER_SLACK_MS).toBeGreaterThan(60_000);
  });

  it('omits acceptedExitCodes entirely when the recipe declares none', async () => {
    const fake = fakeClient();

    await runnerFor(fake.client).run(COMMAND);

    expect(fake.runParams[0]).not.toHaveProperty('acceptedExitCodes');
  });

  it('ignores frames belonging to another run or another topic', async () => {
    const fake = fakeClient({
      frames: [
        {
          topic: RUNTIME_INSTALL_OUTPUT_TOPIC,
          streamId: 'run-2',
          payload: { stream: 'stdout', line: 'someone else' },
        },
        { topic: 'mcp.session', streamId: 'run-1', payload: { stream: 'stdout', line: 'nope' } },
      ],
    });
    const events: InstallLogLine[] = [];

    await runnerFor(fake.client).run(COMMAND, { onLog: (event) => events.push(event) });

    expect(events).toEqual([]);
  });

  it('releases its subscription once the run settles', async () => {
    const fake = fakeClient();

    await runnerFor(fake.client).run(COMMAND);

    expect(fake.listenerCount()).toBe(0);
  });

  it('keeps listening briefly past the answer of a peer below wire 1.2', async () => {
    const fake = fakeClient({
      effectiveMinor: ORDERED_ANSWER_MINOR - 1,
      framesAfterAnswer: [LATE_LINE],
    });
    const events: InstallLogLine[] = [];

    const result = await runnerFor(fake.client).run(COMMAND, {
      onLog: (event) => events.push(event),
    });

    // Below 1.2 the answer may overtake output written ahead of it (§6.2).
    expect(result.status).toBe('succeeded');
    expect(events).toEqual([
      { stream: 'stdout', line: 'written before the answer, delivered after it' },
    ]);
    expect(fake.listenerCount()).toBe(0);
  });

  it('stops listening at the answer of a peer on wire 1.2', async () => {
    const fake = fakeClient({ framesAfterAnswer: [LATE_LINE] });
    const events: InstallLogLine[] = [];

    // A grace far past the test timeout: waiting it out would fail the test.
    await runnerFor(fake.client, 60_000).run(COMMAND, { onLog: (event) => events.push(event) });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // From 1.2 the answer ends the run's output, so the relay has let go.
    expect(fake.listenerCount()).toBe(0);
    expect(events).toEqual([]);
  });

  it('asks the runtime to cancel rather than signalling a child it does not own', async () => {
    const controller = new AbortController();
    let settle: ((result: RuntimeInstallRunResult) => void) | undefined;
    const fake = fakeClient({
      result: () =>
        new Promise<RuntimeInstallRunResult>((resolve) => {
          settle = resolve;
        }),
    });

    const running = runnerFor(fake.client).run(COMMAND, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    settle?.({ ...SUCCESS, exitCode: null, status: 'cancelled' });

    await expect(running).resolves.toMatchObject({ status: 'cancelled' });
    expect(fake.cancelled).toEqual(['run-1']);
  });

  it('never starts a run whose request was already abandoned', async () => {
    const fake = fakeClient();
    const controller = new AbortController();
    controller.abort();

    const result = await runnerFor(fake.client).run(COMMAND, { signal: controller.signal });

    expect(result.status).toBe('cancelled');
    expect(fake.runParams).toEqual([]);
  });

  it('reports an unreachable environment as a failed spawn with the reason', async () => {
    const events: InstallLogLine[] = [];
    const runner = createInstallRunner({
      resolveClient: () => Promise.reject(new Error('Environment "ubuntu" is disabled.')),
      now: () => 1_700_000_000_000,
    });

    const result = await runner.run(COMMAND, { onLog: (event) => events.push(event) });

    expect(result.status).toBe('spawn-failed');
    // The thrown text stays in the hub log; the run's stream gets fixed copy.
    expect(events).toEqual([
      {
        stream: 'system',
        line: 'The environment could not be reached. Details are in the hub log.',
      },
    ]);
  });

  it('uses the fixed per-reason text for a connect refusal', async () => {
    const events: InstallLogLine[] = [];
    const runner = createInstallRunner({
      resolveClient: () =>
        Promise.reject(
          new EnvironmentUnavailableError(
            'binary-missing',
            'No binary; searched /home/alice/mango/target/debug/mangostudio-runtime.'
          )
        ),
      now: () => 1_700_000_000_000,
    });

    await runner.run(COMMAND, { onLog: (event) => events.push(event) });

    expect(events).toEqual([
      {
        stream: 'system',
        line: 'The runtime for this environment is not installed on the hub.',
      },
    ]);
  });

  it('does not claim an installer never started when the link dropped mid-run', async () => {
    const fake = fakeClient({ result: () => Promise.reject(new Error('Runtime went away.')) });
    const events: InstallLogLine[] = [];

    const result = await runnerFor(fake.client).run(COMMAND, {
      onLog: (event) => events.push(event),
    });

    // `spawn-failed` would be a claim about the far side that the hub cannot
    // make once the request was accepted.
    expect(result.status).toBe('failed');
    expect(events).toEqual([
      { stream: 'system', line: 'Install execution failed. Details are in the hub log.' },
    ]);
  });

  // Guards, not regression tests: #2339 already moved this text off the stream.
  // The hub's own error text names paths and driver wording, so it must reach
  // the hub log with the run and environment id and stay out of the stream.
  describe('keeps hub-internal detail out of the run stream', () => {
    const HUB_DETAIL = "EACCES: permission denied, open '/home/alice/.mango/runtime/install.sock'";

    it('for a resolve failure that is not a connect refusal', async () => {
      const events: InstallLogLine[] = [];
      const runner = createInstallRunner({
        resolveClient: () => Promise.reject(new Error(HUB_DETAIL)),
        now: () => 1_700_000_000_000,
      });

      const logged = await new DiagnosticWarnCapture().during(() =>
        runner.run(COMMAND, { onLog: (event) => events.push(event) })
      );

      expect(
        JSON.stringify(events).includes('/home/alice'),
        `(resolve): expected a stream without the hub path | received: ${JSON.stringify(events)}`
      ).toBe(false);
      expectHubLogEntry(logged, 'resolve_client_failed', {
        fields: { runId: 'run-1', environmentId: 'ubuntu' },
        fragment: '/home/alice/.mango/runtime/install.sock',
      });
    });

    it('for a relay failure after the request was accepted', async () => {
      const fake = fakeClient({ result: () => Promise.reject(new Error(HUB_DETAIL)) });
      const events: InstallLogLine[] = [];

      const logged = await new DiagnosticWarnCapture().during(() =>
        runnerFor(fake.client).run(COMMAND, { onLog: (event) => events.push(event) })
      );

      expect(
        JSON.stringify(events).includes('/home/alice'),
        `(relay): expected a stream without the hub path | received: ${JSON.stringify(events)}`
      ).toBe(false);
      expectHubLogEntry(logged, 'install_relay_failed', {
        fields: { runId: 'run-1', environmentId: 'ubuntu' },
        fragment: '/home/alice/.mango/runtime/install.sock',
      });
    });
  });

  it('omits the toolchain for a peer that does not advertise it', async () => {
    const { client, runParams } = fakeClient({ toolchainSupported: false });
    await runnerFor(client).run({
      runId: 'run-legacy',
      userId: 'user-1',
      environmentId: 'ubuntu',
      argv: ['bun', 'upgrade'],
      timeoutMs: 1_000,
      toolchain: { node: '/opt/node/bin/node', bun: 'auto' },
    });

    expect(runParams[0]).not.toHaveProperty('toolchain');
  });

  const DOWNLOAD = {
    script: { contentBase64: 'ZWNobyBoaQ==', extension: 'sh' },
    copyCommand: 'curl -fsSL https://example.test/install.sh | bash',
  } as const;

  it('sends a downloaded script to a runtime that announces installScript', async () => {
    const { client, runParams } = fakeClient({ installScript: true });

    await runnerFor(client).run({ ...COMMAND, argv: ['bash'], download: DOWNLOAD });

    expect(runParams).toEqual([
      expect.objectContaining({ argv: ['bash'], script: DOWNLOAD.script }),
    ]);
  });

  it('starts nothing on an older runtime and names the command to run instead', async () => {
    const { client, runParams } = fakeClient();
    const events: InstallLogLine[] = [];

    const result = await runnerFor(client).run(
      { ...COMMAND, argv: ['bash'], download: DOWNLOAD },
      { onLog: (event) => events.push(event) }
    );

    // Sent anyway, the old runtime would run a bare `bash` and report success.
    expect(runParams).toEqual([]);
    expect(result.status).toBe('spawn-failed');
    expect(events).toHaveLength(1);
    expect(events[0]?.line).toContain('older release');
    expect(events[0]?.line).toContain(DOWNLOAD.copyCommand);
  });
});
