import { describe, expect, spyOn, test } from 'bun:test';
import { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import {
  captureSnapshot,
  type NativeProcess,
  parseNativeProcesses,
  POSIX_CENSUS_TIMEOUT_MS,
  readLinuxProcessIdentity,
  runNativeCommand,
  scopeNativeProcesses,
  snapshotNativeProcesses,
  WINDOWS_CENSUS_TIMEOUT_MS,
} from '../lib/native-bun-qualification-process';
import { isAlive } from './support/process-liveness';
import { useScratchDirs } from './support/scratch-dirs';
import { signalPid } from './support/signal-pid';

const makeScratchDir = useScratchDirs();

class CapturedOutput extends Writable {
  text = '';
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null) => void
  ): void {
    this.text += chunk.toString();
    done();
  }
}

function processRow(
  pid: number,
  parentPid: number,
  identity = `${pid}:start`,
  group: number | null = 10
): NativeProcess {
  return { pid, parentPid, identity, group, command: `process-${pid}` };
}

class CensusSpawnRecorder {
  readonly requests: boolean[] = [];
  private readonly spawn = Bun.spawn;

  run = ((command, options) => {
    this.requests.push(options?.windowsHide as boolean);
    return this.spawn(command, options);
  }) as typeof Bun.spawn;
}

class LinuxStatFile {
  readonly reads: Array<{ path: string; encoding: string }> = [];
  constructor(private readonly result: string | Error) {}

  read = (path: string, encoding: 'utf8'): Promise<string> => {
    this.reads.push({ path, encoding });
    if (this.result instanceof Error) return Promise.reject(this.result);
    return Promise.resolve(this.result);
  };
}

function linuxStat({ start = '321', parentPid = 7, group = 9, session = 0 } = {}): string {
  const fields = ['S', parentPid, group, session, ...Array<string>(15).fill('0'), start];
  return `10 (worker (fixture)) ${fields.join(' ')}`;
}

async function unavailableSnapshot(): Promise<NativeProcess[]> {
  await Promise.resolve();
  throw new Error('named fake census permission failure');
}

async function emptySnapshot(): Promise<NativeProcess[]> {
  await Promise.resolve();
  return [];
}

async function waitForFixturePid(path: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(path, 'utf8');
      const pid = Number(text);
      if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(pid)) return pid;
      if (text)
        throw new Error(`Invalid fixture PID ${JSON.stringify(text)}; expected a positive integer`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await Bun.sleep(1);
    }
  }
  throw new Error(`Fixture PID ${path} missing; expected a started command`);
}

async function waitForFixtureExit(pid: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        await Bun.sleep(20);
        return;
      }
      throw error;
    }
    await Bun.sleep(1);
  }
  throw new Error(`Fixture process ${pid} survived; expected its explicit exit`);
}

class ExitDuringSnapshot {
  private captured: NativeProcess[] = [];
  constructor(
    private readonly pidFile: string,
    private readonly exitFile: string,
    private readonly wrongOrigin = false
  ) {}

  read = async (): Promise<NativeProcess[]> => {
    if (this.captured.length)
      return this.captured.slice(1).map((row) => ({ ...row, parentPid: 1 }));
    const pid = await waitForFixturePid(this.pidFile);
    const group = process.platform === 'win32' ? null : pid;
    this.captured = [
      processRow(
        pid,
        this.wrongOrigin ? -1 : process.pid,
        `${pid}:2026-10-08T12:00:00.0000000Z`,
        this.wrongOrigin ? -1 : group
      ),
      processRow(10_000_001, pid, '10000001:2026-10-08T12:00:00.0000001Z', group),
    ];
    // The rows were captured with a live original root. Deliver them only after its exit event.
    await writeFile(this.exitFile, 'exit');
    await waitForFixtureExit(pid);
    return this.captured;
  };
}

/**
 * A Linux host where the command exits between `ps` listing its PID and the read of its procfs
 * stat, so the kernel still returns teardown lineage `0 -1 -1`. Only the first census lists the
 * command; later ones list the observer alone, as a real census would after the exit.
 */
class ReapedRootCensusHost {
  private listed = false;
  private commandPid = -1;
  constructor(
    private readonly pidFile: string,
    private readonly exitFile: string
  ) {}

  capture = async (): Promise<string> => {
    const observer = ` ${process.pid} 1 ${process.pid} Thu Oct 8 12:00:00 2026 observer\n`;
    if (this.listed) return observer;
    this.listed = true;
    this.commandPid = await waitForFixturePid(this.pidFile);
    // The command exits only after `ps` has listed it, which is the window the kernel leaves open.
    await writeFile(this.exitFile, 'exit');
    await waitForFixtureExit(this.commandPid);
    return `${observer} ${this.commandPid} ${process.pid} ${this.commandPid} Thu Oct 8 12:00:00 2026 fixture\n`;
  };

  readStat = async (path: string, encoding: 'utf8'): Promise<string> => {
    if (path === `/proc/${this.commandPid}/stat`)
      return linuxStat({ parentPid: 0, group: -1, session: -1 });
    return readFile(path, encoding);
  };

