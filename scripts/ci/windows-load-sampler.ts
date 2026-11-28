#!/usr/bin/env bun
// Records host load beside the Windows test lanes and prints the stretches that explain a slow
// one (#2661). `start` launches a detached PowerShell that appends a line to samples.log every
// 5 s; `stop` ends it and prints CPU or disk at 90% or more for 10 s, and gaps between samples.
// Advisory: always exits 0. Reasoning and formats: scripts/lib/windows-load-sampler.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  findLoadWindows,
  type LiveProcess,
  parseSampleLine,
  renderReport,
  samplerScript,
  startCommand,
  stopSampler,
} from '../lib/windows-load-sampler';

// The runner's own temp directory or one the caller names: never the shared OS temp directory,
// where another user could pre-create the files this writes.
const parent = process.argv[3] ?? process.env.RUNNER_TEMP;
if (!parent) {
  console.log(
    '[windows-load] expected a directory argument or RUNNER_TEMP | received: neither, nothing sampled'
  );
  process.exit(0);
}
const directory = process.argv[3] ?? join(parent, 'windows-load-sampler');
const logPath = join(directory, 'samples.log');
const recordPath = join(directory, 'sampler.json');
const powershell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
);

function runPowerShell(command: string): string {
  const result = Bun.spawnSync([powershell, '-NoProfile', '-NonInteractive', '-Command', command], {
    stdin: 'ignore',
    stderr: 'ignore',
  });
  return result.stdout.toString().trim();
}

/** The live process holding `pid`: `name|start ticks`, or nothing. */
function lookupProcess(pid: number): LiveProcess | undefined {
  const [name, startTicks] = runPowerShell(
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.ProcessName)|$($p.StartTime.ToUniversalTime().Ticks)" }`
  ).split('|');
  return name && startTicks ? { name, startTicks } : undefined;
}

function start(): void {
  mkdirSync(directory, { recursive: true });
  // The system drive and the workspace drive: tests write to one and the toolchains read the other.
  const drives = new Set(
    [process.env.SystemDrive ?? 'C:', (process.env.GITHUB_WORKSPACE ?? process.cwd()).slice(0, 2)]
      .map((drive) => drive.toUpperCase())
      .filter((drive) => /^[A-Z]:$/.test(drive))
  );
  const [pid, startTicks] = runPowerShell(startCommand(samplerScript(logPath, [...drives]))).split(
    '|'
  );
  if (!pid || !/^\d+$/.test(pid) || !startTicks) {
    throw new Error(
      `expected "<pid>|<start ticks>" from the launcher | received: ${JSON.stringify(pid)}`
    );
  }
  writeFileSync(recordPath, JSON.stringify({ pid: Number(pid), startTicks }));
  console.log(`[windows-load] sampling every 5 s into ${logPath} (pid ${pid})`);
}

/** The file's text, or nothing when it is absent: one read, no existence check to race. */
function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function stop(): void {
  const recorded = readIfPresent(recordPath);
  if (recorded !== undefined) {
    const record = JSON.parse(recorded);
    console.log(
      stopSampler(record, lookupProcess, (pid) => {
        Bun.spawnSync(['taskkill', '/PID', String(pid), '/F'], {
          stdout: 'ignore',
          stderr: 'ignore',
        });
      })
    );
  } else {
    console.log(`[windows-load] no sampler record at ${recordPath}: the start step did not run`);
  }
  const text = readIfPresent(logPath) ?? '';
  const samples = text
    .split('\n')
    .map(parseSampleLine)
    .filter((sample) => sample !== undefined);
  for (const note of text.split('\n').filter((line) => line.startsWith('# sampler stopped'))) {
    console.log(`[windows-load] ${note.slice(2)}`);
  }
  for (const line of renderReport(samples, findLoadWindows(samples))) console.log(line);
}

try {
  if (process.argv[2] === 'start') start();
  else if (process.argv[2] === 'stop') stop();
  else console.log(`[windows-load] expected start | stop | received: ${process.argv[2]}`);
} catch (error) {
  console.log(
    `[windows-load] ${process.argv[2]} failed: ${error instanceof Error ? error.message : error}`
  );
}
