#!/usr/bin/env bun

/**
 * Runs a built hub as a real service and drives it: install, both restarts, a crash, stop,
 * start and uninstall. The unit tests fake the supervisor, so only this sees what launchd and Task
 * Scheduler do with a running hub.
 *
 * It installs a service for the current user and writes to `~/.mango`, so it runs on a hosted
 * runner only.
 *
 * Environment variables:
 *   PLATFORM - Target platform (for example darwin-arm64), staged in `.mango/out`. Required.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { captureCommand } from '../lib/exec';
import { filterBinaryTargets } from '../lib/release-targets';

const PORT = 13_002;
const ORIGIN = `http://localhost:${PORT}`;
const HOME = join(homedir(), '.mango');
/** The longest a hub takes to come up: a stop, launchd's 30 s throttle, a start. */
const HUB_WAIT_MS = 90_000;

/** Why the smoke must not run here, or null. // Usage: serviceSmokeRefusal(process.env) */
export function serviceSmokeRefusal(env: NodeJS.ProcessEnv): string | null {
  if (env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted') return null;
  return 'Service smoke: expected a GitHub-hosted runner, since it installs a real service for this user.';
}

/** A file's text, or null while there is none: a leaving hub removes its state at any moment. */
function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The pid the hub recorded. Nothing else of the file is read out: it holds the control token. */
function recordedPid(): number | null {
  const state = readIfPresent(join(HOME, 'run', 'server.json'));
  return state === null ? null : (JSON.parse(state) as { pid: number }).pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(
  expected: string,
  holds: () => Promise<boolean> | boolean
): Promise<void> {
  const deadline = Date.now() + HUB_WAIT_MS;
  while (!(await holds())) {
    if (Date.now() > deadline) {
      throw new Error(
        `Service smoke: expected ${expected} within ${HUB_WAIT_MS / 1000} s | received: recorded pid ${recordedPid()}`
      );
    }
    await Bun.sleep(250);
  }
}

/** Waits until a hub other than `previous` serves, and `previous` is gone. Returns its pid. */
async function nextHub(previous: number | null): Promise<number> {
  const old = previous === null ? 'no other hub' : `hub ${previous} gone`;
  await eventually(`a healthy new hub and ${old}`, async () => {
    const pid = recordedPid();
    if (pid === null || pid === previous || !isAlive(pid)) return false;
    if (previous !== null && isAlive(previous)) return false;
    return await fetch(`${ORIGIN}/api/health`).then(
      (response) => response.ok,
      () => false
    );
  });
  return recordedPid() as number;
}

async function restartFromPage(): Promise<void> {
  const post = (path: string, body: unknown, cookie = ''): Promise<Response> =>
    fetch(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
      body: JSON.stringify(body),
    });
  const signUp = await post('/api/auth/sign-up/email', {
    name: 'Service smoke',
    email: 'smoke@example.com',
    password: crypto.randomUUID(),
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0])
    .join('; ');
  const restart = await post('/api/machine/restart', {}, cookie);
  if (!restart.ok) {
    throw new Error(
      `Service smoke: expected the page's restart to be accepted | received: sign-up ${signUp.status}, restart ${restart.status} ${await restart.text()}`
    );
  }
}

async function smokeService(hub: string): Promise<void> {
  const run = async (...args: string[]): Promise<void> => {
    const from = Date.now();
    const result = await captureCommand([hub, ...args]);
    const took = `${((Date.now() - from) / 1000).toFixed(1)} s`;
    if (result.exitCode !== 0) {
      throw new Error(
        `Service smoke: expected "${args.join(' ')}" to exit 0 | received: ${result.exitCode} after ${took}\n${result.stdout}${result.stderr}`
      );
    }
    console.log(`  ✅ ${args.join(' ')} (${took})`);
  };

  mkdirSync(HOME, { recursive: true });
  writeFileSync(join(HOME, '.env'), `BETTER_AUTH_SECRET=${crypto.randomUUID()}\n`);
  try {
    await run('service', 'install', `localhost:${PORT}`);
    const installed = await nextHub(null);
    await run('restart');
    let current = await nextHub(installed);
    // The page refuses to restart a hub that a Scheduled Task runs.
    if (process.platform !== 'win32') {
      await restartFromPage();
      current = await nextHub(current);
      console.log('  ✅ restart from the page');
    }
    process.kill(current, 'SIGKILL');
    current = await nextHub(current);
    console.log('  ✅ started again after a crash');
    await run('service', 'stop');
    await eventually(`hub ${current} stopped`, () => !isAlive(current));
    // A hub that was killed instead of asked leaves its record behind.
    if (recordedPid() !== null) {
      throw new Error(
        `Service smoke: expected hub ${current} to shut down and remove its record | received: recorded pid ${recordedPid()}`
      );
    }
    // A hub that is still starting is on no record yet, and must not come up after the stop.
    await run('service', 'start');
    await Bun.sleep(300);
    await run('service', 'stop');
    await Bun.sleep(10_000);
    // Windows 11 kills the starting hub, whose record then stays behind.
    const left = recordedPid();
    if (left !== null && isAlive(left)) {
      throw new Error(
        `Service smoke: expected no hub 10 s after a stop during its start | received: live pid ${left}`
      );
    }
    console.log('  ✅ stop during the start');
    await run('service', 'start');
    const started = await nextHub(null);
    await run('service', 'install', `localhost:${PORT}`);
    const reinstalled = await nextHub(started);
    await run('service', 'uninstall');
    await eventually(`hub ${reinstalled} stopped`, () => !isAlive(reinstalled));
  } catch (error) {
    console.error(
      readIfPresent(join(HOME, 'logs', 'service.log'))?.slice(-8000) ?? 'no service log'
    );
    await captureCommand([hub, 'service', 'uninstall']);
    throw error;
  }
}

if (import.meta.main) {
  const refusal = serviceSmokeRefusal(process.env);
  if (refusal) throw new Error(refusal);
  const [target, ...others] = filterBinaryTargets(process.env.PLATFORM);
  if (!target || others.length > 0) {
    throw new Error(
      `Service smoke: expected PLATFORM to name a target | received: ${process.env.PLATFORM}`
    );
  }
  await smokeService(join(ROOT_DIR, '.mango', 'out', target.arch, target.name));
}
