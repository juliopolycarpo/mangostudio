import { describe, expect, test } from 'bun:test';

import {
  findLoadWindows,
  type LiveProcess,
  type LoadSample,
  parseSampleLine,
  renderReport,
  samplerScript,
  startCommand,
  stopSampler,
} from '../lib/windows-load-sampler';
import { readText } from './support/read-text';
import { extractJobBlock } from './support/workflow-blocks';

const T0 = Date.parse('2026-11-28T12:00:00.000Z');

/** A log line `second` seconds after T0, as the PowerShell loop writes it. */
function logLine(second: number, cpu = 20, diskBusy = 5, availableMb = 4096): string {
  const at = new Date(T0 + second * 1000).toISOString();
  return `${at} cpu=${cpu.toFixed(1)} availMB=${availableMb} disk[C:]=1.0%,queue=0 disk[D:]=${diskBusy.toFixed(1)}%,queue=2 top=bun:10.0;pwsh:3.1`;
}

function sample(second: number, cpu?: number, diskBusy?: number, availableMb?: number): LoadSample {
  const parsed = parseSampleLine(logLine(second, cpu, diskBusy, availableMb));
  if (!parsed) throw new Error(`expected a parsable fixture line | received: ${second}`);
  return parsed;
}

describe('parseSampleLine', () => {
  test('reads the numbers and keeps the line, with the busiest drive as disk busy', () => {
    expect(parseSampleLine(logLine(5, 93.4, 61.5, 2048))).toEqual({
      atMs: T0 + 5000,
      cpu: 93.4,
      availableMb: 2048,
      diskBusy: 61.5,
      line: logLine(5, 93.4, 61.5, 2048),
    });
  });

  test('a line with no disks and no processes still parses', () => {
    expect(parseSampleLine('2026-11-28T12:00:05.000Z cpu=3.0 availMB=4096  top=-')?.diskBusy).toBe(
      0
    );
  });

  test('comments, blanks and a line cut off by a kill are not samples', () => {
    for (const line of [
      '# sampler stopped: x',
      '',
      logLine(5).slice(0, 30),
      'bad cpu=1.0 availMB=1 top=-',
    ]) {
      expect(parseSampleLine(line), JSON.stringify(line)).toBeUndefined();
    }
  });
});

describe('findLoadWindows', () => {
  test('reports CPU at 90% or more held for two samples (10 s) and ignores a single one', () => {
    const windows = findLoadWindows([
      sample(5, 95),
      sample(10, 20),
      sample(15, 91),
      sample(20, 99),
      sample(25, 30),
    ]);
    expect(windows.map((w) => [w.kind, w.peak, w.samples.length])).toEqual([['cpu', 99, 2]]);
    expect([windows[0]?.startMs, windows[0]?.endMs]).toEqual([T0 + 10_000, T0 + 20_000]);
  });

  test('reports a busy disk on either drive with its own peak', () => {
    const windows = findLoadWindows([sample(5, 20, 95), sample(10, 20, 100), sample(15, 20, 20)]);
    expect(windows.map((w) => [w.kind, w.peak])).toEqual([['disk', 100]]);
  });

  test('reports a gap in the samples as a stall, the shape of a paused host', () => {
    const windows = findLoadWindows([sample(5), sample(10), sample(47), sample(52)]);
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({ kind: 'stall', peak: 37_000 });
    expect(windows[0]?.samples.map((s) => s.atMs)).toEqual([T0 + 10_000, T0 + 47_000]);
  });

  test('a stall splits a busy run instead of joining the two sides', () => {
    expect(findLoadWindows([sample(5, 99), sample(60, 99)]).map((w) => w.kind)).toEqual(['stall']);
  });

  test('a quiet log has no windows', () => {
    expect(findLoadWindows([sample(5), sample(10), sample(15)])).toEqual([]);
    expect(findLoadWindows([])).toEqual([]);
  });
});

describe('renderReport', () => {
  test('says so when nothing was recorded', () => {
    expect(renderReport([], [])).toEqual(['[windows-load] no samples were recorded']);
  });

  test('summarises the log and prints each window with its sample lines', () => {
    const samples = [sample(5, 20, 5, 3000), sample(10, 97, 5, 900), sample(15, 98), sample(20)];
    const lines = renderReport(samples, findLoadWindows(samples));
    expect(lines[0]).toBe(
      '[windows-load] 4 samples, 12:00:05 to 12:00:20 UTC; peak cpu 98%, lowest available memory 900 MB, peak disk busy 5%; 1 window(s) over a threshold'
    );
    expect(lines[1]).toBe('[windows-load] 12:00:05 to 12:00:15 UTC: cpu busy, peak 98%');
    expect(lines.slice(2)).toEqual([
      `[windows-load]   ${logLine(10, 97, 5, 900)}`,
      `[windows-load]   ${logLine(15, 98)}`,
    ]);
  });

  test('names a stall by its length', () => {
    const samples = [sample(5), sample(50)];
    expect(renderReport(samples, findLoadWindows(samples))[1]).toBe(
      '[windows-load] 12:00:05 to 12:00:50 UTC: no sample for 45.0 s (the host paused, or the sampler was starved)'
    );
  });

  test('cuts a long report at 60 lines and says how many are left in the artifact', () => {
    const samples = Array.from({ length: 80 }, (_, i) => sample(5 + i * 5, 99));
    const lines = renderReport(samples, findLoadWindows(samples));
    expect(lines).toHaveLength(61);
    expect(lines.at(-1)).toBe('[windows-load] 22 more line(s) are in the artifact');
  });
});

