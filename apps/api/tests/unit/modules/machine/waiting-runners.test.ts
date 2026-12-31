/** Runs the query for waiting runners against real processes; only Task Scheduler is stubbed. */

import { describe, expect, it } from 'bun:test';

import { powershellArgv } from '@mangostudio/shared/machine/service';

import { renderWaitingRunnersScript } from '../../../../src/modules/machine/application/windows-hub-service';

/** Pids of the runners that wait, among those whose command line holds `marker`. */
async function waitingRunners(marker: string, startAllowanceSeconds: number): Promise<number[]> {
  const stub = `function Get-ScheduledTask { [pscustomobject]@{ Actions = @([pscustomobject]@{ Arguments = '${marker}' }) } }`;
  const query = Bun.spawn(
    powershellArgv(`${stub}\n${renderWaitingRunnersScript(startAllowanceSeconds)}`),
    { stdout: 'pipe', stderr: 'pipe' }
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(query.stdout).text(),
    new Response(query.stderr).text(),
    query.exited,
  ]);
  if (exitCode !== 0) throw new Error(`expected exit 0 | received: ${exitCode} ${stderr}`);
  return (stdout.match(/\d+/g) ?? []).map(Number);
}

describe.skipIf(process.platform !== 'win32')('renderWaitingRunnersScript', () => {
  // Both runners end by themselves, so a failed test leaves nothing behind for long.
  it.each([
    ['has nothing under it', 'Start-Sleep -Seconds 41', 0, true],
    ['runs a hub', '& ping.exe -n 42 127.0.0.1 | Out-Null', 0, false],
    ['has only just started', 'Start-Sleep -Seconds 43', 600, false],
  ] as const)(
    'judges a runner that %s',
    async (_case, command, startAllowanceSeconds, waits) => {
      const runner = Bun.spawn(
        ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command],
        { stdout: 'ignore', stderr: 'ignore' }
      );
      try {
        const expected = waits ? [runner.pid] : [];
        const deadline = Date.now() + 25_000;
        let found: number[];
        // A runner that has not launched its hub yet looks like one that waits.
        do found = await waitingRunners(command, startAllowanceSeconds);
        while (!Bun.deepEquals(found, expected) && Date.now() < deadline);
        expect(found).toEqual(expected);
      } finally {
        // With its child: a `ping.exe` left behind would outlive the test.
        await Bun.spawn(['taskkill.exe', '/PID', String(runner.pid), '/T', '/F'], {
          stdout: 'ignore',
          stderr: 'ignore',
        }).exited;
        await runner.exited;
      }
    },
    60_000
  );
});