  read = (): Promise<NativeProcess[]> =>
    snapshotNativeProcesses({
      platform: 'linux',
      findExecutable: () => null,
      capture: this.capture,
      readLinuxStat: this.readStat,
    });
}

function exitingFixtureCommand(pidFile: string, exitFile: string): readonly string[] {
  return [
    process.execPath,
    '-e',
    'const { rename } = await import("node:fs/promises"); await Bun.write(process.argv[1] + ".tmp", String(process.pid)); await rename(process.argv[1] + ".tmp", process.argv[1]); while (!(await Bun.file(process.argv[2]).exists())) await Bun.sleep(1); process.exit(0);',
    pidFile,
    exitFile,
  ];
}

class FixtureProcessCensus {
  constructor(private readonly pidFile: string) {}

  read = async (): Promise<NativeProcess[]> => {
    const pid = await waitForFixturePid(this.pidFile);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return [];
      throw error;
    }
    return [
      processRow(pid, process.pid, `${pid}:fixture`, process.platform === 'win32' ? null : pid),
    ];
  };
}

/** Resolves only after two completed live-root observations, independent of startup speed. */
class LiveFixtureBarrierCensus {
  readonly ready = Promise.withResolvers<void>();
  private observations = 0;
  constructor(private readonly pidFile: string) {}
  read = async (): Promise<NativeProcess[]> => {
    const rows = await snapshotNativeProcesses();
    if (rows.some((row) => row.command.includes(this.pidFile))) {
      this.observations += 1;
      if (this.observations >= 2) this.ready.resolve();
    }
    return rows;
  };
}

/** Holds one admitted cleanup while later observations can settle normally. */
class HeldCleanupCensus {
  readonly ready = Promise.withResolvers<void>();
  readonly held = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  completed = false;
  calls = 0;
  active = 0;
  holdNext = false;
  private observations = 0;

  constructor(private readonly inner: FixtureProcessCensus) {}

  read = async (): Promise<NativeProcess[]> => {
    this.calls += 1;
    this.active += 1;
    try {
      return await this.observe();
    } finally {
      this.active -= 1;
    }
  };

  private async observe(): Promise<NativeProcess[]> {
    if (this.holdNext) {
      this.holdNext = false;
      this.held.resolve();
      await this.release.promise;
      this.completed = true;
      return [];
    }
    const rows = await this.inner.read();
    if (rows.length && ++this.observations >= 2) this.ready.resolve();
    return rows;
  }
}

/** Keeps the owned root alive until the test releases its normal exit barrier. */
class ControlledCleanupSignals {
  private readonly originalSignal = process.kill;
  private readonly originalChildKill = ChildProcess.prototype.kill;
  readonly childSignals: Array<NodeJS.Signals | number | undefined> = [];
  constructor(private readonly pid: number) {}

  signal = (pid: number, signal?: NodeJS.Signals | number): true => {
    if ((pid === this.pid || pid === -this.pid) && signal !== 0) return true;
    return this.originalSignal(pid, signal);
  };

  childKill(child: ChildProcess, signal?: NodeJS.Signals | number): boolean {
    if (child.pid !== this.pid) return this.originalChildKill.call(child, signal);
    this.childSignals.push(signal);
    return true;
  }
}

/** Fires the declared command deadline after cleanup admission, without startup timing races. */
class ControlledCommandDeadline {
  private readonly original = globalThis.setTimeout;
  private callback: (() => void) | undefined;
  constructor(private readonly milliseconds: number) {}

  schedule = ((
    callback: Parameters<typeof setTimeout>[0],
    delay: number | undefined,
    ...args: unknown[]
  ) => {
    if (delay === this.milliseconds) this.callback = callback as () => void;
    return this.original(callback, delay, ...args);
  }) as typeof setTimeout;

  fire(): void {
    if (!this.callback)
      throw new Error('Command deadline: expected registered timer | received: absent');
    this.callback();
  }
}

/** A census that fails exactly once, on the first call its trigger accepts. */
class FailingOnceCensus {
  private calls = 0;
  private failed = false;
  constructor(
    private readonly inner: FixtureProcessCensus,
    private readonly trigger: (call: number, rows: readonly NativeProcess[]) => boolean
  ) {}

  read = async (): Promise<NativeProcess[]> => {
    const rows = await this.inner.read();
    this.calls += 1;
    if (this.failed || !this.trigger(this.calls, rows)) return rows;
    this.failed = true;
    throw new Error('named fake census timeout');
  };
}

/** Separates process outcome from elapsed time observed after its output settles. */
class SnapshotClock {
  private calls = 0;
  constructor(private readonly elapsedMs: number) {}

  now = (): number => (this.calls++ === 0 ? 0 : this.elapsedMs);
}

/** Records each census command and its budget, and answers with one fixed snapshot. */
class FakeCensusCapture {
  readonly calls: Array<{ command: readonly string[]; timeoutMs: number }> = [];
  constructor(private readonly stdout: string) {}

