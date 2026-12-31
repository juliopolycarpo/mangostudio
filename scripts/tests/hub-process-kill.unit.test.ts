import { describe, expect, test } from 'bun:test';

import { killHubGroup } from '../lib/hub-process';

describe.skipIf(process.platform === 'win32')('killHubGroup', () => {
  test('ends the hub and what it started', async () => {
    const hub = Bun.spawn(['/bin/sh', '-c', 'sleep 30 & echo $!; wait'], {
      detached: true,
      stdout: 'pipe',
    });
    const reader = hub.stdout.getReader();
    const { value } = await reader.read();
    const childPid = Number(new TextDecoder().decode(value));
    expect(childPid, 'expected the pid of the process the hub started').toBeGreaterThan(1);

    await killHubGroup(hub);

    expect(hub.signalCode).toBe('SIGKILL');
    // The pipe ends only when the child that also holds it is gone.
    expect((await reader.read()).done).toBe(true);
  });

  test('gives up on a hub whose exit is never reported', async () => {
    const hub = Bun.spawn(['/bin/sh', '-c', 'exec sleep 30'], { detached: true });
    const unreported = { pid: hub.pid, exited: new Promise(() => undefined) };

    const outcome = await Promise.race([
      killHubGroup(unreported, 20).then(() => 'gave up'),
      Bun.sleep(3_000).then(() => 'still waiting'),
    ]);

    expect(outcome).toBe('gave up');
    await hub.exited;
  });
});