describe('the sampler script and its launcher', () => {
  test('reads the language-independent classes, filters the drives and writes the finished line', () => {
    const script = samplerScript("D:\\a\\it's\\samples.log", ['C:', 'D:']);
    expect(script).toContain(`-Filter "Name = 'C:' OR Name = 'D:'"`);
    expect(script).toContain("$log = 'D:\\a\\it''s\\samples.log'");
    expect(script).toContain('CurrentDiskQueueLength');
    expect(script).toContain('InvariantCulture');
    expect(script).toContain('[IO.File]::AppendAllText($log, $line');
    // Get-Counter paths are translated on a non-English Windows.
    expect(script).not.toContain('Get-Counter');
  });

  test('names the busiest service host by its services, without assigning the automatic $host', () => {
    const script = samplerScript('D:\\samples.log', ['C:']);
    expect(script).toContain(
      'Get-CimInstance Win32_Service -Filter "ProcessId = $($busiestHost.id)"'
    );
    expect(script).toContain("'svchost(' + $servicesOf[$busiestHost.id] + ')'");
    // PowerShell refuses an assignment to $host: the loop would stop on its first busy sample.
    expect(script).not.toMatch(/\$host\s*=/);
  });

  test('a line whose top process carries service names still parses', () => {
    const line =
      '2026-11-28T18:54:50.952Z cpu=22.0 availMB=12528 disk[C:]=547.0%,queue=4 top=svchost(wuauserv+UsoSvc):20.6;bun:1.9';
    expect(parseSampleLine(line)).toMatchObject({ cpu: 22, diskBusy: 547, line });
  });

  test('the launcher passes the script encoded and prints the pid and start ticks', () => {
    const command = startCommand('Write-Output 1');
    const encoded = /'-EncodedCommand','([^']+)'/.exec(command)?.[1] ?? '';
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe('Write-Output 1');
    expect(command).toContain('Start-Process -FilePath powershell.exe');
    expect(command).toContain('$p.StartTime.ToUniversalTime().Ticks');
  });
});

describe('stopSampler', () => {
  const record = { pid: 4242, startTicks: '639000000000000000' };

  /** Named fake of the process table: answers for pid 4242 only, and records every kill. */
  class FakeProcessTable {
    readonly killed: number[] = [];
    constructor(private readonly live: LiveProcess | undefined) {}
    lookup = (pid: number): LiveProcess | undefined => (pid === record.pid ? this.live : undefined);
    kill = (pid: number): void => {
      this.killed.push(pid);
    };
  }

  test('kills the process that start launched', () => {
    const table = new FakeProcessTable({ name: 'powershell', startTicks: record.startTicks });
    expect(stopSampler(record, table.lookup, table.kill)).toBe(
      '[windows-load] stopped sampler pid 4242'
    );
    expect(table.killed).toEqual([4242]);
  });

  test('does not kill an unrelated process that reused the pid', () => {
    const reused = new FakeProcessTable({ name: 'powershell', startTicks: '639000000099999999' });
    expect(stopSampler(record, reused.lookup, reused.kill)).toBe(
      '[windows-load] pid 4242 now belongs to powershell started 639000000099999999, not the sampler (started 639000000000000000); not killed'
    );
    expect(reused.killed).toEqual([]);
  });

  test('does not kill a process of another image even with a matching start time', () => {
    const other = new FakeProcessTable({ name: 'node', startTicks: record.startTicks });
    expect(stopSampler(record, other.lookup, other.kill)).toContain('now belongs to node');
    expect(other.killed).toEqual([]);
  });

  test('reports a sampler that already exited and kills nothing', () => {
    const gone = new FakeProcessTable(undefined);
    expect(stopSampler(record, gone.lookup, gone.kill)).toBe(
      '[windows-load] sampler pid 4242 had already exited'
    );
    expect(gone.killed).toEqual([]);
  });
});

const QUIET_WINDOWS_USES = '.github/actions/quiet-windows';