  run = (command: readonly string[], timeoutMs: number): Promise<string> => {
    this.calls.push({ command, timeoutMs });
    return Promise.resolve(this.stdout);
  };
}

function briefFixtureCommand(pidFile: string): readonly string[] {
  return [
    process.execPath,
    '-e',
    'const { rename } = await import("node:fs/promises"); await Bun.write(process.argv[1] + ".tmp", String(process.pid)); await rename(process.argv[1] + ".tmp", process.argv[1]); await Bun.sleep(300);',
    pidFile,
  ];
}

async function aliveAfterGrace(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(10);
  return isAlive(pid);
}

/** A root that starts one worker in its own process group, publishes both PIDs, then hangs. */
function hangingFamilyCommand(pidFile: string, workerFile: string): readonly string[] {
  return [
    process.execPath,
    '-e',
    'const { rename } = await import("node:fs/promises"); const publish = async (path, pid) => { await Bun.write(path + ".tmp", String(pid)); await rename(path + ".tmp", path); }; const worker = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] }); await publish(process.argv[2], worker.pid); await publish(process.argv[1], process.pid); setInterval(() => {}, 1000);',
    pidFile,
    workerFile,
  ];
}

function temporaryDirectory(): string {
  return makeScratchDir('native-process-receipt-');
}

describe('native command cancellation', () => {
  test.each([
    ['', () => Promise.resolve([])],
    [' when no census works', () => Promise.reject(new Error('no process list'))],
  ])(
    'a killed command whose exit is never reported still ends the run%s',
    async (_case, snapshot) => {
      const dir = temporaryDirectory();
      const pidFile = join(dir, 'pid');
      const groupSignal = spyOn(process, 'kill').mockImplementation(() => true);
      const childSignal = spyOn(ChildProcess.prototype, 'kill').mockImplementation(() => true);
      const pending = runNativeCommand({
        label: 'unreported-exit',
        command: [
          process.execPath,
          '-e',
          'await Bun.write(process.argv[1], String(process.pid)); setTimeout(() => {}, 8_000)',
          pidFile,
        ],
        root: dir,
        out: dir,
        env: { ...process.env },
        timeoutSeconds: 1,
        pollIntervalMs: 5,
        settleMs: 50,
        snapshot,
        stream: new CapturedOutput(),
      });
      try {
        const receipt = await Promise.race([pending, Bun.sleep(5_000).then(() => 'still polling')]);
        if (typeof receipt === 'string') {
          throw new Error(`expected a receipt after the timeout kill | received: ${receipt}`);
        }
        expect(receipt.timedOut).toBe(true);
        expect(receipt.errors.join('\n')).toContain('reported no exit within 50 ms');
      } finally {
        groupSignal.mockRestore();
        childSignal.mockRestore();
        signalPid(await waitForFixturePid(pidFile), 'SIGKILL');
        await pending;
      }
    }
  );
  test('an already-aborted command never launches its executable', async () => {
    const dir = temporaryDirectory();
    const marker = join(dir, 'unexpected-launch');
    const controller = new AbortController();
    controller.abort(new Error('intended pre-launch cancellation'));
    await expect(
      runNativeCommand({
        label: 'already-canceled',
        command: [process.execPath, '-e', 'await Bun.write(process.argv[1], "launched")', marker],
        root: dir,
        out: dir,
        env: { ...process.env },
        timeoutSeconds: 3,
        signal: controller.signal,
        stream: new CapturedOutput(),
      })
    ).rejects.toThrow('intended pre-launch cancellation');
    expect(await Bun.file(marker).exists()).toBe(false);
  });
  test.skipIf(process.platform === 'win32')(
    'deadline preserves and drains cleanup already admitted by abort',
    async () => {
      const dir = temporaryDirectory();
      const pidFile = join(dir, 'pid');
      const exitFile = join(dir, 'exit');
      const controller = new AbortController();
      const census = new HeldCleanupCensus(new FixtureProcessCensus(pidFile));
      const deadline = new ControlledCommandDeadline(9_137);
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(deadline.schedule);
      let signal: ReturnType<typeof spyOn> | undefined;
      let childSignal: ReturnType<typeof spyOn> | undefined;
      let returned = false;
      let pid: number | undefined;
      const pending = runNativeCommand({
        label: 'abort-deadline-overlap',
        command: exitingFixtureCommand(pidFile, exitFile),
        root: dir,
        out: dir,
        env: { ...process.env },
        timeoutSeconds: 9.137,
        pollIntervalMs: 5,
        settleMs: 100,
        signal: controller.signal,
        guardCompilerHelpers: false,
        snapshot: census.read,
        stream: new CapturedOutput(),
      }).then((receipt) => {
        returned = true;
        return receipt;
      });
      try {
        pid = await waitForFixturePid(pidFile);
        await census.ready.promise;
        const signals = new ControlledCleanupSignals(pid);
        signal = spyOn(process, 'kill').mockImplementation(signals.signal);
        childSignal = spyOn(ChildProcess.prototype, 'kill').mockImplementation(
          function controlledKill(this: ChildProcess, signal) {
            return signals.childKill(this, signal);
          }
        );
        census.holdNext = true;
        controller.abort(new Error('intended abort before controlled deadline'));
        await census.held.promise;
        deadline.fire();
        await writeFile(exitFile, 'exit');
        await waitForFixtureExit(pid);
        await Promise.race([pending, Bun.sleep(500)]);
        expect(
          returned,
          'command receipt: expected pending held abort cleanup | received: returned before release'
        ).toBe(false);
        expect(census.completed).toBe(false);
        census.release.resolve();
        const receipt = await pending;
        expect(census.completed).toBe(true);
        expect(receipt.canceled).toBe(true);
        expect(receipt.timedOut).toBe(true);
        expect(receipt.settlement.empty).toBe(true);
        expect(receipt.errors).toContain('Command canceled by AbortSignal');
        expect(signals.childSignals).toEqual(['SIGKILL']);
        expect(census.active).toBe(0);
        const terminalCalls = census.calls;
        await Bun.sleep(20);
        expect(census.calls).toBe(terminalCalls);
      } finally {
        census.release.resolve();
        signal?.mockRestore();
        childSignal?.mockRestore();
        timer.mockRestore();
        if (pid !== undefined && isAlive(pid)) signalPid(pid, 'SIGKILL');
        await pending;
      }
    }
  );
  test.skipIf(process.platform === 'win32')(
    'active abort terminates the verified command family and proves empty scope',
    async () => {
      const dir = temporaryDirectory();
      const pidFile = join(dir, 'pid');
      const workerFile = join(dir, 'worker');
      const controller = new AbortController();
      const census = new LiveFixtureBarrierCensus(pidFile);
      let worker: number | undefined;
      try {
        const pending = runNativeCommand({
          label: 'active-cancel',
          command: hangingFamilyCommand(pidFile, workerFile),
          root: dir,
          out: dir,
          env: { ...process.env },
          // The abort ends it; this only has to outlast the start on a busy machine.
          timeoutSeconds: 30,
          pollIntervalMs: 20,
          signal: controller.signal,
          guardCompilerHelpers: false,
          snapshot: census.read,
          stream: new CapturedOutput(),
        });
        worker = await waitForFixturePid(workerFile);
        await waitForFixturePid(pidFile);
        await Promise.race([
          census.ready.promise,
          pending.then(() => {
            throw new Error(
              'Active abort fixture: expected two live-root observations before command settlement'
            );
          }),
        ]);
        controller.abort(new Error('intended active cancellation'));
        const result = await pending;
        expect(result.canceled).toBe(true);
        expect(result.timedOut).toBe(false);
        expect(result.exitCode).not.toBe(0);
        expect(result.settlement.rootObserved).toBe(true);
        expect(result.settlement.empty).toBe(true);
        expect(await aliveAfterGrace(worker)).toBe(false);
      } finally {
        if (worker !== undefined && isAlive(worker)) signalPid(worker, 'SIGKILL');
      }
    },
    45_000
  );
});

