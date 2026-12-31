// Named fake processes for the runner supervision tests.
//
// The fakes are real operating-system processes, because the behaviour under
// test (which pids survive a cancelled runner) does not exist in a mock. This
// file is both the helper the tests import and the program the fakes run:
//
//   bun scripts/tests/support/process-tree.ts <role> <dir> [args...]
//
//   runner       the fake root runner: `runCommand`s one fake child, like
//                `scripts/check.ts` runs `turbo`
//   runner-exit  a runner that calls `process.exit` while its child is live
//   runner-announcing
//                `runner` over a child that ignores stops, which also writes a
//                marker once it has handled SIGTERM
//   production-command
//                stands in for one phase of a production CLI: logs it, and runs
//                `child` when it is the phase the test holds
//   interactive  not a role of its own: `runner <dir> interactive` runs `child`
//                with the runner's stdin
//   child        the fake direct child (the `cargo` of the story): spawns one
//                grandchild, writes `ready.json` once the grandchild is up, then
//                waits to be stopped
//   grandchild   the fake grandchild (the `rustc`): only waits
//
// `child` and `grandchild` take a stop behaviour for SIGINT and SIGTERM:
// `linger:<ms>` (the default, 300) logs the signal and exits that long after it,
// so a duplicate delivery is also logged; `ignore` logs it and keeps running,
// the way a worker with a handler that swallows it does.
//   worker       one unit of fan-out work: logs `start`, waits for the test to
//                create `release`, logs `end`
//   fan-out      the fake nested runner: `groups` x `perGroup` workers through
//                nested `runParallel` calls, exiting non-zero if any failed
//   echo         prints one line on stdout and one on stderr
//   exit         exits at once with the given code

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCommand, runParallel, type RunResult } from '../../lib/exec';
import { assertSignalablePid, parsePidText } from './signal-pid';

const FIXTURE = import.meta.path;

/** How long a fake waits for a stop that never comes before it gives up. */
const FAKE_LIFETIME_MS = 60_000;

/** The pids a fake child reports once its grandchild is running. */
export interface ReadyPids {
  readonly child: number;
  readonly grandchild: number;
}

/** How a fake reacts to SIGINT and SIGTERM: `linger:<ms>` or `ignore`. */
type StopBehaviour = `linger:${number}` | 'ignore';

/** What the fakes saw, one line per signal: `<role> <signal>`. */
export const SIGNALS_LOG = 'signals.log';

/** One line per worker transition: `<epoch ms> start|end <pid>`. */
export const WORKERS_LOG = 'workers.log';

/** Written by the grandchild once its signal handlers are installed; holds its pid. */
const GRANDCHILD_UP = 'grandchild-up';

/** Written by the `runner-announcing` role once its SIGTERM handling has told the guardian. */
export const STOP_ANNOUNCED_FILE = 'stop-announced';

/** Written by the `runner-announcing` role once the listener that writes {@link STOP_ANNOUNCED_FILE} exists. */
export const STOP_LISTENER_ARMED_FILE = 'stop-listener-armed';

/** The file whose existence lets the workers finish. */
export const RELEASE_FILE = 'release';

/** The lines the `echo` role prints, so a test can look for them in the output. */
export const ECHO_STDOUT = 'fake-child says hello on stdout';
export const ECHO_STDERR = 'fake-child says hello on stderr';

/**
 * The command line that runs one role of the fake process tree.
 *
 * @example
 * Bun.spawn(fixtureCommand('runner', dir));
 */
export function fixtureCommand(role: string, dir: string, ...args: string[]): string[] {
  return [process.execPath, FIXTURE, role, dir, ...args];
}

/**
 * The process group `pid` belongs to (POSIX only), read through `ps` because
 * neither Bun nor Node expose `getpgid`.
 *
 * @example
 * processGroupOf(process.pid); // the group the test runner itself is in
 */
export function processGroupOf(pid: number): number {
  const out = Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(pid)])
    .stdout.toString()
    .trim();
  const group = Number(out);
  if (!Number.isInteger(group) || group < 1) {
    throw new Error(`expected a process group for pid ${pid} | received: ${JSON.stringify(out)}`);
  }
  return group;
}

/**
 * The session `pid` belongs to, read through `ps` like {@link processGroupOf}.
 * Linux only: the `sid` column is procps'. The `ps` of macOS has no session id
 * column (its `sess` is a kernel pointer) and answers `sid` with its keyword list.
 *
 * @example
 * sessionOf(process.pid); // the session the test runner itself is in
 */
export function sessionOf(pid: number): number {
  const out = Bun.spawnSync(['ps', '-o', 'sid=', '-p', String(pid)])
    .stdout.toString()
    .trim();
  const session = Number(out);
  if (!Number.isInteger(session) || session < 1) {
    throw new Error(`expected a session for pid ${pid} | received: ${JSON.stringify(out)}`);
  }
  return session;
}

