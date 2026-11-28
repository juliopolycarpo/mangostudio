// Host-load sampler for the Windows pull-request test job (#2661). Three of the 18 jobs that
// lost a spawn-bound test to the 15 s timeout were slow across many tests at once, minutes into
// the run; a probe at minute 0 cannot see that. A PowerShell loop appends one line every 5 s
// (CPU, free memory, disk busy time and current queue length, busiest images); `stop` prints the
// stretches worth reading. The Win32_PerfFormattedData classes are used because the `Get-Counter`
// paths are translated on a non-English Windows.

const INTERVAL_MS = 5_000;
const BUSY_PERCENT = 90;
const MIN_SPAN_MS = 10_000;
/** Samples further apart than this mean the sampler did not run: a paused host. */
const STALL_GAP_MS = 2 * INTERVAL_MS;
/** Percent of all cores above which the busiest `svchost` is worth one service lookup. */
const SERVICE_HOST_MIN_CPU = 2;
/** One cap on what the stop step prints; the whole log is in the artifact. */
const MAX_REPORT_LINES = 60;

/** One log line, with the numbers the windows need. */
export interface LoadSample {
  readonly atMs: number;
  readonly cpu: number;
  readonly availableMb: number;
  /** Highest `% Disk Time` of the sampled drives. */
  readonly diskBusy: number;
  readonly line: string;
}

export interface LoadWindow {
  readonly kind: 'cpu' | 'disk' | 'stall';
  readonly startMs: number;
  readonly endMs: number;
  /** The peak percent of a busy window; the gap in ms for a stall. */
  readonly peak: number;
  readonly samples: readonly LoadSample[];
}

/**
 * Reads a line the PowerShell loop wrote, e.g.
 * `2026-11-28T12:00:05.000Z cpu=37.5 availMB=5120 disk[C:]=12.0%,queue=0 top=bun:42.0`.
 * Comments (`#`) and a line cut short by a kill give `undefined`.
 */
export function parseSampleLine(line: string): LoadSample | undefined {
  const head = /^(\S+) cpu=([\d.]+) availMB=(\d+) .* top=\S*$/.exec(line);
  const atMs = Date.parse(head?.[1] ?? '');
  if (!head || Number.isNaN(atMs)) return undefined;
  const busy = [...line.matchAll(/ disk\[[^\]]+\]=([\d.]+)%/g)].map((match) => Number(match[1]));
  return {
    atMs,
    cpu: Number(head[2]),
    availableMb: Number(head[3]),
    diskBusy: Math.max(0, ...busy),
    line,
  };
}

/**
 * CPU or a disk at 90% or more for 10 s or longer, and every gap over 10 s between samples. A
 * sample covers the interval before its stamp, so a run of n samples spans n intervals.
 */
export function findLoadWindows(samples: readonly LoadSample[]): LoadWindow[] {
  const windows: LoadWindow[] = [];
  const runs = { cpu: [] as LoadSample[], disk: [] as LoadSample[] };
  const close = (kind: 'cpu' | 'disk'): void => {
    const run = runs[kind];
    runs[kind] = [];
    const first = run[0];
    const last = run.at(-1);
    if (!first || !last || last.atMs - first.atMs + INTERVAL_MS < MIN_SPAN_MS) return;
    const peak = Math.max(...run.map((s) => (kind === 'cpu' ? s.cpu : s.diskBusy)));
    windows.push({ kind, startMs: first.atMs - INTERVAL_MS, endMs: last.atMs, peak, samples: run });
  };
  samples.forEach((sample, index) => {
    const before = samples[index - 1];
    if (before && sample.atMs - before.atMs > STALL_GAP_MS) {
      close('cpu');
      close('disk');
      const gapMs = sample.atMs - before.atMs;
      windows.push({
        kind: 'stall',
        startMs: before.atMs,
        endMs: sample.atMs,
        peak: gapMs,
        samples: [before, sample],
      });
    }
    for (const kind of ['cpu', 'disk'] as const) {
      if ((kind === 'cpu' ? sample.cpu : sample.diskBusy) >= BUSY_PERCENT) runs[kind].push(sample);
      else close(kind);
    }
  });
  close('cpu');
  close('disk');
  return windows.sort((a, b) => a.startMs - b.startMs);
}

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 19);

/** A summary line, then each window with its sample lines, cut at one fixed number of lines. */
export function renderReport(
  samples: readonly LoadSample[],
  windows: readonly LoadWindow[]
): string[] {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last) return ['[windows-load] no samples were recorded'];
  const lines = [
    `[windows-load] ${samples.length} samples, ${clock(first.atMs)} to ${clock(last.atMs)} UTC; peak cpu ${Math.round(Math.max(...samples.map((s) => s.cpu)))}%, lowest available memory ${Math.min(...samples.map((s) => s.availableMb))} MB, peak disk busy ${Math.round(Math.max(...samples.map((s) => s.diskBusy)))}%; ${windows.length} window(s) over a threshold`,
  ];
  for (const window of windows) {
    const what =
      window.kind === 'stall'
        ? `no sample for ${(window.peak / 1000).toFixed(1)} s (the host paused, or the sampler was starved)`
        : `${window.kind} busy, peak ${Math.round(window.peak)}%`;
    lines.push(
      `[windows-load] ${clock(window.startMs)} to ${clock(window.endMs)} UTC: ${what}`,
      ...window.samples.map((sample) => `[windows-load]   ${sample.line}`)
    );
  }
  if (lines.length <= MAX_REPORT_LINES) return lines;
  return [
    ...lines.slice(0, MAX_REPORT_LINES),
    `[windows-load] ${lines.length - MAX_REPORT_LINES} more line(s) are in the artifact`,
  ];
}