describe('native process identity', () => {
  test('reads exact Linux start ticks and current ancestry from the stat file', async () => {
    const file = new LinuxStatFile(linuxStat());
    expect(await readLinuxProcessIdentity(processRow(10, 1), file.read)).toEqual({
      ...processRow(10, 7),
      group: 9,
      identity: '10:321',
    });
    expect(file.reads).toEqual([{ path: '/proc/10/stat', encoding: 'utf8' }]);
  });

  test.each(['ENOENT', 'ESRCH'])(
    'omits a Linux process that exits before stat is read with %s',
    async (code) => {
      const file = new LinuxStatFile(Object.assign(new Error('process exited'), { code }));
      expect(await readLinuxProcessIdentity(processRow(10, 1), file.read)).toBeNull();
    }
  );

  test.each(['EACCES', 'EIO'])('rejects an unavailable Linux identity with %s', async (code) => {
    const error = Object.assign(new Error('identity read unavailable'), { code });
    const file = new LinuxStatFile(error);
    await expect(readLinuxProcessIdentity(processRow(10, 1), file.read)).rejects.toBe(error);
  });

  test('rejects malformed Linux start ticks without certifying an exited process', async () => {
    const file = new LinuxStatFile(linuxStat({ start: 'invalid' }));
    await expect(readLinuxProcessIdentity(processRow(10, 1), file.read)).rejects.toThrow(
      'Invalid /proc/10/stat start ticks "invalid"; expected decimal digits'
    );
  });

  test('refuses stale Windows parent edges when an older orphan points at a reused parent PID', () => {
    const root = processRow(10, 1, '10:2026-10-08T12:00:00.0000002Z', null);
    const older = processRow(20, 10, '20:2026-10-08T12:00:00.0000001Z', null);
    const newer = processRow(30, 10, '30:2026-10-08T12:00:00.0000003Z', null);
    const result = scopeNativeProcesses([root, older, newer], {
      rootPid: 10,
      rootAlive: true,
      rootIdentity: null,
      observed: [],
    });
    expect(result.observed.map((row) => row.pid)).toEqual([10, 30]);
  });
  test('parses POSIX and Windows creation identities and rejects partial snapshots', () => {
    expect(parseNativeProcesses(' 10 1 10 Thu Oct 8 12:00:00 2026 bun run test', 'darwin')).toEqual(
      [
        {
          pid: 10,
          parentPid: 1,
          group: 10,
          identity: '10:Thu Oct 8 12:00:00 2026',
          command: 'bun run test',
        },
      ]
    );
    expect(
      parseNativeProcesses(
        '[{"pid":10,"parentPid":1,"created":"2026-10-08T12:00:00.001Z","command":"bun.exe"}]',
        'win32'
      )[0].identity
    ).toBe('10:2026-10-08T12:00:00.001Z');
    expect(() => parseNativeProcesses('not a process row', 'linux')).toThrow(
      'expected PID PPID PGID'
    );
    expect(() => parseNativeProcesses('', 'linux')).toThrow('Empty ps snapshot');
    expect(() => parseNativeProcesses('{"pid":10}', 'win32')).toThrow('expected a JSON array');
    expect(() => parseNativeProcesses('[{"pid":10}]', 'win32')).toThrow(
      'expected PID, parent PID, and creation time'
    );
  });

  test('retains reparented descendants and excludes reused PIDs and unrelated processes', () => {
    const first = scopeNativeProcesses(
      [
        processRow(10, 1),
        processRow(20, 10),
        processRow(30, 20),
        processRow(99, 1, '99:other', 99),
      ],
      { rootPid: 10, rootAlive: true, rootIdentity: null, observed: [] }
    );
    expect(first.observed.map((row) => row.pid)).toEqual([10, 20, 30]);
    const terminal = scopeNativeProcesses(
      [processRow(20, 1), processRow(30, 1, '30:reused', 30), processRow(99, 20, '99:child', 99)],
      { rootPid: 10, rootAlive: false, rootIdentity: first.rootIdentity, observed: first.observed }
    );
    expect(terminal.current.map((row) => row.pid)).toEqual([20, 99]);
    const reusedRoot = scopeNativeProcesses(
      [processRow(10, 1, '10:reused', 10), processRow(88, 10, '88:unrelated', 10)],
      { rootPid: 10, rootAlive: false, rootIdentity: first.rootIdentity, observed: first.observed }
    );
    expect(reusedRoot.current).toEqual([]);
  });

  // The lane's 15 s default would stop a slow Windows census before its own budget does.
  test(
    'reads a native census containing this test process',
    async () => {
      const rows = await snapshotNativeProcesses();
      const self = rows.find((row) => row.pid === process.pid);
      expect(self?.identity).toBeTruthy();
      expect(self?.parentPid).toBeGreaterThanOrEqual(0);
    },
    WINDOWS_CENSUS_TIMEOUT_MS + 5_000
  );
});