/**
 * The guardians a live runner started: its direct children running
 * `runner-guardian.ts`. Matching on the parent keeps this to processes the test
 * itself started, so it must be read while the runner is alive; a guardian that
 * outlives a killed runner is no longer anyone's child, so a test records its pid
 * first and tracks that.
 *
 * @example
 * const [guardian] = findGuardianPids(runner.pid);
 */
export function findGuardianPids(runnerPid: number): number[] {
  const table = Bun.spawnSync(['ps', '-ax', '-o', 'pid=,ppid=,command='])
    .stdout.toString()
    .split('\n');
  const pids: number[] = [];
  for (const row of table) {
    const [pid, ppid, ...command] = row.trim().split(/\s+/);
    if (Number(ppid) === runnerPid && command.join(' ').includes('runner-guardian.ts')) {
      pids.push(parsePidText(pid ?? ''));
    }
  }
  return pids;
}

/**
 * Polls until `done()` holds or `timeoutMs` passes, and reports whether it held.
 *
 * @example
 * const ready = await waitFor(() => existsSync(file), 5_000);
 */
export async function waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) return true;
    await Bun.sleep(25);
  }
  return done();
}

/** The pids the fake child wrote, or `undefined` before it is ready. */
export function readReadyPids(dir: string): ReadyPids | undefined {
  const file = join(dir, 'ready.json');
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ReadyPids;
  } catch {
    // Caught mid-write; the next poll sees the whole file.
    return undefined;
  }
}

/**
 * Kills a pid and ignores that it may already be gone (test cleanup only). A pid that is not
 * above 1 throws instead: it would signal the caller's own group or every process.
 */
export function forceKill(pid: number): void {
  assertSignalablePid(pid);
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone, which is the state the cleanup wants.
  }
}

/** The grandchild's own pid, once it wrote it (before `ready.json` exists). */
export function readGrandchildPid(dir: string): number | undefined {
  const file = join(dir, GRANDCHILD_UP);
  if (!existsSync(file)) return undefined;
  // The fake writes the file in two steps, so an empty read means "not yet", not pid 0.
  const raw = readFileSync(file, 'utf8');
  return raw === '' ? undefined : parsePidText(raw);
}

/** Every worker pid that logged a start, for cleanup after a failed test. */
export function readWorkerPids(dir: string): number[] {
  const file = join(dir, WORKERS_LOG);
  if (!existsSync(file)) return [];
  const pids: number[] = [];
  // Only whole lines count: the last piece after the final newline may be a line still being written.
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.pop();
  for (const line of lines) {
    const [, event, pid] = line.split(' ');
    if (event === 'start') pids.push(parsePidText(pid ?? ''));
  }
  return pids;
}

/** Kills a whole process group (POSIX only); a missing group is the wanted state. */
export function forceKillGroup(pid: number): void {
  assertSignalablePid(pid);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Not a group, or already empty.
  }
}

/** Hold one actual production CLI phase behind named Bun/bunx command fakes. */
async function runFakeProductionCommand(dir: string, phase: string, held: string): Promise<number> {
  appendFileSync(join(dir, 'production-phases.log'), `production:${phase}\n`);
  if (phase !== held) return 0;
  await runFakeChild(dir, 'linger:0', 'linger:0');
  return 0;
}

/**
 * Starts the fake child through `runCommand`, waits until it and its grandchild
 * can take a signal and the test creates `release`, then ends the process with
 * the child still live, the way an uncaught error or a stray `process.exit` would.
 */
async function runFakeExitingRunner(dir: string, extra: string[]): Promise<number> {
  void runCommand('fake-cargo', fixtureCommand('child', dir, ...extra));
  await waitFor(() => readReadyPids(dir) !== undefined, FAKE_LIFETIME_MS);
  await waitFor(() => existsSync(join(dir, RELEASE_FILE)), FAKE_LIFETIME_MS);
  return 0;
}

async function runFakeRunner(dir: string, childRole: string, extra: string[]): Promise<number> {
  const interactive = childRole === 'interactive';
  const role = interactive ? 'child' : childRole;
  const result = await runCommand('fake-cargo', fixtureCommand(role, dir, ...extra), {
    stdin: interactive ? 'inherit' : 'ignore',
  });
  return result.exitCode;
}

/**
 * The runner of {@link runFakeRunner}, plus a marker written once the supervisor
 * has finished handling a SIGTERM. The supervisor's handler signals the children
 * and tells its guardian (`stopping`) synchronously, before it first yields, and
 * Node-style emitters call listeners in registration order. A listener added
 * after the supervisor's therefore runs only after the guardian was told, so the
 * marker is a happens-after fact a test can wait for instead of guessing a delay.
 */
async function runFakeAnnouncingRunner(dir: string): Promise<number> {
  const running = runFakeRunner(dir, 'child', ['ignore', 'ignore']);
  // The supervisor installs its handlers when it adopts the child it just spawned.
  await waitFor(() => process.listenerCount('SIGTERM') > 0, FAKE_LIFETIME_MS);
  process.on('SIGTERM', () => writeFileSync(join(dir, STOP_ANNOUNCED_FILE), 'announced'));
  // A SIGTERM sent before the listener exists would leave no marker; the test waits for this one.
  writeFileSync(join(dir, STOP_LISTENER_ARMED_FILE), 'armed');
  return running;
}