describe('the quiet-windows action', () => {
  const action = readText('.github/actions/quiet-windows/action.yml');
  const steps = action.split(/^ {4}- /m).slice(1);

  test('has one step, which runs on Windows only and can never fail the job', () => {
    expect(steps, 'steps of the action').toHaveLength(1);
    const [step] = steps;
    expect(step).toMatch(/^ {6}if: \$\{\{ runner\.os == 'Windows' \}\}$/m);
    expect(step).toContain('continue-on-error: true');
    // Windows PowerShell, which every hosted image has before any setup step runs.
    expect(step).toContain('shell: powershell');
    expect(step).toMatch(/^ {8}exit 0$/m);
  });

  test('stops the storage service, the Defender scans and updates, and Windows Update', () => {
    for (const command of [
      'Stop-Service -Name StorSvc -Force',
      'Set-MpPreference -DisableRealtimeMonitoring $true',
      'Disable-ScheduledTask',
      'Set-MpPreference -SignatureScheduleDay 8',
      "foreach ($service in 'wuauserv', 'UsoSvc')",
    ]) {
      expect(action, `expected the action to run ${command}`).toContain(command);
    }
  });

  // Each of these jobs has a recorded Windows timeout the saturation explains; the step is
  // bounded at the call site because a composite step cannot carry its own timeout.
  test.each([
    [
      '.github/workflows/windows-pr-tests.yml',
      'windows-tests',
      'run: bun scripts/ci/windows-pr-lanes.ts',
    ],
    ['.github/workflows/cargo-shim.yml', 'real-binary-qualification', 'rust-lanes.ts qualify'],
    ['.github/workflows/native-bun-qualification.yml', 'qualify', 'native-bun-qualification.ts'],
  ])('%s job %s calls it, bounded, before its tests', (file, jobName, testsNeedle) => {
    const job = extractJobBlock(readText(file), jobName);
    const calls = job.split(/^ {6}- /m).filter((step) => step.includes(QUIET_WINDOWS_USES));
    expect(calls, `steps of ${jobName} using ${QUIET_WINDOWS_USES}`).toHaveLength(1);
    expect(calls[0]).toMatch(/^ {8}timeout-minutes: 2$/m);
    expect(job.indexOf(QUIET_WINDOWS_USES)).toBeLessThan(job.indexOf(testsNeedle));
  });
});

describe('Windows PR test workflow', () => {
  const workflow = readText('.github/workflows/windows-pr-tests.yml');
  const steps = workflow.split(/^ {6}- /m);
  const stepWith = (needle: string): string => {
    const step = steps.find((candidate) => candidate.includes(needle));
    if (!step) throw new Error(`expected a step containing ${needle} | received none`);
    return step;
  };

  test('starts the sampler after the cold-start probe and before the lanes, stops it after, in one job', () => {
    const start = workflow.indexOf('windows-load-sampler.ts start');
    expect(start).toBeGreaterThan(workflow.indexOf('windows-cold-start.ts'));
    const lanes = workflow.indexOf('run: bun scripts/ci/windows-pr-lanes.ts');
    expect(lanes, 'expected a step running scripts/ci/windows-pr-lanes.ts').toBeGreaterThan(-1);
    expect(start).toBeLessThan(lanes);
    expect(workflow.indexOf('windows-load-sampler.ts stop')).toBeGreaterThan(lanes);
    const jobs = workflow.split('\njobs:\n')[1] ?? '';
    expect(jobs.match(/^ {2}[\w-]+:\s*$/gm), 'job keys').toEqual(['  windows-tests:']);
  });

  test('background services are stopped after the probe and before the sampler', () => {
    // The `uses:` line: the path filter at the top of the workflow names the action too.
    const at = workflow.indexOf(`uses: $/${QUIET_WINDOWS_USES}`);
    expect(at, `expected a step using ${QUIET_WINDOWS_USES} | received none`).toBeGreaterThan(-1);
    // After the probe, whose first-start timings must not depend on it; before the sampler, so
    // the samples show the lanes without the services.
    expect(at).toBeGreaterThan(workflow.indexOf('windows-cold-start.ts'));
    expect(at).toBeLessThan(workflow.indexOf('windows-load-sampler.ts start'));
  });

  test('every sampler step is advisory, and the stop and upload steps run after a failure', () => {
    const start = stepWith('windows-load-sampler.ts start');
    const stop = stepWith('windows-load-sampler.ts stop');
    const upload = stepWith('actions/upload-artifact@');
    for (const step of [start, stop, upload]) expect(step).toContain('continue-on-error: true');
    expect(stop).toMatch(/if: \$\{\{ always\(\) \}\}/);
    expect(upload).toMatch(/if: \$\{\{ always\(\) \}\}/);
  });

  test('the artifact is short-lived, pinned to a commit, and tolerates a missing log', () => {
    const upload = stepWith('actions/upload-artifact@');
    expect(upload).toMatch(/uses: actions\/upload-artifact@[0-9a-f]{40} # v/);
    expect(upload).toMatch(/retention-days: [1-7]\b/);
    expect(upload).toContain('if-no-files-found: ignore');
  });
});