describe('native process census', () => {
  test.each([
    {
      name: 'omits a Linux task reaped after ps listed its PID',
      group: -1,
      session: -1,
      expected: [],
    },
    {
      name: 'retains a Linux row with teardown parent and group but a valid session',
      group: -1,
      session: 0,
      expected: [processRow(10, 0, '10:321', -1)],
    },
    {
      name: 'retains a Linux process with no visible parent and a valid group',
      group: 10,
      session: 10,
      expected: [processRow(10, 0, '10:321', 10)],
    },
  ])('$name', async ({ group, session, expected }) => {
    const capture = new FakeCensusCapture(' 10 1 10 Thu Oct 8 12:00:00 2026 process-10\n');
    const file = new LinuxStatFile(linuxStat({ parentPid: 0, group, session }));
    const rows = await snapshotNativeProcesses({
      platform: 'linux',
      findExecutable: () => null,
      capture: capture.run,
      readLinuxStat: file.read,
    });
    expect(rows).toEqual([...expected]);
  });

  // Regression for #1874/#2115: a metadata command that exited between `ps` and the stat read left
  // `unexpected root origin ... parent 0, group -1`, so the cost driver stopped before its build.
  test.skipIf(process.platform === 'win32')(
    'settles a command whose root was reaped between ps and its stat read',
    async () => {
      const dir = temporaryDirectory();
      const host = new ReapedRootCensusHost(join(dir, 'pid'), join(dir, 'exit'));
      const result = await runNativeCommand({
        label: 'reaped-root',
        command: exitingFixtureCommand(join(dir, 'pid'), join(dir, 'exit')),
        root: dir,
        out: dir,
        env: { ...process.env },
        timeoutSeconds: 10,
        pollIntervalMs: 10,
        settleMs: 0,
        snapshot: host.read,
        guardCompilerHelpers: false,
        stream: new CapturedOutput(),
      });
      expect(result.exitCode).toBe(0);
      expect(
        result.settlement.snapshotErrors,
        'census errors for a command that exited cleanly'
      ).toEqual([]);
      expect(result.settlement.empty, 'terminal settlement of a clean exit').toBe(true);
    }
  );

  test('gives a Windows census its own budget and a script that reports its phase', async () => {
    const created = '2026-10-19T23:15:06.0000000Z';
    const capture = new FakeCensusCapture(
      JSON.stringify([{ pid: 7, parentPid: 1, created, command: 'bun test', name: 'bun.exe' }])
    );
    const rows = await snapshotNativeProcesses({
      platform: 'win32',
      findExecutable: (name) => (name === 'pwsh.exe' ? 'C:\\pwsh\\pwsh.exe' : null),
      capture: capture.run,
    });
    expect(rows.map((row) => row.identity)).toEqual([`7:${created}`]);
    expect(capture.calls.map((call) => call.timeoutMs)).toEqual([WINDOWS_CENSUS_TIMEOUT_MS]);
    const [shell, ...flags] = capture.calls[0].command;
    expect(shell).toBe('C:\\pwsh\\pwsh.exe');
    expect(flags.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    expect(flags[4]).toContain("[Console]::Error.WriteLine('census: started')");
    expect(flags[4]).toContain("[Console]::Error.WriteLine('census: queried '");
  });

  test('keeps a ps census on the POSIX budget', async () => {
    const capture = new FakeCensusCapture(' 10 1 10 Thu Oct 8 12:00:00 2026 bun run test\n');
    const rows = await snapshotNativeProcesses({
      platform: 'darwin',
      findExecutable: () => null,
      capture: capture.run,
    });
    expect(rows.map((row) => row.pid)).toEqual([10]);
    expect(capture.calls).toEqual([
      {
        command: ['ps', '-axo', 'pid=,ppid=,pgid=,lstart=,args='],
        timeoutMs: POSIX_CENSUS_TIMEOUT_MS,
      },
    ]);
  });

  test('requests a hidden background census on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    if (!platform) throw new Error('Missing process.platform descriptor');
    const recorder = new CensusSpawnRecorder();
    const spy = spyOn(Bun, 'spawn').mockImplementation(recorder.run);
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      expect(
        await captureSnapshot([process.execPath, '-e', 'process.stdout.write("rows")'], 10_000)
      ).toBe('rows');
      expect(recorder.requests).toEqual([true]);
    } finally {
      spy.mockRestore();
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('returns the stdout of a census that finishes inside its budget', async () => {
    const command = [process.execPath, '-e', 'process.stdout.write("rows")'];
    expect(await captureSnapshot(command, 10_000)).toBe('rows');
  });

  test('names the exit code, elapsed time and stderr of a census that fails', async () => {
    const command = [process.execPath, '-e', 'console.error("census: started"); process.exit(3)'];
    await expect(captureSnapshot(command, 10_000)).rejects.toThrow(
      /exited 3 after \d+ms: census: started; expected a complete process census$/
    );
  });

  test('retains a natural failure when observation finishes after the budget', async () => {
    const command = [
      process.execPath,
      '-e',
      'console.error("census: natural failure"); process.exit(3)',
    ];
    const clock = new SnapshotClock(10_001);
    await expect(captureSnapshot(command, 10_000, clock.now)).rejects.toThrow(
      /exited 3 after 10001ms: census: natural failure; expected a complete process census$/
    );
  });

  test('reports the actual signal even when the observed clock is below the budget', async () => {
    const command = [process.execPath, '-e', 'setTimeout(() => {}, 30_000)'];
    const clock = new SnapshotClock(999);
    await expect(captureSnapshot(command, 1_000, clock.now)).rejects.toThrow(
      /terminated by SIGTERM after 999ms \(exit \d+; budget 1000ms\): no stderr; expected a complete process census$/
    );
  });

  test.skipIf(process.platform === 'win32')(
    'reports a self-signal without claiming the budget stopped it',
    async () => {
      const command = [process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'];
      const clock = new SnapshotClock(10_001);
      await expect(captureSnapshot(command, 10_000, clock.now)).rejects.toThrow(
        /terminated by SIGTERM after 10001ms \(exit \d+; budget 10000ms\): no stderr; expected a complete process census$/
      );
    }
  );

  test.skipIf(process.platform === 'win32')(
    'does not wait for a process that holds the output of an ended census',
    async () => {
      const started = Date.now();
      await expect(captureSnapshot(['/bin/sh', '-c', 'sleep 8 & wait'], 200)).rejects.toThrow(
        'Snapshot /bin/sh gave no answer within its budget of 200ms'
      );
      expect(Date.now() - started, 'elapsed ms with a 200 ms budget').toBeLessThan(6_000);
    }
  );

  test('names the signal, budget and last phase of a terminated census', async () => {
    const command = [
      process.execPath,
      '-e',
      'console.error("census: queried 240 processes"); setTimeout(() => {}, 30_000)',
    ];
    await expect(captureSnapshot(command, 1_000)).rejects.toThrow(
      /terminated by SIGTERM after \d+ms \(exit \d+; budget 1000ms\): census: queried 240 processes; expected a complete process census$/
    );
  });
});

describe('single command receipt', () => {
  test('lets a settled command supervisor exit with long wait budgets', async () => {
    const dir = temporaryDirectory();
    const moduleUrl = new URL('../lib/native-bun-qualification-process.ts', import.meta.url);
    const supervisor = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
          import { runNativeCommand } from ${JSON.stringify(moduleUrl.href)};
          async function emptyFixtureCensus() { return []; }
          const root = process.argv[1];
          const receipt = await runNativeCommand({
            label: 'fast-child',
            command: [process.execPath, '-e', 'process.exit(0)'],
            root,
            out: root,
            env: process.env,
            timeoutSeconds: 5,
            pollIntervalMs: 60_000,
            settleMs: 60_000,
            snapshot: emptyFixtureCensus,
          });
          console.log(JSON.stringify({
            exitCode: receipt.exitCode,
            terminalEmpty: receipt.settlement.empty,
          }));
        `,
        dir,
      ],
      { stdout: 'pipe', stderr: 'pipe', timeout: 8_000 }
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      supervisor.exited,
      new Response(supervisor.stdout).text(),
      new Response(supervisor.stderr).text(),
    ]);
    expect(stdout.trim(), stderr).toBe('{"exitCode":0,"terminalEmpty":true}');
    expect(exitCode, `supervisor exit after a settled receipt, stderr: ${stderr}`).toBe(0);
  }, 15_000);

  test('waits for a nonempty fixture PID publication before reporting readiness', async () => {
    const dir = temporaryDirectory();
    const path = join(dir, 'pid');
    await writeFile(path, '');
    const publication = Bun.sleep(20).then(() => writeFile(path, String(process.pid)));
    const pid = await waitForFixturePid(path);
    await publication;
    expect(pid).toBe(process.pid);
  });
  test('retains an owned child when the original root exits during the first snapshot', async () => {
    const dir = temporaryDirectory();
    const pidFile = join(dir, 'pid');
    const exitFile = join(dir, 'exit');
    const observer = new ExitDuringSnapshot(pidFile, exitFile);
    const result = await runNativeCommand({
      label: 'race',
      command: exitingFixtureCommand(pidFile, exitFile),
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 10,
      settleMs: 0,
      snapshot: observer.read,
      guardCompilerHelpers: false,
      stream: new CapturedOutput(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.settlement.observed).toHaveLength(2);
    expect(result.settlement.survivors.map((row) => row.pid)).toEqual([10_000_001]);
    expect(result.settlement).toMatchObject({
      rootObserved: true,
      empty: false,
      snapshotErrors: [],
    });
  });

  test('refuses a first root row with an unrelated parent or process group', async () => {
    const dir = temporaryDirectory();
    const pidFile = join(dir, 'pid');
    const exitFile = join(dir, 'exit');
    const observer = new ExitDuringSnapshot(pidFile, exitFile, true);
    const result = await runNativeCommand({
      label: 'wrong-origin',
      command: exitingFixtureCommand(pidFile, exitFile),
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 10,
      settleMs: 0,
      snapshot: observer.read,
      guardCompilerHelpers: false,
      stream: new CapturedOutput(),
    });
    expect(result.settlement.observed).toEqual([]);
    expect(result.settlement).toMatchObject({ rootObserved: false, empty: false });
    expect(result.settlement.snapshotErrors.join('\n')).toContain('unexpected root origin');
  });

  test('records an unobserved fast metadata root without certifying its ancestry', async () => {
    const dir = temporaryDirectory();
    const result = await runNativeCommand({
      label: 'metadata',
      command: [process.execPath, '-e', 'process.exit(0)'],
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 10,
      settleMs: 0,
      snapshot: emptySnapshot,
      stream: new CapturedOutput(),
    });
    expect(result.settlement).toMatchObject({
      rootObserved: false,
      empty: true,
      observed: [],
      survivors: [],
    });
  });
  test('streams and retains both outputs and observes terminal settlement', async () => {
    const dir = temporaryDirectory();
    const stream = new CapturedOutput();
    const delayMs = process.platform === 'win32' ? 2_000 : 400;
    const result = await runNativeCommand({
      label: 'fixture',
      command: [
        process.execPath,
        '-e',
        `setTimeout(() => { console.log("stdout receipt"); console.error("stderr receipt"); }, ${delayMs})`,
      ],
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 50,
      stream,
    });
    expect(result).toMatchObject({
      exitCode: 0,
      timedOut: false,
      errors: [],
      settlement: { empty: true, snapshotErrors: [], survivors: [] },
    });
    expect(result.settlement.observed.length).toBeGreaterThan(0);
    expect(stream.text).toContain('stdout receipt');
    expect(await readFile(join(dir, result.log), 'utf8')).toContain('stderr receipt');
    expect(await readFile(join(dir, 'logs/fixture.stdout.log'), 'utf8')).toBe('stdout receipt\n');
    expect(await readFile(join(dir, 'logs/fixture.stderr.log'), 'utf8')).toBe('stderr receipt\n');
  });

  test('snapshot failure never certifies an empty census despite exit zero', async () => {
    const dir = temporaryDirectory();
    const result = await runNativeCommand({
      label: 'unavailable',
      command: [process.execPath, '-e', 'setTimeout(() => {}, 50)'],
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 10,
      settleMs: 100,
      snapshot: unavailableSnapshot,
      stream: new CapturedOutput(),
    });
    expect(result.exitCode).toBe(0);
    expect(result.settlement.empty).toBe(false);
    expect(result.settlement.snapshotErrors[0]).toContain('named fake census permission failure');
  });

  test.each([
    ['a poll while the command runs', (call: number) => call === 2],
    [
      'the first census after the command exits',
      (_call: number, rows: readonly NativeProcess[]) => rows.length === 0,
    ],
  ])('one failed census does not fail a settled command: %s', async (_name, trigger) => {
    const dir = temporaryDirectory();
    const pidFile = join(dir, 'pid');
    const census = new FailingOnceCensus(new FixtureProcessCensus(pidFile), trigger);
    const result = await runNativeCommand({
      label: 'flaky-census',
      command: briefFixtureCommand(pidFile),
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 5,
      pollIntervalMs: 10,
      settleMs: 500,
      snapshot: census.read,
      guardCompilerHelpers: false,
      stream: new CapturedOutput(),
    });

    expect(result.exitCode).toBe(0);
    expect(result.settlement.rootObserved).toBe(true);
    expect(
      result.settlement.empty,
      `expected settlement after one failed census: empty | received snapshot errors: ${JSON.stringify(result.settlement.snapshotErrors)}`
    ).toBe(true);
    expect(result.settlement.snapshotErrors).toEqual([]);
    expect(result.settlement.pollErrors).toEqual(['Error: named fake census timeout']);
  });

  test('bounds a hung owned command without retrying', async () => {
    const dir = temporaryDirectory();
    const pidFile = join(dir, 'pid');
    const fixtureCensus = new FixtureProcessCensus(pidFile);
    const observed = Promise.withResolvers<void>();
    const census = async (): Promise<NativeProcess[]> => {
      const rows = await fixtureCensus.read();
      if (rows.length) observed.resolve();
      return rows;
    };
    // Fired by hand once the command is up, so a slow process start cannot spend the deadline.
    const deadline = new ControlledCommandDeadline(30.137 * 1_000);
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(deadline.schedule);
    const pending = runNativeCommand({
      label: 'timeout',
      command: [
        process.execPath,
        '-e',
        'const { rename } = await import("node:fs/promises"); await Bun.write(process.argv[1] + ".tmp", String(process.pid)); await rename(process.argv[1] + ".tmp", process.argv[1]); setInterval(() => {}, 1000);',
        pidFile,
      ],
      root: dir,
      out: dir,
      env: { ...process.env },
      timeoutSeconds: 30.137,
      pollIntervalMs: 25,
      snapshot: census,
      guardCompilerHelpers: false,
      stream: new CapturedOutput(),
    });
    let firedAt: number;
    try {
      // Throws if the command never starts. Then wait for the census that sees it, or the run's end.
      await waitForFixturePid(pidFile);
      await Promise.race([observed.promise, pending]);
    } finally {
      timer.mockRestore();
      firedAt = performance.now();
      deadline.fire();
    }
    const result = await pending;
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.settlement.rootObserved).toBe(true);
    expect(result.settlement.empty).toBe(true);
    // The command never exits by itself, so only the deadline's cleanup can end the run.
    expect(performance.now() - firedAt).toBeLessThan(5_000);
  });

  test.skipIf(process.platform === 'win32').each([
    ['a census that never saw the worker', false],
    ['an unavailable census', true],
  ])(
    'a timeout terminates the whole command process group despite %s',
    async (_name, unavailable) => {
      const dir = temporaryDirectory();
      const pidFile = join(dir, 'pid');
      const workerFile = join(dir, 'worker');
      const census = new FixtureProcessCensus(pidFile);
      let worker: number | undefined;
      const deadline = new ControlledCommandDeadline(30.241 * 1_000);
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation(deadline.schedule);
      try {
        const run = runNativeCommand({
          label: 'timeout-family',
          command: hangingFamilyCommand(pidFile, workerFile),
          root: dir,
          out: dir,
          env: { ...process.env },
          timeoutSeconds: 30.241,
          pollIntervalMs: 25,
          settleMs: 100,
          snapshot: unavailable ? unavailableSnapshot : census.read,
          guardCompilerHelpers: false,
          stream: new CapturedOutput(),
        });
        worker = await waitForFixturePid(workerFile);
        // The root publishes its PID after the worker's: both processes are up once it exists.
        await waitForFixturePid(pidFile);
        deadline.fire();
        const result = await run;
        const survived = await aliveAfterGrace(worker);

        expect(result.timedOut).toBe(true);
        expect(
          survived,
          `expected worker ${worker} state: terminated | received: ${survived ? 'alive' : 'terminated'}`
        ).toBe(false);
      } finally {
        timer.mockRestore();
        if (worker !== undefined && isAlive(worker)) signalPid(worker, 'SIGKILL');
      }
    }
  );
});