/**
 * The loop `powershell.exe` runs: it appends the finished line itself, so no other process
 * stays up beside it. Thread culture is invariant so a comma-decimal host still writes `37.5`.
 * Per-process CPU is the change in each process's CPU seconds since the last line, grouped by
 * image name, so it also sees processes that start after the sampler.
 */
export function samplerScript(logPath: string, drives: readonly string[]): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
  const filter = drives.map((drive) => `Name = ${quote(drive)}`).join(' OR ');
  return [
    "$ErrorActionPreference = 'Stop'; [Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture",
    `$log = ${quote(logPath)}; $cores = [Environment]::ProcessorCount`,
    'function Read-Cpu { $m = @{}; foreach ($p in [Diagnostics.Process]::GetProcesses()) { try { $m[$p.Id] = @($p.ProcessName, $p.TotalProcessorTime.TotalSeconds) } catch { } finally { $p.Dispose() } }; $m }',
    '$previous = Read-Cpu; $clock = [Diagnostics.Stopwatch]::StartNew(); $last = 0; $count = 0; $servicesOf = @{}',
    'try { while ($true) {',
    // Next multiple of the interval, so a slow read does not push later samples back.
    `  $count++; $wait = ($count * ${INTERVAL_MS}) - $clock.ElapsedMilliseconds; if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }`,
    '  $seconds = [Math]::Max(0.001, ($clock.ElapsedMilliseconds - $last) / 1000); $last = $clock.ElapsedMilliseconds',
    '  $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name = \'_Total\'").PercentProcessorTime',
    '  $memory = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory).AvailableMBytes',
    `  $disks = @(Get-CimInstance Win32_PerfFormattedData_PerfDisk_LogicalDisk -Filter "${filter}" | ForEach-Object { 'disk[{0}]={1:0.0}%,queue={2}' -f $_.Name, $_.PercentDiskTime, $_.CurrentDiskQueueLength })`,
    '  $now = Read-Cpu; $rows = @()',
    '  foreach ($id in $now.Keys) { if ($previous.ContainsKey($id) -and ($previous[$id][0] -eq $now[$id][0])) { $rows += [pscustomobject]@{ id = $id; name = $now[$id][0]; cpu = 100 * ($now[$id][1] - $previous[$id][1]) / ($seconds * $cores) } } }',
    '  $previous = $now',
    // Every Windows service host is "svchost", so the busiest one is named by the services it
    // hosts (Windows Update, Search, ...). Looked up once per pid, and only when it is busy.
    // (`$host` is a PowerShell automatic variable, hence the longer name.)
    `  $busiestHost = $rows | Where-Object { $_.name -eq 'svchost' } | Sort-Object cpu -Descending | Select-Object -First 1`,
    `  if ($busiestHost -and ($busiestHost.cpu -ge ${SERVICE_HOST_MIN_CPU})) {`,
    `    if (-not $servicesOf.ContainsKey($busiestHost.id)) { $servicesOf[$busiestHost.id] = @(Get-CimInstance Win32_Service -Filter "ProcessId = $($busiestHost.id)" | ForEach-Object { $_.Name }) -join '+' }`,
    `    if ($servicesOf[$busiestHost.id]) { $busiestHost.name = 'svchost(' + $servicesOf[$busiestHost.id] + ')' }`,
    '  }',
    "  $top = @($rows | Group-Object name | ForEach-Object { [pscustomobject]@{ name = $_.Name -replace '[\\s;=]+', '_'; cpu = ($_.Group | Measure-Object cpu -Sum).Sum } } | Sort-Object cpu -Descending | Select-Object -First 3 | ForEach-Object { '{0}:{1:0.0}' -f $_.name, $_.cpu }) -join ';'",
    "  $line = '{0} cpu={1:0.0} availMB={2} {3} top={4}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $cpu, $memory, ($disks -join ' '), $(if ($top) { $top } else { '-' })",
    '  [IO.File]::AppendAllText($log, $line + "`n")',
    '} } catch { [IO.File]::AppendAllText($log, "# sampler stopped: " + ($_.Exception.Message -replace \'\\s+\', \' \') + "`n") }',
  ].join('\n');
}

/**
 * The PowerShell command that starts `script` in its own `powershell.exe` and prints
 * `<pid>|<start ticks>`. `Start-Process` goes through `ShellExecuteEx`, which inherits no
 * handles; a `Bun.spawn({ detached })` child inherited the step's stdout pipe on Windows, so a
 * reader of that pipe never saw end of file.
 */
export function startCommand(script: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return `$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}' -WindowStyle Hidden -PassThru; "$($p.Id)|$($p.StartTime.ToUniversalTime().Ticks)"`;
}

/** The sampler as `start` saw it; a pid alone is not an identity, Windows reuses them. */
export interface SamplerRecord {
  readonly pid: number;
  readonly startTicks: string;
}

export interface LiveProcess {
  readonly name: string;
  readonly startTicks: string;
}

/**
 * Ends the sampler only if the process now holding its pid is the one `start` launched: the
 * same start time and a PowerShell. If the sampler died early and the pid was reused, nothing
 * is killed. Returns the line to print.
 */
export function stopSampler(
  record: SamplerRecord,
  lookup: (pid: number) => LiveProcess | undefined,
  kill: (pid: number) => void
): string {
  const live = lookup(record.pid);
  if (!live) return `[windows-load] sampler pid ${record.pid} had already exited`;
  if (live.name.toLowerCase() !== 'powershell' || live.startTicks !== record.startTicks) {
    return `[windows-load] pid ${record.pid} now belongs to ${live.name} started ${live.startTicks}, not the sampler (started ${record.startTicks}); not killed`;
  }
  kill(record.pid);
  return `[windows-load] stopped sampler pid ${record.pid}`;
}
