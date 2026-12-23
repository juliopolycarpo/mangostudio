/**
 * Cancelling the integration lane mid-run, through the real stack: a root runner
 * (`runCommand`, which owns process groups and exits 128 + signal) starts the
 * worker runner's real `main`, whose workers are stand-ins for `bun test` that
 * hang and keep a child of their own. The root runner is signalled; nothing may
 * survive it.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT_DIR } from '../lib/config';
import { CANCEL_GRACE_MS } from '../lib/process-tree';
import { fixtureChildEnvironment } from './support/child-supervision';
import { FAKE_LANE_MAIN } from './support/fake-lane-main';
import { FAKE_ROOT_RUNNER } from './support/fake-root-runner';
import { isAlive } from './support/process-liveness';
import { forceKill } from './support/process-tree';
import { useScratchDirs } from './support/scratch-dirs';
import { readPidFile } from './support/signal-pid';

const API_DIR = join(ROOT_DIR, 'apps', 'api');
const pidsToReap: number[] = [];

afterEach(() => {
  for (const pid of pidsToReap.splice(0)) forceKill(pid);
});

// After the hook that kills the leftover processes: hooks of one scope run in registration order.
const makeScratchDir = useScratchDirs();

async function until(ready: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return true;
    await Bun.sleep(25);
  }
  return ready();
}

/**
 * Safety net, NOT the fix: a future teardown regression should fail fast and
 * loud here instead of hanging silently to bun test's 15000ms outer timeout.
 * The real cancellation teardown is bounded in scripts/lib/test-worker-process.ts
 * (the post-SIGKILL exit-wait abandon); this only trips when that stops working.
 */
const TEARDOWN_DEADLINE_MS = 8_000;
async function beforeTeardownDeadline<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tripwire = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`teardown stalled: ${what} within ${TEARDOWN_DEADLINE_MS}ms`)),
      TEARDOWN_DEADLINE_MS
    );
  });
  try {
    return await Promise.race([work, tripwire]);
  } finally {
    clearTimeout(timer);
  }
}