/**
 * The command that starts the grandchild. On Windows it goes through a `.cmd`
 * shim, as `bunx`, `turbo` and `tsc` do: Bun hands back cmd.exe's pid, and the
 * real worker is cmd.exe's child, a link that Bun's own job object lets break
 * away from the runner's tree.
 */
function grandchildLaunch(dir: string, stop: StopBehaviour): string[] {
  const command = fixtureCommand('grandchild', dir, stop);
  if (process.platform !== 'win32') return command;

  const shim = join(dir, 'grandchild.cmd');
  const quoted = command.map((part) => `"${part}"`).join(' ');
  writeFileSync(shim, `@echo off\r\n${quoted}\r\n`);
  return [shim];
}

async function runFakeChild(
  dir: string,
  childStop: StopBehaviour,
  grandchildStop: StopBehaviour
): Promise<void> {
  recordSignals('child', dir, childStop);
  Bun.spawn(grandchildLaunch(dir, grandchildStop), {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  // Ready means both can take a signal: before its handlers exist a process
  // just dies of one, which would make the delivery counts depend on startup.
  // The grandchild reports its own pid, because the one spawn returns may be
  // a shim's.
  const up = join(dir, GRANDCHILD_UP);
  await waitFor(() => existsSync(up) && readFileSync(up, 'utf8') !== '', FAKE_LIFETIME_MS);
  const ready: ReadyPids = {
    child: process.pid,
    grandchild: Number(readFileSync(up, 'utf8')),
  };
  writeFileSync(join(dir, 'ready.json'), JSON.stringify(ready));
  await Bun.sleep(FAKE_LIFETIME_MS);
}

/** Logs a received signal, then reacts as `stop` says. */
function recordSignals(role: string, dir: string, stop: StopBehaviour): void {
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.on(name, () => {
      appendFileSync(join(dir, SIGNALS_LOG), `${role} ${name}\n`);
      if (stop === 'ignore') return;
      setTimeout(() => process.exit(0), Number(stop.slice('linger:'.length)));
    });
  }
}

function stopBehaviour(raw: string | undefined): StopBehaviour {
  return raw === 'ignore' || raw?.startsWith('linger:') ? (raw as StopBehaviour) : 'linger:300';
}

async function runFakeWorker(dir: string): Promise<void> {
  appendFileSync(join(dir, WORKERS_LOG), `${Date.now()} start ${process.pid}\n`);
  await waitFor(() => existsSync(join(dir, RELEASE_FILE)), FAKE_LIFETIME_MS);
  appendFileSync(join(dir, WORKERS_LOG), `${Date.now()} end ${process.pid}\n`);
}

/** One nested group: `perGroup` workers through their own `runParallel`. */
async function runWorkerGroup(dir: string, perGroup: number): Promise<RunResult> {
  const workers = Array.from(
    { length: perGroup },
    (_, index) => () => runCommand(`worker-${index}`, fixtureCommand('worker', dir))
  );
  const results = await runParallel(workers);
  const failed = results.find((result) => result.exitCode !== 0);
  return { label: 'group', exitCode: failed?.exitCode ?? 0, duration: 0 };
}

async function runFakeFanOut(dir: string, groups: number, perGroup: number): Promise<number> {
  const results = await runParallel(
    Array.from({ length: groups }, () => () => runWorkerGroup(dir, perGroup))
  );
  return results.some((result) => result.exitCode !== 0) ? 1 : 0;
}

if (import.meta.main) {
  const [role, dir = '', ...rest] = process.argv.slice(2);
  const numbers = rest.map(Number);
  if (role === 'runner') process.exit(await runFakeRunner(dir, rest[0] ?? 'child', rest.slice(1)));
  if (role === 'runner-announcing') process.exit(await runFakeAnnouncingRunner(dir));
  if (role === 'runner-exit') process.exit(await runFakeExitingRunner(dir, rest));
  if (role === 'production-command') {
    process.exit(await runFakeProductionCommand(dir, rest[0] ?? '', rest[1] ?? ''));
  }
  if (role === 'child') await runFakeChild(dir, stopBehaviour(rest[0]), stopBehaviour(rest[1]));
  if (role === 'grandchild') {
    recordSignals('grandchild', dir, stopBehaviour(rest[0]));
    writeFileSync(join(dir, GRANDCHILD_UP), String(process.pid));
    await Bun.sleep(FAKE_LIFETIME_MS);
  }
  if (role === 'worker') await runFakeWorker(dir);
  if (role === 'fan-out') process.exit(await runFakeFanOut(dir, numbers[0] ?? 1, numbers[1] ?? 1));
  if (role === 'echo') {
    console.log(ECHO_STDOUT);
    console.error(ECHO_STDERR);
  }
  if (role === 'exit') process.exit(numbers[0] ?? 0);
}