/** Starts `command` with the fake lane environment: three hanging workers, each with a child. */
function startLane(
  command: readonly string[],
  mode: 'hang-tree' | 'hang-session-pipes' = 'hang-tree',
  ambient: NodeJS.ProcessEnv = process.env
) {
  const dir = makeScratchDir('mangostudio-cancel-');
  mkdirSync(join(dir, 'pids'));
  // The lane's scratch directory lives in this one: a lane killed with SIGKILL
  // cannot remove its own, and `dir` is removed after the test.
  const laneTmp = join(dir, 'tmp');
  mkdirSync(laneTmp);
  const child = Bun.spawn({
    cmd: [...command],
    cwd: API_DIR,
    env: {
      ...ambient,
      TMPDIR: laneTmp,
      TMP: laneTmp,
      TEMP: laneTmp,
      MANGO_TEST_WORKERS: '3',
      MANGOSTUDIO_FAKE_WORKER_MODES: JSON.stringify({
        1: mode,
        2: mode,
        3: mode,
      }),
      MANGOSTUDIO_FAKE_PID_DIR: join(dir, 'pids'),
      MANGOSTUDIO_FAKE_MERGED_PATH: join(dir, 'merged.xml'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  pidsToReap.push(child.pid);
  // `.tmp` names are a fake's staging files (see writePidFileAtomically), not pid files yet.
  const pidFiles = () =>
    readdirSync(join(dir, 'pids'))
      .filter((name) => !name.endsWith('.tmp'))
      .sort();
  const pids = (): number[] => pidFiles().map((name) => readPidFile(join(dir, 'pids', name)));
  return { child, pids, pidFiles };
}

describe.skipIf(process.platform === 'win32')('cancelling the integration lane mid-run', () => {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    it(`leaves nothing running when the root runner gets ${signal}`, async () => {
      const lane = startLane([
        process.execPath,
        FAKE_ROOT_RUNNER,
        process.execPath,
        FAKE_LANE_MAIN,
      ]);
      const up = await until(() => lane.pidFiles().length === 6, 30_000);
      const pids = lane.pids();
      pidsToReap.push(...pids);
      expect(
        up,
        `expected 3 workers and 3 children running | received files: ${lane.pidFiles()}`
      ).toBe(true);
      expect(
        pids.filter((pid) => isAlive(pid)),
        'expected every worker and child alive before the cancel'
      ).toHaveLength(6);

      lane.child.kill(signal);
      const exitCode = await lane.child.exited;

      const expected = signal === 'SIGTERM' ? 143 : 130;
      expect(exitCode, `expected the root runner to exit 128 + ${signal}: ${expected}`).toBe(
        expected
      );
      const survivors = pids.filter((pid) => isAlive(pid));
      expect(
        survivors,
        `expected live descendants: 0 | received: ${survivors.length} (pids ${survivors})`
      ).toEqual([]);
    });
  }

  it('leaves nothing running when the worker runner itself gets SIGTERM', async () => {
    const lane = startLane([process.execPath, FAKE_LANE_MAIN]);
    const up = await until(() => lane.pidFiles().length === 6, 30_000);
    const pids = lane.pids();
    pidsToReap.push(...pids);
    expect(
      up,
      `expected 3 workers and 3 children running | received files: ${lane.pidFiles()}`
    ).toBe(true);
    expect(
      pids.filter((pid) => isAlive(pid)),
      'expected every worker and child alive before the cancel'
    ).toHaveLength(6);

    lane.child.kill('SIGTERM');
    const exitCode = await lane.child.exited;

    expect(exitCode).toBe(143);
    const survivors = pids.filter((pid) => isAlive(pid));
    expect(
      survivors,
      `expected live descendants: 0 | received: ${survivors.length} (pids ${survivors})`
    ).toEqual([]);
  });
});

// SIGKILL cannot be handled, so the lane forwards nothing: its guardian
// (scripts/lib/runner-guardian.ts) is what stops the workers.
describe.skipIf(process.platform === 'win32')('killing the worker runner with SIGKILL', () => {
  it(
    'stops every worker and the child each one started',
    async () => {
      // The lane as Turbo starts it, without the `--no-orphans` policy this test
      // file runs under: with it Bun ends the guardian together with the lane.
      const lane = startLane(
        [process.execPath, FAKE_LANE_MAIN],
        'hang-tree',
        fixtureChildEnvironment()
      );
      const up = await until(() => lane.pidFiles().length === 6, 30_000);
      const pids = lane.pids();
      pidsToReap.push(...pids);
      expect(
        up,
        `expected 3 workers and 3 children running | received files: ${lane.pidFiles()}`
      ).toBe(true);

      lane.child.kill('SIGKILL');
      await lane.child.exited;

      // SIGTERM, the guardian's grace, then SIGKILL for whatever ignored it.
      await until(() => pids.every((pid) => !isAlive(pid)), CANCEL_GRACE_MS + 3_000);
      const survivors = pids.filter((pid) => isAlive(pid));
      expect(
        survivors,
        `(worker guardian): expected live descendants: 0 | received: ${survivors.length} (pids ${survivors})`
      ).toEqual([]);
    },
    CANCEL_GRACE_MS + 40_000
  );
});

describe.skipIf(process.platform !== 'linux')(
  'cancellation with detached children holding worker pipes',
  () => {
    it('reaps SIGTERM-resistant leaders and token children before the outer deadline', async () => {
      const lane = startLane(
        [process.execPath, FAKE_ROOT_RUNNER, process.execPath, FAKE_LANE_MAIN],
        'hang-session-pipes'
      );
      const up = await until(() => lane.pidFiles().length === 6, 30_000);
      const pids = lane.pids();
      pidsToReap.push(...pids);
      expect(up, 'expected 3 resistant workers and 3 detached children ready').toBe(true);
      expect(
        pids.filter((pid) => isAlive(pid)),
        'expected every worker and detached child live before cancellation'
      ).toHaveLength(6);
      const began = performance.now();
      lane.child.kill('SIGTERM');
      expect(
        await beforeTeardownDeadline(lane.child.exited, 'worker lane did not settle'),
        'expected root cancellation exit 143'
      ).toBe(143);
      const survivors = pids.filter((pid) => isAlive(pid));
      expect(
        survivors,
        `expected live descendants: 0 | received: ${survivors.length} (pids ${survivors})`
      ).toEqual([]);
      expect(
        performance.now() - began,
        'expected worker cancellation before outer 5000ms deadline'
      ).toBeLessThan(4500);
    });
  }
);
